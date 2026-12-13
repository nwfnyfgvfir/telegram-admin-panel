import asyncio
import contextlib
import sqlite3
import time
from collections import OrderedDict

import httpx
from fastapi import HTTPException

from panel.config import Settings
from panel.device import tdlib_device
from panel.diagnostics import AUTH_STATES, AccountDiagnostics, diagnostic_error
from panel.media import MediaEdit
from panel.resin import Broker, RouteUnavailable
from panel.session_backup import SESSION_LIMIT, read_limited
from panel.store import Store


class RemoteRuntime:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.http = httpx.AsyncClient(
            headers={"Authorization": f"Bearer {settings.internal_token}"}, timeout=20, trust_env=False,
        )

    def telegram(self, account_id: str = "") -> str:
        base = f"{self.settings.telegram_runtime}/internal/accounts"
        return f"{base}/{account_id}" if account_id else base

    def browser(self, account_id: str, page_id: str) -> str:
        return f"{self.settings.browser_runtime}/internal/pages/{account_id}/{page_id}"

    async def request(self, method: str, url: str, **kwargs) -> dict:
        service = "Telegram 工作进程" if url.startswith(self.telegram()) else "隔离浏览器工作进程"
        try:
            try:
                response = await self.http.request(method, url, **kwargs)
            except (httpx.ConnectError, httpx.ConnectTimeout):
                if method != "DELETE":
                    raise
                await asyncio.sleep(0.3)
                response = await self.http.request(method, url, **kwargs)
        except httpx.TimeoutException:
            raise HTTPException(504, f"{service}响应超时，请核对操作状态") from None
        except httpx.HTTPError:
            raise HTTPException(503, f"无法连接{service}，请在服务恢复后重试") from None
        if response.is_error:
            detail = response.json()["detail"] if "json" in response.headers.get("content-type", "") else f"{service}请求失败"
            raise HTTPException(response.status_code, detail)
        return response.json()

    async def start(self, account_id: str, database_key: str, socks_token: str, device: dict[str, str], *,
                    reset_qr: bool = False) -> dict:
        body = {"database_key": database_key, "socks_token": socks_token, "device": tdlib_device(device)}
        if reset_qr:
            body["reset_qr"] = True
        return await self.request("PUT", self.telegram(account_id), json=body, timeout=25 if reset_qr else 20)

    async def stop(self, account_id: str) -> None:
        await self.request("DELETE", self.telegram(account_id))

    async def remove_storage(self, account_id: str, worker: str) -> bool:
        endpoint = (f"{self.telegram(account_id)}/storage" if worker == "telegram"
                    else f"{self.settings.browser_runtime.rstrip('/')}/internal/storage/{account_id}")
        result = await self.request("DELETE", endpoint)
        return isinstance(result, dict) and result.get("removed") is True

    async def read_login_backup(self, account_id: str) -> tuple[bytes, bool]:
        try:
            async with self.http.stream("GET", f"{self.telegram(account_id)}/login-backup", timeout=35) as response:
                if response.is_error:
                    if response.status_code in {404, 409, 413, 503}:
                        await response.aread()
                        raise HTTPException(response.status_code, response.json()["detail"])
                    raise HTTPException(503, "Telegram 工作进程暂时无法读取登录库")
                test_dc = response.headers.get("x-telegram-test-dc")
                if test_dc not in {"0", "1"}:
                    raise HTTPException(503, "Telegram 工作进程未返回有效的登录库")
                return await read_limited(response.aiter_bytes(), SESSION_LIMIT), test_dc == "1"
        except (httpx.HTTPError, ValueError, KeyError):
            raise HTTPException(503, "Telegram 工作进程暂时无法读取登录库") from None

    async def install_login_backup(self, account_id: str, data: bytes, test_dc: bool) -> None:
        result = await self.request("PUT", f"{self.telegram(account_id)}/login-backup", content=data, timeout=35,
                                    headers={"X-Telegram-Test-DC": "1" if test_dc else "0"})
        if result.get("restored") is not True:
            raise HTTPException(503, "Telegram 工作进程未确认登录库写入")

    async def states(self) -> dict:
        return await self.request("GET", self.telegram())

    async def call(self, account_id: str, body: dict) -> dict:
        return await self.request("POST", f"{self.telegram(account_id)}/call", json=body, timeout=40)

    async def events(self, account_id: str, after: int) -> dict:
        return await self.request("GET", f"{self.telegram(account_id)}/events", params={"after": after, "wait": 12})

    async def upload(self, account_id: str, upload_id: str, filename: str, stream, offset: int | None = None,
                     total: int | None = None) -> dict:
        params = {key: value for key, value in {"offset": offset, "total": total}.items() if value is not None}
        return await self.request(
            "PUT", f"{self.telegram(account_id)}/uploads/{upload_id}", headers={"X-Filename": filename},
            params=params, content=stream, timeout=120,
        )

    async def upload_state(self, account_id: str, upload_id: str) -> dict:
        return await self.request("GET", f"{self.telegram(account_id)}/uploads/{upload_id}")

    async def stale_uploads(self, account_id: str, clear: bool) -> dict:
        return await self.request("POST", f"{self.telegram(account_id)}/stale-uploads", params={"clear": clear}, timeout=120)

    async def prepare(self, account_id: str, path: str, edit: MediaEdit) -> dict:
        return await self.request("POST", f"{self.telegram(account_id)}/media", json={"path": path, **edit.model_dump()}, timeout=130)

    async def file(self, account_id: str, file_id: int, inline: bool, byte_range: str | None) -> httpx.Response:
        mode = "true" if inline else "false"
        headers = {"Range": byte_range} if byte_range else None
        return await self.stream_file(f"{self.telegram(account_id)}/files/{file_id}?inline={mode}", headers)

    async def stream_file(self, url: str, headers: dict | None = None) -> httpx.Response:
        try:
            request = self.http.build_request("GET", url, timeout=130, headers=headers)
            response = await self.http.send(request, stream=True)
        except httpx.HTTPError:
            raise HTTPException(503, "内部文件服务暂时不可用") from None
        if response.is_error:
            await response.aread()
            await response.aclose()
            raise HTTPException(response.status_code, "文件还未就绪")
        return response

    async def close(self) -> None:
        await self.http.aclose()


class AccountPool:
    def __init__(self, store: Store, broker: Broker, runtime, settings: Settings) -> None:
        self.store = store
        self.broker = broker
        self.runtime = runtime
        self.settings = settings
        self.active: dict[str, dict] = {}
        self.waiting: OrderedDict[str, None] = OrderedDict()
        self.failures: dict[str, tuple[str, str]] = {}
        self.diagnostics: dict[str, AccountDiagnostics] = {}
        self.retries: dict[str, float] = {}
        self.locks: dict[str, asyncio.Lock] = {}
        self.allocator = asyncio.Lock()
        self.changed = asyncio.Event()
        self.tasks: set[asyncio.Task] = set()
        self.monitor_task: asyncio.Task | None = None
        self.busy: dict[str, int] = {}
        self.browser_accounts: set[str] = set()
        self.stopping = False

    def lock(self, account: str) -> asyncio.Lock:
        return self.locks.setdefault(account, asyncio.Lock())

    def record_diagnostic(self, account: str, level: str, message: str) -> None:
        if log := self.diagnostics.get(account):
            log.add(level, message)

    def set_diagnostics(self, account: str, enabled: bool) -> None:
        if enabled:
            if account not in self.diagnostics:
                self.diagnostics[account] = AccountDiagnostics()
                self.record_diagnostic(account, "info", "实时日志已开启")
                status = self.snapshot(account)["status"]
                if status == "worker_error":
                    self.record_diagnostic(account, "error", "上次连接在 Telegram 工作进程阶段失败")
                elif status == "blocked":
                    self.record_diagnostic(account, "error", "上次代理连接失败")
        elif log := self.diagnostics.pop(account, None):
            log.close()

    def record_runtime_state(self, account: str, previous: dict | None, current: dict) -> None:
        if account not in self.diagnostics:
            return
        prior = previous or {}
        auth = (current.get("auth") or {}).get("@type")
        if auth in AUTH_STATES and auth != (prior.get("auth") or {}).get("@type"):
            self.record_diagnostic(account, "info", AUTH_STATES[auth])
        if current.get("connection") == "connectionStateReady" and prior.get("connection") != "connectionStateReady":
            self.record_diagnostic(account, "info", "Telegram 网络已连接")
        if current.get("failure") and current.get("failure") != prior.get("failure"):
            self.record_diagnostic(account, "error", "TDLib 工作进程报告异常")

    async def start(self) -> None:
        self.monitor_task = asyncio.create_task(self.monitor())

    def _task(self, coroutine) -> None:
        job = asyncio.create_task(coroutine)
        self.tasks.add(job)
        job.add_done_callback(self.tasks.discard)

    async def enqueue(self, account: dict) -> dict:
        account_id = account["id"]
        if self.settings.mode == "live" and not (account["gateway_id"] or account.get("proxy_node_id")):
            raise HTTPException(409, "请先为账号绑定代理出口")
        if account_id in self.active:
            self.active[account_id]["touched"] = time.monotonic()
            return self.snapshot(account_id)
        async with self.allocator:
            if account_id not in self.waiting:
                self.record_diagnostic(account_id, "info", "已加入会话连接队列")
            self.waiting.setdefault(account_id, None)
            self.failures.pop(account_id, None)
            self.retries.pop(account_id, None)
            self.fill()
        return self.snapshot(account_id)

    def fill(self) -> None:
        while self.waiting and len(self.active) < self.settings.max_online and not self.stopping:
            account_id, _ = self.waiting.popitem(last=False)
            self.active[account_id] = {"touched": time.monotonic(), "state": None}
            self._task(self._activate(account_id))

    async def _activate(self, account_id: str) -> None:
        async with self.lock(account_id):
            account = self.store.account(account_id)
            if account is None or account_id not in self.active or self.stopping:
                self.active.pop(account_id, None)
                self.fill()
                return
            device = self.store.account_device(account_id)
            if device is None:
                self.active.pop(account_id, None)
                self.fill()
                return
            try:
                if self.settings.mode == "live":
                    self.record_diagnostic(account_id, "info", "正在准备账号的 SOCKS5 代理")
                    await self.broker.account_route(account)
                self.record_diagnostic(account_id, "info", "正在连接 Telegram 工作进程")
                response = await self.runtime.start(
                    account_id, self.store.telegram_database_key(account_id), self.store.account_key(account_id, "socks"), device,
                )
                self.active[account_id]["state"] = response
                self.record_diagnostic(account_id, "info", "Telegram 工作进程已响应")
                self.record_runtime_state(account_id, None, response)
                self.retries.pop(account_id, None)
            except (HTTPException, RouteUnavailable) as error:
                self.active.pop(account_id, None)
                if isinstance(error, HTTPException):
                    self.failures[account_id] = ("worker_error", str(error.detail))
                    self.record_diagnostic(account_id, "error", f"启动会话失败 · {diagnostic_error(error)}")
                else:
                    self.failures[account_id] = ("blocked", str(error))
                    self.record_diagnostic(account_id, "error", f"配置代理出口失败 · {error}")
                self.retries[account_id] = time.monotonic() + 30
                await self.broker.remove(account_id)
                self.fill()
            finally:
                self.changed.set()

    def snapshot(self, account_id: str) -> dict:
        entry = self.active.get(account_id)
        view = entry["state"] if entry else None
        route = self.broker.routes.get(account_id)
        failure_status, failure_reason = self.failures.get(account_id, ("offline", None))
        if entry is None:
            status = "queued" if account_id in self.waiting else failure_status
        elif view is None:
            status = "connecting"
        elif route and route.status == "blocked":
            status = "blocked"
        elif view.get("failure"):
            status = "worker_error"
        elif view["auth"]["@type"] != "authorizationStateReady":
            status = "authorization"
        elif view["connection"] == "connectionStateReady":
            status = "online"
        else:
            status = "connecting"
        user = view.get("user") if view and status == "online" else None
        photo = ((user or {}).get("profile_photo") or {}).get("small") or {}
        egress = view.get("egress") if self.settings.mode == "demo" and status == "online" else None
        return {
            "status": status,
            "auth": view["auth"] if view else None,
            "photo_file_id": photo.get("id"),
            "egress": egress,
            "reason": (route.reason if route else None) or (egress or {}).get("reason") or (view or {}).get("failure") or failure_reason,
            "flood_until": (view or {}).get("flood_until"),
            "diagnostics_enabled": account_id in self.diagnostics,
        }

    def describe_device(self, account_id: str) -> dict | None:
        persisted = self.store.account_device(account_id)
        if persisted is None:
            return None
        entry = self.active.get(account_id)
        state = entry["state"] if entry else None
        if device := (state or {}).get("device"):
            source = "demo" if self.settings.mode == "demo" else "tdlib"
            return {**persisted, **device, "source": source}
        return {**persisted, "source": "persisted"}

    async def require(self, account_id: str, authorized: bool = True) -> dict:
        account = self.store.account(account_id)
        if account is None:
            raise HTTPException(404, "账号不存在")
        if account_id not in self.active:
            view = await self.enqueue(account)
            raise HTTPException(409, "账号正在排队" if view["status"] == "queued" else "账号正在连接")
        entry = self.active[account_id]
        entry["touched"] = time.monotonic()
        if not entry["state"]:
            raise HTTPException(409, "账号正在连接")
        if authorized and entry["state"]["auth"]["@type"] != "authorizationStateReady":
            raise HTTPException(409, "请先登录 Telegram")
        if self.settings.mode == "live":
            route = self.broker.routes.get(account_id)
            if not route or route.status == "blocked":
                raise HTTPException(503, "代理出口尚未恢复")
        return account

    async def call(self, account_id: str, body: dict, authorized: bool = True) -> dict:
        await self.require(account_id, authorized)
        self.busy[account_id] = self.busy.get(account_id, 0) + 1
        try:
            return await self.runtime.call(account_id, body)
        finally:
            self.busy[account_id] -= 1
            if account_id in self.active:
                self.active[account_id]["touched"] = time.monotonic()

    async def switch_to_phone(self, account_id: str) -> None:
        async with self.lock(account_id):
            await self.require(account_id, authorized=False)
            phase = self.active[account_id]["state"]["auth"]["@type"]
            if phase == "authorizationStateWaitPhoneNumber":
                return
            if self.settings.mode != "live" or phase != "authorizationStateWaitOtherDeviceConfirmation":
                raise HTTPException(409, "登录状态已变化，请按当前步骤继续")
            device = self.store.account_device(account_id)
            if device is None:
                raise HTTPException(404, "账号不存在")
            state = await self.runtime.start(
                account_id, self.store.account_key(account_id, "tdlib"), self.store.account_key(account_id, "socks"), device,
                reset_qr=True,
            )
            self.active[account_id] = {"touched": time.monotonic(), "state": state}
            self.record_runtime_state(account_id, None, state)
            self.changed.set()

    async def stop_account(self, account_id: str) -> None:
        async with self.lock(account_id):
            await self.stop_locked(account_id)

    async def stop_locked(self, account_id: str, *, defer_worker_stop: bool = False) -> None:
        self.waiting.pop(account_id, None)
        self.failures.pop(account_id, None)
        self.retries.pop(account_id, None)
        self.browser_accounts.discard(account_id)
        await self.broker.remove(account_id)
        if account_id in self.active:
            if not defer_worker_stop:
                await self.runtime.stop(account_id)
            self.active.pop(account_id, None)
        self.fill()
        self.changed.set()

    async def refresh(self) -> None:
        observed = [(account, entry, entry["state"]) for account, entry in self.active.items()]
        states = await self.runtime.states()
        for account in states.keys() - self.active.keys():
            async with self.lock(account):
                if account not in self.active:
                    await self.runtime.stop(account)
        for account, entry, prior in observed:
            if self.active.get(account) is not entry or entry["state"] is not prior:
                continue
            if account not in states:
                if prior is not None:
                    self.active.pop(account, None)
                    await self.broker.remove(account)
                    self.fill()
                continue
            state = states[account]
            entry["state"] = state
            self.record_runtime_state(account, prior, state)
            if state["user"] and entry.get("remembered_user") != state["user"]:
                try:
                    self.store.remember_user(account, state["user"])
                except sqlite3.IntegrityError:
                    state["failure"] = "这个 Telegram 账号已有独立的面板记录"
                else:
                    entry["remembered_user"] = state["user"]
            if state["auth"]["@type"] == "authorizationStateClosed" or state.get("failure"):
                reason = state.get("failure")
                try:
                    async with self.lock(account):
                        if self.active.get(account) is not entry or entry["state"] is not state:
                            continue
                        await self.stop_locked(account)
                except HTTPException:
                    continue
                if reason:
                    self.failures[account] = ("worker_error", reason)
                    self.retries[account] = time.monotonic() + 30
            elif prior and prior["user"] and not state["user"]:
                self.store.clear_user(account)
                entry.pop("remembered_user", None)

    async def monitor(self) -> None:
        while True:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self.changed.wait(), 2)
            self.changed.clear()
            with contextlib.suppress(HTTPException):
                await self.refresh()
            now = time.monotonic()
            accounts = self.store.accounts()
            for account in accounts:
                account_id = account["id"]
                entry = self.active.get(account_id)
                if (
                    account["pinned"] and not entry and account_id not in self.waiting
                    and (account["gateway_id"] or account.get("proxy_node_id") or self.settings.mode == "demo")
                    and now >= self.retries.get(account_id, 0)
                ):
                    with contextlib.suppress(HTTPException):
                        await self.enqueue(account)
                if entry and not account["pinned"] and not self.busy.get(account_id) and account_id not in self.browser_accounts:
                    delay = 90 if self.waiting else 600
                    if now - entry["touched"] > delay:
                        with contextlib.suppress(HTTPException):
                            await self.stop_account(account_id)

    async def close(self) -> None:
        self.stopping = True
        if self.monitor_task:
            self.monitor_task.cancel()
            await asyncio.gather(self.monitor_task, return_exceptions=True)
        await asyncio.gather(*list(self.tasks), return_exceptions=True)
        await asyncio.gather(*(self.stop_account(account) for account in list(self.active)), return_exceptions=True)
