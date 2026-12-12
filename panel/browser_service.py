import asyncio
import base64
import contextlib
import json
import math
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
from pydantic import BaseModel, ConfigDict, Field, model_validator

from panel.config import read_internal_token, wait_internal_token
from panel.device import DEFAULT_BROWSER_LOCALE, browser_emulation, validate_browser_device
from panel.mini_app_storage import STORAGE_EVENTS, MiniAppStorage
from panel.resin import chromium_bridge
from panel.td_service import internal_access


VIEWPORT = {"width": 1056, "height": 720}
WEB_BUTTONS = {"main_button", "secondary_button", "back_button", "settings_button"}
POPUP_TYPES = {"default", "destructive", "ok", "close", "cancel"}
BRIDGE_SCRIPT = """
(() => {
  if (location.origin !== __ORIGIN__) return;
  Object.defineProperty(window, 'TelegramWebviewProxy', {
    value: { postEvent: (type, json) => {
      let data;
      if (typeof json === 'string' && json.length > 6 * 1024 * 1024) return;
      try { data = typeof json === 'string' ? JSON.parse(json || '{}') : json; } catch { return; }
      window.__panelWebAppEvent(type, data);
    } }
  });
})();
"""


class OpenPage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(max_length=8192)
    socks_token: str
    storage_key: str
    user_agent: str = Field(min_length=1, max_length=400)
    locale: str = Field(default=DEFAULT_BROWSER_LOCALE, min_length=2, max_length=32)
    kind: str = "page"
    bot_user_id: int | None = Field(default=None, gt=0)
    telegram_user_id: int | None = Field(default=None, gt=0)
    keyboard_launch: bool = False

    @model_validator(mode="after")
    def check_device(self) -> "OpenPage":
        self.user_agent, self.locale = validate_browser_device(self.user_agent, self.locale)
        return self


def page_url(url: str, secure: bool = False) -> str:
    try:
        parsed = urlsplit(url)
        schemes = {"https"} if secure else {"http", "https"}
        if parsed.scheme in schemes and parsed.hostname and parsed.username is None and parsed.password is None:
            return url
    except ValueError:
        pass
    raise ValueError("网页地址无效或未使用所需的 HTTPS 协议")


def page_origin(url: str) -> str:
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    host = f"[{host}]" if ":" in host else host.encode("idna").decode()
    port = parsed.port
    default_port = 443 if parsed.scheme == "https" else 80
    return f"{parsed.scheme}://{host}" + (f":{port}" if port is not None and port != default_port else "")


class PageSession:
    def __init__(self, account: str, identity: str, body: OpenPage, directory: Path) -> None:
        self.account = account
        self.identity = identity
        self.body = body
        self.emulation = browser_emulation(body.user_agent, body.locale)
        self.origin = page_origin(body.url)
        self.directory = directory
        self.state_file = directory / f"{account}.state"
        self.encryption = AESGCM(base64.urlsafe_b64decode(body.storage_key))
        self.bridge = None
        self.browser = None
        self.context = None
        self.page = None
        self.linked_page = None
        self.screencast = None
        self.playwright = None
        self.socket: WebSocket | None = None
        self.frames: asyncio.Queue = asyncio.Queue(maxsize=1)
        self.notices: asyncio.Queue = asyncio.Queue(maxsize=64)
        self.downloads: dict[str, tuple[Path, str]] = {}
        self.download_busy = False
        self.download_bytes = 0
        self.temporary = None
        self.frames_task = None
        self.notice_task = None
        self.launch_task = None
        self.dialog = None
        self.web_buttons = set()
        self.web_popup: tuple[str, list[str]] | None = None
        self.device_requests: dict[str, tuple[str, str]] = {}
        self.qr_request: str | None = None
        self.mini_rpcs: dict[str, tuple[str, str]] = {}
        self.fullscreen = False
        self.need_confirmation = False
        self.mini_storage = None
        if body.kind == "mini" and body.bot_user_id and body.telegram_user_id:
            self.mini_storage = MiniAppStorage(directory / f"{account}.mini.sqlite3", self.encryption,
                                               f"{account}:{body.telegram_user_id}:{body.bot_user_id}:{self.origin}")
        self.close_lock = asyncio.Lock()
        self.closed = False
        self.cleanup_complete = False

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
            downloads_path=str(Path(self.temporary.name) / "incoming"),
            headless=True, chromium_sandbox=os.name == "posix",
            proxy={"server": f"socks5://127.0.0.1:{port}", "bypass": "<-loopback>"},
            args=["--disable-quic", "--disable-background-networking", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            env={key: value for key, value in os.environ.items() if key in {
                "HOME", "PATH", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH",
                "SYSTEMROOT", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA",
            }},
        )
        self.context = await self.browser.new_context(
            viewport=VIEWPORT, locale=self.body.locale, user_agent=self.body.user_agent, accept_downloads=True,
            storage_state=self.storage_state(),
        )
        self.page = await self.context.new_page()
        self.watch(self.page)
        self.page.on("framenavigated", self.reset_web_controls)
        if self.body.kind != "page":
            await self.context.expose_binding("__panelWebAppEvent", self.web_app_event)
            await self.context.add_init_script(
                BRIDGE_SCRIPT.replace("__ORIGIN__", json.dumps(self.origin)),
            )
        await self.show_page(self.page)
        try:
            await self.page.goto(self.body.url, wait_until="domcontentloaded", timeout=25_000)
            self.notice("ready", **VIEWPORT)
        except Exception as error:
            network_error = re.search(r"net::ERR_[A-Z_]+", str(error))
            suffix = f" · {network_error[0]}" if network_error else ""
            self.notice("error", message=f"网页载入失败。请检查当前账号的 Resin 出口。{suffix}")

    def watch(self, page) -> None:
        page.on("download", lambda download: asyncio.create_task(self.download(download)))
        page.on("dialog", self.handle_dialog)
        page.on("popup", self.handle_popup)

    async def show_page(self, page) -> None:
        if self.screencast:
            with contextlib.suppress(Exception):
                await self.screencast.send("Page.stopScreencast")
                await self.screencast.detach()
        if self.frames.full():
            self.frames.get_nowait()
        cdp = await self.context.new_cdp_session(page)
        await cdp.send("Emulation.setUserAgentOverride", self.emulation)
        self.screencast = cdp

        async def frame(event: dict) -> None:
            if cdp is not self.screencast or self.closed:
                return
            with contextlib.suppress(Exception):
                await cdp.send("Page.screencastFrameAck", {"sessionId": event["sessionId"]})
            if cdp is self.screencast and not self.closed:
                if self.frames.full():
                    self.frames.get_nowait()
                self.frames.put_nowait({"type": "frame", "data": event["data"]})

        cdp.on("Page.screencastFrame", frame)
        await cdp.send("Page.startScreencast", {"format": "jpeg", "quality": 68, "maxWidth": VIEWPORT["width"], "maxHeight": VIEWPORT["height"]})

    async def navigate(self, url: str) -> None:
        target = page_url(url, secure=self.body.kind in {"mini", "payment"})
        try:
            if self.body.kind == "mini" and self.linked_page is None:
                await self.close_qr()
                self.device_requests.clear()
                self.notice("device_reset")
                linked = await self.context.new_page()
                self.linked_page = linked
                self.watch(linked)
                await self.reply("visibility_changed", {"is_visible": False})
                await self.show_page(linked)
            active = self.linked_page or self.page
            await active.goto(target, wait_until="domcontentloaded", timeout=20000)
            if self.linked_page:
                self.notice("external_view", visible=True, hostname=urlsplit(active.url).hostname)
        except Exception:
            if self.linked_page:
                await self.resume_mini_app()
            self.notice("error", message="网页载入失败，请检查当前账号的 Resin 出口。")

    async def resume_mini_app(self) -> None:
        if self.linked_page:
            linked, self.linked_page = self.linked_page, None
            await linked.close()
            await self.show_page(self.page)
            self.notice("external_view", visible=False)
            await self.reply("visibility_changed", {"is_visible": True})

    async def handle_popup(self, popup) -> None:
        if popup == self.page:
            return
        try:
            await popup.wait_for_load_state("domcontentloaded", timeout=10000)
            target = page_url(popup.url)
            self.notice("open_link", url=target)
        except Exception:
            pass
        finally:
            with contextlib.suppress(Exception):
                await popup.close()

    async def handle_dialog(self, dialog) -> None:
        if self.dialog:
            await dialog.dismiss()
            return
        self.dialog = dialog
        self.notice("dialog", message=dialog.message, kind=dialog.type)

    def reset_web_controls(self, frame) -> None:
        if self.body.kind == "mini" and frame == self.page.main_frame:
            self.web_buttons.clear()
            self.web_popup = None
            self.device_requests.clear()
            self.qr_request = None
            self.mini_rpcs.clear()
            self.fullscreen = False
            self.need_confirmation = False
            self.notice("web_controls_reset")

    async def viewport(self) -> None:
        await self.reply("viewport_changed", {"height": VIEWPORT["height"], "is_state_stable": True, "is_expanded": True})

    def popup(self, data: dict) -> None:
        title, message, buttons = data.get("title", ""), data.get("message"), data.get("buttons")
        if (self.web_popup or not isinstance(title, str) or len(title) > 64 or not isinstance(message, str)
                or not 0 < len(message) <= 256 or not isinstance(buttons, list) or not 1 <= len(buttons) <= 3):
            return
        choices = []
        for button in buttons:
            if not isinstance(button, dict):
                return
            identity, role, label = button.get("id", ""), button.get("type"), button.get("text", "")
            if (not isinstance(identity, str) or len(identity) > 64 or not isinstance(role, str) or role not in POPUP_TYPES
                    or not isinstance(label, str) or len(label) > 64):
                return
            choices.append({"id": identity, "role": role, "text": label})
        request = uuid.uuid4().hex
        self.web_popup = (request, [button["id"] for button in choices])
        self.notice("web_popup", id=request, title=title, message=message, buttons=choices)

    def request_device(self, kind: str, original: str = "") -> None:
        if any(pending == kind for pending, _ in self.device_requests.values()):
            return
        identity = uuid.uuid4().hex
        self.device_requests[identity] = (kind, original)
        self.notice("device_request", id=identity, kind=kind)

    async def device_reply(self, message: dict) -> None:
        pending = self.device_requests.pop(message.get("id"), None)
        if not pending:
            return
        kind, original = pending
        if kind == "clipboard":
            text = message.get("text")
            await self.reply("clipboard_text_received", {"req_id": original, "data": text[:8192] if isinstance(text, str) else None})
        elif kind == "location_status":
            await self.reply("location_checked", {"available": message.get("available") is True,
                                                 "access_requested": message.get("requested") is True,
                                                 "access_granted": message.get("granted") is True})
        elif kind == "location":
            latitude, longitude = message.get("latitude"), message.get("longitude")
            valid = (type(latitude) in {int, float} and type(longitude) in {int, float}
                     and -90 <= latitude <= 90 and -180 <= longitude <= 180)
            if not valid:
                await self.reply("location_requested", {"available": False})
                return
            location = {"available": True, "latitude": latitude, "longitude": longitude}
            for key in ("horizontal_accuracy", "altitude", "vertical_accuracy", "course", "speed"):
                value = message.get(key)
                if type(value) in {int, float} and math.isfinite(value):
                    location[key] = value
            await self.reply("location_requested", location)
        elif kind in {"write_access", "phone"}:
            reply_event = "write_access_requested" if kind == "write_access" else "phone_requested"
            if message.get("accepted") is True and self.request_mini_rpc(kind):
                return
            await self.reply(reply_event, {"status": "cancelled"})

    def request_mini_rpc(self, kind: str, req_id: str = "", **data) -> bool:
        if not self.body.bot_user_id or len(self.mini_rpcs) >= 8 or self.notices.full():
            return False
        if kind != "custom" and any(pending == kind for pending, _ in self.mini_rpcs.values()):
            return True
        identity = uuid.uuid4().hex
        self.mini_rpcs[identity] = (kind, req_id)
        self.notice("mini_rpc", id=identity, kind=kind, **data)
        return True

    async def rpc_reply(self, message: dict) -> None:
        pending = self.mini_rpcs.pop(message["id"], None)
        if not pending:
            return
        kind, req_id = pending
        status = message.get("status")
        if kind in {"check_write_access", "write_access"}:
            if kind == "check_write_access" and status == "prompt":
                self.request_device("write_access")
            else:
                await self.reply("write_access_requested", {"status": "allowed" if status == "allowed" else "cancelled"})
        elif kind == "phone":
            await self.reply("phone_requested", {"status": "sent" if status == "sent" else "cancelled"})
        elif kind == "custom":
            result = {"result": message.get("result")} if "result" in message else {"error": str(message.get("error", "UNKNOWN"))[:200]}
            await self.reply("custom_method_invoked", {"req_id": req_id, **result})

    async def web_app_event(self, source: dict, event: str, data: dict | None) -> None:
        if data is None:
            data = {}
        if (self.closed or source["page"] != self.page or source["frame"] != self.page.main_frame
                or not isinstance(event, str) or not isinstance(data, dict)):
            return
        if page_origin(source["frame"].url) != self.origin:
            return
        if event in {"web_app_ready", "web_app_request_theme"}:
            await self.reply("theme_changed", {"theme_params": {
                "bg_color": "#ffffff", "text_color": "#243c34", "button_color": "#1e6e56", "button_text_color": "#ffffff",
            }})
        elif event in {"web_app_request_viewport", "web_app_expand"}:
            await self.viewport()
        elif event == "web_app_request_safe_area":
            await self.reply("safe_area_changed", {"top": 0, "right": 0, "bottom": 0, "left": 0})
        elif event == "web_app_request_content_safe_area":
            await self.reply("content_safe_area_changed", {"top": 0, "right": 0, "bottom": 0, "left": 0})
        elif event == "web_app_close":
            self.notice("close")
        elif event == "web_app_open_link":
            with contextlib.suppress(ValueError, TypeError):
                self.notice("open_link", url=page_url(data.get("url", ""), secure=self.body.kind != "page"))
        elif event == "web_app_open_tg_link":
            if isinstance(data.get("path_full"), str) and data["path_full"].startswith("/"):
                self.notice("open_telegram", path=data["path_full"])
        elif event == "web_app_data_send" and self.body.keyboard_launch:
            if isinstance(data.get("data"), str) and len(data["data"].encode()) <= 4096:
                self.notice("web_app_data", data=data["data"])
        elif event == "web_app_open_invoice":
            if isinstance(data.get("slug"), str) and 0 < len(data["slug"]) <= 200:
                self.notice("invoice", slug=data["slug"])
        elif event.removeprefix("web_app_setup_") in WEB_BUTTONS and event.startswith("web_app_setup_"):
            button = event.removeprefix("web_app_setup_")
            visible = data.get("is_visible") is True
            enabled = visible and (button in {"back_button", "settings_button"} or data.get("is_active") is True)
            (self.web_buttons.add if enabled else self.web_buttons.discard)(button)
            self.notice(button, visible=visible, enabled=enabled, text=str(data.get("text", ""))[:64])
        elif event == "web_app_open_popup" and self.body.kind == "mini":
            self.popup(data)
        elif event == "web_app_read_text_from_clipboard" and self.body.kind == "mini":
            original = data.get("req_id")
            if isinstance(original, str) and 0 < len(original) <= 80:
                self.request_device("clipboard", original)
        elif event in {"web_app_check_location", "web_app_request_location"} and self.body.kind == "mini":
            self.request_device("location_status" if event == "web_app_check_location" else "location")
        elif self.body.kind == "mini":
            await self.mini_event(event, data)
        elif event in {"payment_form_submit", "web_app_payment_form_submit"} and self.body.kind == "payment":
            if len(json.dumps(data).encode()) < 65536:
                self.notice("payment_credentials", data=data)

    async def mini_event(self, event: str, data: dict) -> None:
        if event in STORAGE_EVENTS:
            if self.mini_storage and (result := self.mini_storage.request(event, data)):
                await self.reply(*result)
            return
        if self.linked_page:
            return
        if event == "web_app_setup_closing_behavior":
            self.need_confirmation = data.get("need_confirmation") is True
            self.notice("closing_behavior", enabled=self.need_confirmation)
        elif event in {"web_app_request_fullscreen", "web_app_exit_fullscreen"}:
            requested = event == "web_app_request_fullscreen"
            if requested and self.fullscreen:
                await self.reply("fullscreen_failed", {"error": "ALREADY_FULLSCREEN"})
            else:
                self.notice("fullscreen_request", visible=requested)
        elif event == "web_app_open_scan_qr_popup" and self.qr_request is None:
            self.qr_request = uuid.uuid4().hex
            self.notice("qr_scan", id=self.qr_request, text=str(data.get("text") or "")[:64])
        elif event == "web_app_close_scan_qr_popup":
            await self.close_qr()
        elif event == "web_app_request_write_access":
            if not self.request_mini_rpc("check_write_access"):
                await self.reply("write_access_requested", {"status": "cancelled"})
        elif event == "web_app_request_phone":
            self.request_device("phone")
        elif event == "web_app_invoke_custom_method":
            identity, method, params = data.get("req_id"), data.get("method"), data.get("params")
            if not isinstance(identity, str) or not 1 <= len(identity) <= 128:
                return
            if not isinstance(method, str) or not 1 <= len(method) <= 128 or not isinstance(params, (dict, str)):
                await self.reply("custom_method_invoked", {"req_id": identity, "error": "PARAMS_INVALID"})
            elif len(json.dumps(params).encode()) > 8192 or not self.request_mini_rpc("custom", identity, method=method, params=params):
                await self.reply("custom_method_invoked", {"req_id": identity, "error": "UNAVAILABLE"})

    async def close_qr(self) -> None:
        if self.qr_request is not None:
            self.qr_request = None
            self.notice("qr_scan_closed")
            await self.reply("scan_qr_popup_closed", {})

    async def reply(self, event: str, data: dict) -> None:
        await self.page.evaluate(
            """([name, value, origin]) => {
                if (location.origin !== origin) return;
                if (window.Telegram?.WebView?.receiveEvent) window.Telegram.WebView.receiveEvent(name, value);
                else window.TelegramGameProxy?.receiveEvent?.(name, value);
            }""", [event, data, self.origin],
        )

    async def download(self, download) -> None:
        if self.download_busy or len(self.downloads) >= 10 or self.download_bytes >= 128 * 1024**2:
            await download.cancel()
            await download.delete()
            self.notice("error", message="请等待下载完成，或关闭页面后重新下载")
            return
        self.download_busy = True
        download_id = uuid.uuid4().hex
        name = Path(download.suggested_filename.replace("\\", "/")).name[:160] or "download"
        path = Path(self.temporary.name) / download_id
        try:
            async with asyncio.timeout(120):
                incoming = path.parent / "incoming"
                pending = asyncio.create_task(download.path())
                try:
                    while not pending.done():
                        with contextlib.suppress(FileNotFoundError):
                            if sum(p.stat().st_size for p in incoming.iterdir()) > 64 * 1024**2:
                                self.notice("error", message="下载超过单文件 64 MiB 上限")
                                return
                        await asyncio.wait({pending}, timeout=0.25)
                    source = pending.result()
                finally:
                    if not pending.done():
                        pending.cancel()
                        await asyncio.gather(pending, return_exceptions=True)
                size = source.stat().st_size
                if size > 64 * 1024**2 or self.download_bytes + size > 128 * 1024**2:
                    self.notice("error", message="下载超过单文件 64 MiB 或单页面 128 MiB 上限")
                    return
                await download.save_as(path)
            self.download_bytes += size
            self.downloads[download_id] = (path, name)
            self.notice("download", id=download_id, name=name)
        except Exception:
            self.notice("error", message="网页文件下载失败")
        finally:
            with contextlib.suppress(Exception):
                await download.cancel()
                await download.delete()
            self.download_busy = False

    async def input(self, message: dict) -> None:
        if self.page is None:
            return
        kind = message.get("type")
        active = self.linked_page or self.page
        if kind in {"click", "scroll"}:
            x = min(VIEWPORT["width"] - 1, max(0, float(message["x"])))
            y = min(VIEWPORT["height"] - 1, max(0, float(message["y"])))
            if kind == "click":
                await active.mouse.click(x, y)
            else:
                await active.mouse.move(x, y)
                await active.mouse.wheel(0, max(-1200, min(1200, float(message["dy"]))))
        elif kind == "text" and isinstance(message.get("text"), str):
            await active.keyboard.insert_text(message["text"][:4096])
        elif kind == "key" and message.get("key") in {
            "Enter", "Escape", "Tab", "Shift+Tab", "Backspace", "Delete", "ArrowLeft", "ArrowRight",
            "ArrowUp", "ArrowDown", "Home", "End", "Control+a", "Meta+a",
        }:
            await active.keyboard.press(message["key"])
        elif kind == "navigate":
            await self.navigate(message["url"])
        elif kind == "resume_mini":
            await self.resume_mini_app()
        elif isinstance(kind, str) and kind in self.web_buttons and not self.linked_page:
            await self.reply(f"{kind}_pressed", {})
        elif kind == "web_popup" and self.web_popup and message.get("id") == self.web_popup[0]:
            button = message.get("button_id")
            if button is None or button in self.web_popup[1]:
                self.web_popup = None
                await self.reply("popup_closed", {} if button is None else {"button_id": button})
        elif kind == "device_reply" and isinstance(message.get("id"), str):
            await self.device_reply(message)
        elif kind == "mini_rpc_result" and isinstance(message.get("id"), str):
            await self.rpc_reply(message)
        elif kind == "fullscreen_changed" and self.body.kind == "mini":
            self.fullscreen = message.get("active") is True
            await self.reply("fullscreen_changed", {"is_fullscreen": self.fullscreen})
        elif kind == "qr_scan_result" and self.qr_request and message.get("id") == self.qr_request:
            code = message.get("data")
            if isinstance(code, str) and 0 < len(code.encode()) <= 4096:
                await self.reply("qr_text_received", {"data": code})
        elif kind == "qr_scan_closed" and self.qr_request and message.get("id") == self.qr_request:
            await self.close_qr()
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
            if not self.cleanup_complete:
                self.closed = True
                await self._close()
                self.cleanup_complete = True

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
    await wait_internal_token()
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
        previous = pages.get(str(account_id))
        if previous:
            await previous.close()
            pages.pop(str(account_id), None)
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
            await session.close()
            if pages.get(str(account_id)) is session:
                pages.pop(str(account_id))
    return {"closed": True}


@app.delete("/internal/storage/{account_id}", dependencies=[Depends(internal_access)])
async def remove_storage(request: Request, account_id: uuid.UUID):
    state = request.app.state
    account = str(account_id)
    async with state.lock:
        if session := state.pages.get(account):
            await session.close()
            state.pages.pop(account, None)
        for suffix in (".state", ".tmp", ".mini.sqlite3", ".mini.sqlite3-journal", ".mini.sqlite3-wal", ".mini.sqlite3-shm"):
            (state.directory / f"{account}{suffix}").unlink(missing_ok=True)
    return {"removed": True}


@app.websocket("/internal/pages/{account_id}/{page_id}/stream")
async def stream(socket: WebSocket, account_id: uuid.UUID, page_id: uuid.UUID):
    import hmac

    token = read_internal_token()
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
        if session.cleanup_complete and socket.app.state.pages.get(str(account_id)) is session:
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
