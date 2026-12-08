import asyncio
import base64
import contextlib
import json
import os
import re
import tempfile
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from playwright.async_api import async_playwright
from pydantic import BaseModel, Field

from panel.resin import chromium_bridge
from panel.td_service import internal_access


VIEWPORT = {"width": 1056, "height": 720}
BRIDGE_SCRIPT = """
(() => {
  if (location.origin !== __ORIGIN__) return;
  Object.defineProperty(window, 'TelegramWebviewProxy', {
    value: { postEvent: (type, json) => {
      let data;
      try { data = JSON.parse(json || '{}'); } catch { return; }
      window.__panelWebAppEvent(type, data);
    } }
  });
})();
"""


class OpenPage(BaseModel):
    url: str = Field(max_length=8192)
    socks_token: str
    storage_key: str
    kind: str = "page"


def page_url(url: str, secure: bool = False) -> str:
    try:
        parsed = urlsplit(url)
        schemes = {"https"} if secure else {"http", "https"}
        if parsed.scheme in schemes and parsed.hostname and parsed.username is None and parsed.password is None:
            return url
    except ValueError:
        pass
    raise ValueError("网页地址无效或未使用所需的 HTTPS 协议")


class PageSession:
    def __init__(self, account: str, identity: str, body: OpenPage, directory: Path) -> None:
        self.account = account
        self.identity = identity
        self.body = body
        self.directory = directory
        self.state_file = directory / f"{account}.state"
        self.encryption = AESGCM(base64.urlsafe_b64decode(body.storage_key))
        self.bridge = None
        self.browser = None
        self.context = None
        self.page = None
        self.playwright = None
        self.socket: WebSocket | None = None
        self.frames: asyncio.Queue = asyncio.Queue(maxsize=1)
        self.notices: asyncio.Queue = asyncio.Queue(maxsize=64)
        self.downloads: dict[str, tuple[Path, str]] = {}
        self.temporary = None
        self.frames_task = None
        self.notice_task = None
        self.launch_task = None
        self.dialog = None
        self.close_lock = asyncio.Lock()
        self.closed = False

    def storage_state(self) -> dict | None:
        try:
            data = self.state_file.read_bytes()
        except FileNotFoundError:
            return None
        try:
            return json.loads(self.encryption.decrypt(data[:12], data[12:], self.account.encode()))
        except (InvalidTag, ValueError):
            raise RuntimeError("隔离浏览器数据无法解密") from None

    def notice(self, event_type: str, **data) -> None:
        if not self.notices.full():
            self.notices.put_nowait({"type": event_type, **data})

    async def run(self) -> None:
        self.bridge = await chromium_bridge(
            os.environ.get("PANEL_BROKER_HOST", "172.31.149.2"),
            int(os.environ.get("PANEL_BROKER_PORT", "1080")),
            self.account, self.body.socks_token,
        )
        port = self.bridge.sockets[0].getsockname()[1]
        self.temporary = tempfile.TemporaryDirectory(prefix="telegram-page-")
        self.playwright = await async_playwright().start()
        self.browser = await self.playwright.chromium.launch(
            headless=True, chromium_sandbox=os.name == "posix",
            proxy={"server": f"socks5://127.0.0.1:{port}", "bypass": "<-loopback>"},
            args=["--disable-quic", "--disable-background-networking", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            env={key: value for key, value in os.environ.items() if key in {
                "HOME", "PATH", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH",
                "SYSTEMROOT", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA",
            }},
        )
        self.context = await self.browser.new_context(
            viewport=VIEWPORT, locale="zh-CN", accept_downloads=True,
            storage_state=self.storage_state(),
        )
        self.page = await self.context.new_page()
        self.page.on("download", lambda download: asyncio.create_task(self.download(download)))
        self.page.on("dialog", self.handle_dialog)
        self.context.on("page", self.handle_popup)
        if self.body.kind != "page":
            origin = urlsplit(self.body.url)
            await self.context.expose_binding("__panelWebAppEvent", self.web_app_event)
            await self.context.add_init_script(
                BRIDGE_SCRIPT.replace("__ORIGIN__", json.dumps(f"{origin.scheme}://{origin.netloc}")),
            )
        cdp = await self.context.new_cdp_session(self.page)

        async def frame(event: dict) -> None:
            await cdp.send("Page.screencastFrameAck", {"sessionId": event["sessionId"]})
            if self.frames.full():
                self.frames.get_nowait()
            self.frames.put_nowait({"type": "frame", "data": event["data"]})

        cdp.on("Page.screencastFrame", frame)
        await cdp.send("Page.startScreencast", {"format": "jpeg", "quality": 68, "maxWidth": 1056, "maxHeight": 720})
        try:
            await self.page.goto(self.body.url, wait_until="domcontentloaded", timeout=25_000)
            self.notice("ready", **VIEWPORT)
        except Exception as error:
            network_error = re.search(r"net::ERR_[A-Z_]+", str(error))
            suffix = f" · {network_error[0]}" if network_error else ""
            self.notice("error", message=f"网页载入失败。请检查当前账号的 Resin 出口。{suffix}")

    async def handle_popup(self, popup) -> None:
        if popup == self.page:
            return
        with contextlib.suppress(Exception):
            await popup.wait_for_load_state("domcontentloaded", timeout=10000)
            target = page_url(popup.url)
            await popup.close()
            self.notice("open_link", url=target)

    async def handle_dialog(self, dialog) -> None:
        if self.dialog:
            await dialog.dismiss()
            return
        self.dialog = dialog
        self.notice("dialog", message=dialog.message, kind=dialog.type)

    async def web_app_event(self, source: dict, event: str, data: dict) -> None:
        if source["page"] != self.page or source["frame"] != self.page.main_frame or not isinstance(data, dict):
            return
        origin = urlsplit(source["frame"].url)
        original = urlsplit(self.body.url)
        if (origin.scheme, origin.netloc) != (original.scheme, original.netloc):
            return
        if event in {"web_app_ready", "web_app_request_theme", "web_app_request_viewport", "web_app_request_safe_area"}:
            await self.reply("theme_changed", {"theme_params": {
                "bg_color": "#ffffff", "text_color": "#243c34", "button_color": "#1e6e56", "button_text_color": "#ffffff",
            }})
            await self.reply("viewport_changed", {"height": VIEWPORT["height"], "is_state_stable": True, "is_expanded": True})
            await self.reply("safe_area_changed", {"top": 0, "right": 0, "bottom": 0, "left": 0})
        elif event == "web_app_close":
            self.notice("close")
        elif event == "web_app_open_link":
            with contextlib.suppress(ValueError, TypeError):
                self.notice("open_link", url=page_url(data.get("url", "")))
        elif event == "web_app_open_tg_link":
            if isinstance(data.get("path_full"), str) and data["path_full"].startswith("/"):
                self.notice("open_telegram", path=data["path_full"])
        elif event == "web_app_data_send":
            if isinstance(data.get("data"), str) and len(data["data"].encode()) <= 4096:
                self.notice("web_app_data", data=data["data"])
        elif event == "web_app_open_invoice":
            if isinstance(data.get("slug"), str) and 0 < len(data["slug"]) <= 200:
                self.notice("invoice", slug=data["slug"])
        elif event == "web_app_setup_main_button":
            self.notice("main_button", enabled=data.get("is_active", False), visible=data.get("is_visible", False),
                        text=str(data.get("text", ""))[:64])
        elif event in {"payment_form_submit", "web_app_payment_form_submit"} and self.body.kind == "payment":
            if len(json.dumps(data).encode()) < 65536:
                self.notice("payment_credentials", data=data)

    async def reply(self, event: str, data: dict) -> None:
        await self.page.evaluate(
            "([name, value]) => window.Telegram?.WebView?.receiveEvent?.(name, value)", [event, data],
        )

    async def download(self, download) -> None:
        download_id = uuid.uuid4().hex
        name = Path(download.suggested_filename.replace("\\", "/")).name[:160] or "download"
        path = Path(self.temporary.name) / download_id
        try:
            await download.save_as(path)
            self.downloads[download_id] = (path, name)
            self.notice("download", id=download_id, name=name)
        except Exception:
            self.notice("error", message="网页文件下载失败")

    async def input(self, message: dict) -> None:
        if self.page is None:
            return
        kind = message.get("type")
        if kind in {"click", "scroll"}:
            x = min(VIEWPORT["width"] - 1, max(0, float(message["x"])))
            y = min(VIEWPORT["height"] - 1, max(0, float(message["y"])))
            if kind == "click":
                await self.page.mouse.click(x, y)
            else:
                await self.page.mouse.move(x, y)
                await self.page.mouse.wheel(0, max(-1200, min(1200, float(message["dy"]))))
        elif kind == "text" and isinstance(message.get("text"), str):
            await self.page.keyboard.insert_text(message["text"][:4096])
        elif kind == "key" and message.get("key") in {
            "Enter", "Escape", "Tab", "Shift+Tab", "Backspace", "Delete", "ArrowLeft", "ArrowRight",
            "ArrowUp", "ArrowDown", "Home", "End", "Control+a", "Meta+a",
        }:
            await self.page.keyboard.press(message["key"])
        elif kind == "navigate":
            await self.page.goto(page_url(message["url"], secure=self.body.kind == "payment"),
                                 wait_until="domcontentloaded", timeout=20000)
        elif kind == "main_button":
            await self.reply("main_button_pressed", {})
        elif kind == "invoice_closed":
            await self.reply("invoice_closed", {"slug": str(message.get("slug", "")), "status": message.get("status", "cancelled")})
        elif kind == "dialog" and self.dialog:
            dialog, self.dialog = self.dialog, None
            if message.get("accept"):
                await dialog.accept(str(message.get("text", ""))[:4096])
            else:
                await dialog.dismiss()

    async def stream(self, socket: WebSocket) -> None:
        if self.socket or self.closed:
            await socket.close(4409)
            return
        self.socket = socket
        try:
            await socket.accept()
            self.launch_task = asyncio.create_task(self.run())

            async def output() -> None:
                while True:
                    frame = asyncio.create_task(self.frames.get())
                    notice = asyncio.create_task(self.notices.get())
                    try:
                        await asyncio.wait([frame, notice], return_when=asyncio.FIRST_COMPLETED)
                        for item in (notice, frame):
                            if item.done():
                                await socket.send_json(item.result())
                    finally:
                        for item in (frame, notice):
                            if not item.done():
                                item.cancel()
                        await asyncio.gather(frame, notice, return_exceptions=True)

            async def inputs() -> None:
                while True:
                    data = await socket.receive_json()
                    if isinstance(data, dict):
                        with contextlib.suppress(ValueError, TypeError, KeyError):
                            await self.input(data)

            self.frames_task = asyncio.create_task(output())
            self.notice_task = asyncio.create_task(inputs())
            try:
                await self.launch_task
            except Exception:
                self.notice("error", message="隔离浏览器无法启动")
                await asyncio.sleep(0.1)
                return
            await asyncio.wait([self.frames_task, self.notice_task], return_when=asyncio.FIRST_COMPLETED)
        finally:
            await self.close()

    async def close(self) -> None:
        async with self.close_lock:
            if not self.closed:
                self.closed = True
                await self._close()

    async def _close(self) -> None:
        for task in (self.launch_task, self.frames_task, self.notice_task):
            if task and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        if self.context:
            with contextlib.suppress(Exception):
                state = await self.context.storage_state(indexed_db=True)
                nonce = os.urandom(12)
                encrypted = nonce + self.encryption.encrypt(nonce, json.dumps(state).encode(), self.account.encode())
                temp = self.state_file.with_suffix(".tmp")
                temp.write_bytes(encrypted)
                temp.replace(self.state_file)
            with contextlib.suppress(Exception):
                await self.context.close()
            self.context = None
        if self.browser:
            with contextlib.suppress(Exception):
                await self.browser.close()
            self.browser = None
        if self.playwright:
            await self.playwright.stop()
            self.playwright = None
        if self.bridge:
            self.bridge.close()
            await self.bridge.wait_closed()
            self.bridge = None
        if self.temporary:
            self.temporary.cleanup()
            self.temporary = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    if os.environ.get("PANEL_WORKER_EGRESS_READY") != "1":
        raise RuntimeError("Start the browser runtime using the isolated deployment")
    os.umask(0o077)
    app.state.directory = Path(os.environ.get("BROWSER_DATA_DIR", "data/browser")).resolve()
    app.state.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    app.state.pages = {}
    app.state.lock = asyncio.Lock()
    try:
        yield
    finally:
        await asyncio.gather(*(page.close() for page in app.state.pages.values()), return_exceptions=True)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/internal/health", dependencies=[Depends(internal_access)])
async def health():
    return {"ready": True}


@app.put("/internal/pages/{account_id}/{page_id}", dependencies=[Depends(internal_access)])
async def open_page(request: Request, account_id: uuid.UUID, page_id: uuid.UUID, body: OpenPage):
    try:
        page_url(body.url, secure=body.kind in {"mini", "payment"})
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    if body.kind not in {"page", "mini", "payment"}:
        raise HTTPException(400, "网页类型无效")
    state = request.app.state
    async with state.lock:
        pages = state.pages
        previous = pages.pop(str(account_id), None)
        if previous:
            await previous.close()
        if len(pages) >= int(os.environ.get("PANEL_MAX_BROWSERS", "4")):
            raise HTTPException(429, "隔离浏览器容量已满")
        try:
            pages[str(account_id)] = PageSession(str(account_id), str(page_id), body, state.directory)
        except ValueError:
            raise HTTPException(400, "网页存储密钥无效") from None
        return {"id": page_id}


@app.delete("/internal/pages/{account_id}/{page_id}", dependencies=[Depends(internal_access)])
async def close_page(request: Request, account_id: uuid.UUID, page_id: uuid.UUID):
    pages = request.app.state.pages
    async with request.app.state.lock:
        session = pages.get(str(account_id))
        if session and session.identity == str(page_id):
            pages.pop(str(account_id))
            await session.close()
    return {"closed": True}


@app.delete("/internal/storage/{account_id}", dependencies=[Depends(internal_access)])
async def remove_storage(request: Request, account_id: uuid.UUID):
    async with request.app.state.lock:
        if str(account_id) in request.app.state.pages:
            raise HTTPException(409, "请先关闭账号网页")
        (request.app.state.directory / f"{account_id}.state").unlink(missing_ok=True)
    return {"removed": True}


@app.websocket("/internal/pages/{account_id}/{page_id}/stream")
async def stream(socket: WebSocket, account_id: uuid.UUID, page_id: uuid.UUID):
    import hmac

    token = os.environ.get("PANEL_INTERNAL_TOKEN", "")
    session = socket.app.state.pages.get(str(account_id))
    if not token or not hmac.compare_digest(socket.headers.get("authorization", ""), f"Bearer {token}"):
        await socket.close(4401)
        return
    if not session or session.identity != str(page_id):
        await socket.close(4404)
        return
    try:
        await session.stream(socket)
    except (WebSocketDisconnect, OSError, asyncio.CancelledError):
        pass
    finally:
        if socket.app.state.pages.get(str(account_id)) is session:
            socket.app.state.pages.pop(str(account_id))


@app.get("/internal/pages/{account_id}/{page_id}/files/{download_id}", dependencies=[Depends(internal_access)])
async def download_file(request: Request, account_id: uuid.UUID, page_id: uuid.UUID, download_id: str):
    session = request.app.state.pages.get(str(account_id))
    entry = session.downloads.get(download_id) if session and session.identity == str(page_id) else None
    if not entry:
        raise HTTPException(404, "网页下载已过期")
    path, name = entry
    return FileResponse(path, filename=name, media_type="application/octet-stream",
                        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"})
