import asyncio
import hmac
import os
import secrets
import sqlite3
import time
from collections import deque
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import Field

from panel import __version__
from panel.admin_security import AdminSecurity, router as security_router
from panel.account_backups import router as account_backup_router
from panel.choices import router as choices_router
from panel.config import Settings
from panel.demo import DemoRuntime, seed
from panel.drafts import router as draft_router
from panel.egress_location import router as egress_location_router
from panel.http import (
    COOKIE, SESSION_TTL, AccountId, AccountPatch, Gateway, GatewayUpdate, Input, Login, NewAccount, session, sse, valid_origin,
)
from panel.message_extras import router as message_extras_router
from panel.message_tools import router as message_tools_router
from panel.notifications import router as notification_router
from panel.proxies import router as proxy_nodes_router
from panel.push import PushRelay, router as push_router
from panel.resin import Broker, ResinClient, RouteUnavailable
from panel.runtime import AccountPool, RemoteRuntime
from panel.storage import router as storage_router
from panel.sticker_tools import router as sticker_router
from panel.store import LimitReached, Store
from panel.telegram_api import router as telegram_router
from panel.web_api import router as web_router, sockets


ACCOUNT_CLEANUP_RETRY_SECONDS = 30


class Panel:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.store = Store(settings.data, settings.master_key)
        self.security = AdminSecurity(self.store, settings)
        self.broker = Broker(self.store)
        self.remote = RemoteRuntime(settings)
        if settings.mode == "demo":
            seed(self.store, settings.data)
            self.runtime = DemoRuntime(self.store, settings.upload_limit)
        else:
            self.runtime = self.remote
        self.pool = AccountPool(self.store, self.broker, self.runtime, settings)
        self.push = PushRelay(self)
        self.login_attempts: dict[str, deque] = {}
        self.pages: dict[str, dict] = {}
        self.payments: dict[str, dict] = {}
        self.uploads: dict[tuple[str, str], dict] = {}
        self.storage_cleaning: set[str] = set()
        self.page_lock = asyncio.Lock()
        self.session_backup_lock = asyncio.Lock()
        self.proxy_edit_lock = asyncio.Lock()
        self.proxy_check_limit = asyncio.Semaphore(5)
        self.draft_locks = tuple(asyncio.Lock() for _ in range(64))
        self.reaper: asyncio.Task | None = None
        self.account_cleanup: asyncio.Task | None = None
        self.cleanup_requested = asyncio.Event()
        self.closing = False

    async def start(self) -> None:
        if self.settings.mode == "live":
            await self.broker.start(self.settings.broker_bind, self.settings.broker_port)
            self.account_cleanup = asyncio.create_task(self.clean_removed_accounts())
        await self.pool.start()
        self.push.start()
        self.reaper = asyncio.create_task(self.expire_pages())

    async def close(self) -> None:
        self.closing = True
        await self.push.close()
        background = [task for task in (self.reaper, self.account_cleanup) if task is not None]
        for task in background:
            task.cancel()
        await asyncio.gather(*background, return_exceptions=True)
        await asyncio.gather(*(self.close_page(account) for account in list(self.pages)), return_exceptions=True)
        await self.pool.close()
        await self.broker.stop()
        await self.remote.close()
        if self.runtime is not self.remote:
            await self.runtime.close()

    async def clean_removed_accounts(self) -> None:
        while True:
            due = self.store.due_account_cleanups(time.time())
            if due:
                await asyncio.gather(*(self.clean_account_storage(account, worker) for account, worker in due))
                continue
            self.cleanup_requested.clear()
            with suppress(TimeoutError):
                await asyncio.wait_for(self.cleanup_requested.wait(), 5)

    async def clean_account_storage(self, account: str, worker: str) -> None:
        async with self.pool.lock(account):
            if self.store.account(account) is not None:
                self.store.finish_account_cleanup(account, worker)
                return
            try:
                removed = await self.remote.remove_storage(account, worker)
            except (HTTPException, ValueError, KeyError, TypeError):
                removed = False
            if removed:
                self.store.finish_account_cleanup(account, worker)
            else:
                self.store.defer_account_cleanup(account, worker, time.time() + ACCOUNT_CLEANUP_RETRY_SECONDS)

    async def expire_pages(self) -> None:
        while True:
            await asyncio.sleep(4)
            for account, page in list(self.pages.items()):
                max_age = 300 if page["status"] == "queued" else 25
                if not page["attached"] and time.monotonic() - page["created"] >= max_age:
                    await asyncio.gather(self.close_page(account, page["id"]), return_exceptions=True)
            async with self.page_lock:
                await self.start_queued_pages()

    def browser_count(self) -> int:
        return sum(page["status"] == "ready" for page in self.pages.values())

    async def start_queued_pages(self) -> None:
        if self.closing:
            return
        for account, page in self.pages.items():
            if self.browser_count() >= self.settings.max_browsers:
                return
            if page["status"] != "queued":
                continue
            try:
                await self.pool.require(account)
                await self.remote.request(
                    "PUT", self.remote.browser(account, page["id"]), json=page["spec"],
                )
            except HTTPException as error:
                if error.status_code == 429:
                    return
                page["status"] = "blocked"
                page["reason"] = str(error.detail)
                self.pool.browser_accounts.discard(account)
            else:
                page["status"] = "ready"
            page["created"] = time.monotonic()
            page.pop("spec")

    async def close_page(self, account: str, expected: str | None = None) -> None:
        async with self.page_lock:
            page = self.pages.get(account)
            if expected and (not page or page["id"] != expected):
                return
            if page and page["status"] == "ready" and self.settings.mode == "live":
                await self.remote.request("DELETE", self.remote.browser(account, page["id"]))
            self.pages.pop(account, None)
            self.pool.browser_accounts.discard(account)
            await self.start_queued_pages()

    def account(self, account_id: str) -> dict:
        account = self.store.account(account_id)
        if not account:
            raise HTTPException(404, "账号不存在")
        return account

    def account_state(self, account: dict) -> dict:
        """The same runtime state and last successful observation for REST and SSE."""
        view = self.pool.snapshot(account["id"])
        ip = account.get("checked_exit_ip")
        if ip is not None:
            blocked = view["status"] == "blocked"
            view["egress"] = {"status": "blocked" if blocked else "verified", "ip": ip,
                              "checked_at": account.get("exit_checked_at"), "ip_changes": account.get("exit_ip_changes"),
                              "reason": view["reason"] if blocked else None}
        return view

    def account_view(self, account: dict, include_auth: bool = False) -> dict:
        view = self.account_state(account)
        account = account.copy()
        for field in ("checked_exit_ip", "exit_checked_at", "exit_ip_changes"):
            account.pop(field, None)
        if not include_auth:
            view.pop("auth", None)
        return {**account, **view, "pinned": bool(account["pinned"])}


@asynccontextmanager
async def lifespan(app: FastAPI):
    os.umask(0o077)
    panel = Panel(Settings.from_env())
    app.state.panel = panel
    await panel.start()
    try:
        yield
    finally:
        await panel.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
api = APIRouter(prefix="/api", dependencies=[Depends(session)])


@app.middleware("http")
async def browser_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Frame-Options"] = "DENY"
    if request.url.path.startswith("/api"):
        response.headers.setdefault("Cache-Control", "private, no-store")
    else:
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; "
            "frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
        )
    return response


@app.get("/api/health")
async def health():
    return {"status": "ok"}


@app.get("/api/session")
async def current_session(request: Request):
    panel = request.app.state.panel
    token = request.cookies.get(COOKIE, "")
    return {
        "authenticated": panel.store.session_valid(token),
        "totp": panel.security.enabled(),
        "demo": panel.settings.mode == "demo",
        "username": panel.settings.username if panel.store.session_valid(token) else None,
    }


@app.post("/api/session")
async def login(request: Request, response: Response, body: Login):
    panel = request.app.state.panel
    settings = panel.settings
    if request.headers.get("x-panel-request") != "1" or not valid_origin(request, settings.public_origin):
        raise HTTPException(403, "请求来源无效")
    source = request.client.host if request.client else "local"
    now = time.monotonic()
    for address, history in list(panel.login_attempts.items()):
        if history and history[-1] < now - 300:
            del panel.login_attempts[address]
    history = panel.login_attempts.setdefault(source, deque(maxlen=8))
    if len(history) == history.maxlen and history[0] > now - 300:
        raise HTTPException(429, "登录尝试过多，请稍后再试")
    valid_user = hmac.compare_digest(body.username.encode(), settings.username.encode())
    valid_password = hmac.compare_digest(body.password.encode(), settings.password.encode())
    if not valid_user or not valid_password or not panel.security.check(body.code):
        history.append(now)
        panel.security.record(request, "failure")
        raise HTTPException(401, "用户名、密码或动态验证码错误")
    panel.login_attempts.pop(source, None)
    token = secrets.token_urlsafe(32)
    panel.store.put_session(token, SESSION_TTL)
    panel.security.record(request, "login", token)
    response.set_cookie(COOKIE, token, max_age=SESSION_TTL, secure=settings.secure_cookies, httponly=True, samesite="strict")
    return {"authenticated": True, "username": settings.username, "demo": settings.mode == "demo",
            "totp": panel.security.enabled()}


@api.delete("/session")
async def logout(request: Request, response: Response):
    panel = request.app.state.panel
    panel.store.drop_session(request.cookies.get(COOKIE, ""))
    panel.security.record(request, "logout")
    response.delete_cookie(COOKIE, secure=panel.settings.secure_cookies, httponly=True, samesite="strict")
    return {"authenticated": False}


@api.get("/state")
async def state(request: Request):
    panel = request.app.state.panel
    return {
        "version": __version__,
        "accounts": [panel.account_view(account) for account in panel.store.accounts()],
        "gateways": panel.store.gateways(),
        "proxy_nodes": panel.store.proxy_nodes(),
        "pending_account_cleanups": panel.store.pending_cleanup_count(),
        "limits": {"accounts": panel.settings.max_accounts, "online": panel.settings.max_online,
                   "browsers": panel.settings.max_browsers},
        "queue": len(panel.pool.waiting), "active_browsers": panel.browser_count(),
    }


@api.post("/gateways", status_code=201)
async def create_gateway(request: Request, body: Gateway):
    return request.app.state.panel.store.create_gateway(body.model_dump())


@api.post("/gateways/{gateway_id}/check")
async def check_gateway(request: Request, gateway_id: str):
    panel = request.app.state.panel
    gateway = panel.store.gateway(gateway_id, secrets=panel.settings.mode == "live")
    if not gateway:
        raise HTTPException(404, "代理不存在")
    if panel.settings.mode == "demo":
        return {"connected": False, "demo": True}
    try:
        ip = await ResinClient(gateway).egress_ip()
        return {"connected": True, "ip": ip}
    except RouteUnavailable as error:
        raise HTTPException(502, str(error)) from None


@api.put("/gateways/{gateway_id}")
async def edit_gateway(request: Request, gateway_id: str, body: GatewayUpdate):
    panel = request.app.state.panel
    gateway = panel.store.update_gateway(gateway_id, body.model_dump())
    if gateway is None:
        raise HTTPException(404, "代理不存在")
    await asyncio.shield(panel.broker.reconfigure_gateway(gateway_id))
    return gateway


@api.delete("/gateways/{gateway_id}")
async def delete_gateway(request: Request, gateway_id: str):
    try:
        if not request.app.state.panel.store.delete_gateway(gateway_id):
            raise HTTPException(404, "代理不存在")
    except sqlite3.IntegrityError:
        raise HTTPException(409, "请先解除使用该代理的账号绑定") from None
    return {"deleted": True}


class BulkBindings(Input):
    account_ids: list[str] = Field(min_length=1, max_length=100)
    gateway_id: str | None = None
    proxy_node_id: str | None = None


def validate_proxy(store: Store, gateway_id: str | None, node_id: str | None) -> None:
    if gateway_id and node_id:
        raise HTTPException(422, "每个账号只能选择一个代理出口")
    if gateway_id and not store.gateway(gateway_id):
        raise HTTPException(422, "绑定的 Resin 网关不存在")
    if node_id and not store.proxy_node(node_id):
        raise HTTPException(422, "绑定的代理节点不存在")


@api.put("/bindings")
async def bind_accounts(request: Request, body: BulkBindings):
    panel = request.app.state.panel
    if not (body.gateway_id or body.proxy_node_id):
        raise HTTPException(422, "请选择代理出口")
    validate_proxy(panel.store, body.gateway_id, body.proxy_node_id)
    bindings = {"gateway_id": body.gateway_id, "proxy_node_id": body.proxy_node_id}
    if any(not panel.store.account(account) for account in body.account_ids):
        raise HTTPException(404, "部分账号已不存在")
    updated = []
    unavailable = []
    for identity in dict.fromkeys(body.account_ids):
        try:
            async with panel.pool.lock(identity):
                record = panel.account(identity)
                if any(record[key] != value for key, value in bindings.items()):
                    await panel.close_page(identity)
                    await panel.pool.stop_locked(identity)
                    record = panel.store.update_account(identity, bindings)
                if record["pinned"]:
                    await panel.pool.enqueue(record)
                updated.append(identity)
        except (HTTPException, sqlite3.IntegrityError):
            unavailable.append(identity)
    return {"updated": updated, "unavailable": unavailable}


@api.post("/accounts", status_code=201)
async def create_account(request: Request, body: NewAccount):
    panel = request.app.state.panel
    gateway = str(body.gateway_id) if body.gateway_id else None
    node = str(body.proxy_node_id) if body.proxy_node_id else None
    validate_proxy(panel.store, gateway, node)
    try:
        account = panel.store.create_account(
            body.name, body.grouping.strip(), gateway, panel.settings.max_accounts, proxy_node_id=node,
        )
    except sqlite3.IntegrityError:
        raise HTTPException(422, "绑定的代理出口不存在") from None
    except LimitReached:
        raise HTTPException(409, "账号数量已达到 1,000 个") from None
    return panel.account_view(account, include_auth=True)


@api.get("/accounts/{account_id}")
async def get_account(request: Request, account: AccountId):
    panel = request.app.state.panel
    record = panel.account(account)
    device = panel.pool.describe_device(account)
    return {**panel.account_view(record, include_auth=True), "device": device}


class DiagnosticsSetting(Input):
    enabled: bool


@api.put("/accounts/{account_id}/diagnostics")
async def set_account_diagnostics(request: Request, account: AccountId, body: DiagnosticsSetting):
    panel = request.app.state.panel
    panel.account(account)
    panel.pool.set_diagnostics(account, body.enabled)
    return {"enabled": body.enabled}


@api.get("/accounts/{account_id}/diagnostics")
async def account_diagnostics(request: Request, account: AccountId):
    panel = request.app.state.panel
    panel.account(account)
    log = panel.pool.diagnostics.get(account)
    if log is None:
        raise HTTPException(404, "实时日志已关闭")
    token = request.cookies.get(COOKIE, "")
    raw_cursor = request.headers.get("last-event-id", "")
    cursor = int(raw_cursor) if raw_cursor.isdecimal() and len(raw_cursor) < 16 else 0

    async def events():
        nonlocal cursor
        while panel.store.session_valid(token):
            if log.closed:
                yield sse("diagnostics_closed", {})
                return
            signal = log.changed
            entries = [entry for entry in log.entries if entry["id"] > cursor]
            if entries:
                cursor = entries[-1]["id"]
                yield sse("diagnostics", {"entries": entries}, cursor)
            else:
                try:
                    await asyncio.wait_for(signal.wait(), 10)
                except TimeoutError:
                    yield ": heartbeat\n\n"

    return StreamingResponse(events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


@api.patch("/accounts/{account_id}")
async def edit_account(request: Request, account: AccountId, body: AccountPatch):
    panel = request.app.state.panel
    values = body.model_dump(exclude_unset=True, mode="json")
    for field in ("name", "grouping", "pinned"):
        if field in values and values[field] is None:
            raise HTTPException(422, "账号字段不能设置为空值")
    if "name" in values:
        values["name"] = values["name"].strip()
        if not values["name"]:
            raise HTTPException(422, "账号名称不能为空")
    async with panel.pool.lock(account):
        prior = panel.account(account)
        validate_proxy(panel.store, values.get("gateway_id"), values.get("proxy_node_id"))
        if values.get("gateway_id"):
            values["proxy_node_id"] = None
        elif values.get("proxy_node_id"):
            values["gateway_id"] = None
        if any(key in values and values[key] != prior[key] for key in ("gateway_id", "proxy_node_id")):
            await panel.close_page(account)
            await panel.pool.stop_locked(account)
        try:
            updated = panel.store.update_account(account, values)
        except sqlite3.IntegrityError:
            raise HTTPException(422, "绑定的代理出口不存在") from None
        if updated["pinned"] and (updated["gateway_id"] or updated["proxy_node_id"] or panel.settings.mode == "demo"):
            await panel.pool.enqueue(updated)
    return panel.account_view(updated, include_auth=True)


@api.post("/accounts/{account_id}/connect")
async def connect_account(request: Request, account: AccountId):
    panel = request.app.state.panel
    async with panel.pool.lock(account):
        record = panel.account(account)
        await panel.pool.enqueue(record)
    return panel.account_view(record, include_auth=True)


@api.post("/accounts/{account_id}/disconnect")
async def disconnect_account(request: Request, account: AccountId):
    panel = request.app.state.panel
    async with panel.pool.lock(account):
        panel.account(account)
        await panel.close_page(account)
        await panel.pool.stop_locked(account)
        record = panel.store.update_account(account, {"pinned": False})
    return panel.account_view(record, include_auth=True)


@api.post("/accounts/{account_id}/route")
async def check_route(request: Request, account: AccountId):
    panel = request.app.state.panel
    async with panel.pool.lock(account):
        record = panel.account(account)
        if not (record["gateway_id"] or record["proxy_node_id"]):
            raise HTTPException(409, "请先绑定代理出口")
        if panel.settings.mode == "demo":
            return {"ip": "198.51.100.24", "status": "verified", "checked_at": time.time(), "ip_changes": 0, "demo": True}
        try:
            route = await panel.broker.account_route(record)
            ip = await route.probe()
            return {"status": "verified", "reason": None, **panel.store.record_account_egress(account, ip)}
        except RouteUnavailable as error:
            raise HTTPException(502, str(error)) from None
        finally:
            if account not in panel.pool.active:
                await panel.broker.remove(account)


@api.delete("/accounts/{account_id}")
async def remove_account(request: Request, account: AccountId):
    panel = request.app.state.panel
    live = panel.settings.mode == "live"
    async with panel.pool.lock(account):
        async with panel.page_lock:
            pending = panel.store.delete_account(account, cleanup_workers=live)
            panel.pages.pop(account, None)
            panel.pool.set_diagnostics(account, False)
        await panel.pool.stop_locked(account, defer_worker_stop=live)
        if pending:
            panel.cleanup_requested.set()
    return {"deleted": True, "cleanup_pending": pending}


app.include_router(api)
app.include_router(security_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(account_backup_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(telegram_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(choices_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(egress_location_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(proxy_nodes_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(draft_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(message_extras_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(message_tools_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(notification_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(push_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(storage_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(sticker_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(web_router, prefix="/api", dependencies=[Depends(session)])
app.include_router(sockets, prefix="/api")

DIST = Path(os.environ.get("PANEL_FRONTEND_DIR", "frontend/dist")).resolve()
if (DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")


@app.get("/service-worker.js", include_in_schema=False)
async def service_worker():
    path = DIST / "service-worker.js"
    if not path.is_file():
        raise HTTPException(404, "推送脚本尚未构建")
    return FileResponse(path, media_type="text/javascript", headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})


@app.get("/{page:path}", include_in_schema=False)
async def frontend(page: str):
    if page == "api" or page.startswith("api/") or not (DIST / "index.html").is_file():
        raise HTTPException(404, "页面不存在")
    return FileResponse(DIST / "index.html")
