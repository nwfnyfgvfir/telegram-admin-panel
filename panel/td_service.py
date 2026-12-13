import asyncio
import contextlib
import hmac
import json
import logging
import os
import re
import shutil
import stat
import sys
import time
import uuid
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator

from panel.config import read_internal_token, wait_internal_token
from panel.device import validate_tdlib_device
from panel.media import MediaEdit, prepare_media
from panel.session_backup import SESSION_LIMIT, read_limited
from panel.uploads import Uploads, file_response


log = logging.getLogger(__name__)
INTERESTING = {
    "updateNewMessage", "updateMessageContent", "updateMessageEdited", "updateMessageSendSucceeded",
    "updateMessageSendFailed", "updateDeleteMessages", "updateNewChat", "updateChatLastMessage",
    "updateChatPosition", "updateChatReadInbox", "updateChatReadOutbox", "updateChatUnreadMentionCount",
    "updateChatIsMarkedAsUnread", "updateMessageIsPinned",
    "updateChatTitle", "updateChatPhoto", "updateChatNotificationSettings", "updateChatAction",
    "updateStory", "updateChatActiveStories", "updateChatFolders", "updateConnectionState",
    "updateAuthorizationState", "updateFile", "updateNewCallbackQuery", "updateQuickReplyShortcuts",
    "updateOwnedStarCount", "updateActiveNotifications", "updateNotificationGroup",
    "updateChatDraftMessage", "updateForumTopic", "updateMessageInteractionInfo",
}


class TelegramError(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class DeviceParameters(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_model: str = Field(min_length=1, max_length=120)
    system_version: str = Field(min_length=1, max_length=80)
    application_version: str = Field(min_length=1, max_length=40)
    system_language_code: str = Field(min_length=2, max_length=32)

    @model_validator(mode="after")
    def check_values(self) -> "DeviceParameters":
        cleaned = validate_tdlib_device(self.model_dump())
        for field, value in cleaned.items():
            setattr(self, field, value)
        return self


class StartClient(BaseModel):
    model_config = ConfigDict(extra="forbid")
    database_key: str
    socks_token: str
    device: DeviceParameters
    reset_qr: bool = False


class TelegramProcess:
    def __init__(self, process: asyncio.subprocess.Process, directory: Path) -> None:
        self.process = process
        self.directory = directory
        self.uploads = Uploads(directory / "uploads", int(os.environ.get("PANEL_UPLOAD_LIMIT_MIB", "4096")) * 1024 * 1024)
        self.auth: dict = {"@type": "authorizationStateWaitTdlibParameters"}
        self.connection = "connectionStateConnecting"
        self.user: dict | None = None
        self.device: dict[str, str] | None = None
        self.failure: str | None = None
        self.flood_until = 0.0
        self.pending: dict[str, asyncio.Future] = {}
        self.events: deque[tuple[int, dict]] = deque(maxlen=512)
        self.cursor = 0
        self.folders: list[dict] = []
        self.condition = asyncio.Condition()
        self.reader = asyncio.create_task(self.read_events())

    @classmethod
    async def start(cls, directory: Path, configuration: dict) -> "TelegramProcess":
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "panel.td_process",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            limit=16 * 1024 * 1024,
        )
        worker = cls(process, directory)
        try:
            await worker.write({"directory": str(directory), **configuration})
            return worker
        except BaseException:
            await worker.stop()
            raise

    def snapshot(self) -> dict:
        return {
            "auth": self.auth, "connection": self.connection, "user": self.user,
            "failure": self.failure, "flood_until": self.flood_until, "cursor": self.cursor,
            "folders": self.folders, "device": self.device,
        }

    async def write(self, request: dict) -> None:
        if self.process.returncode is not None:
            raise TelegramError(503, "Telegram 工作进程已退出")
        try:
            self.process.stdin.write(json.dumps(request, ensure_ascii=True).encode() + b"\n")
            await self.process.stdin.drain()
        except (BrokenPipeError, ConnectionError):
            raise TelegramError(503, "Telegram 工作进程已断开") from None

    async def call(self, request: dict, timeout: int = 35) -> dict:
        if self.failure:
            raise TelegramError(503, self.failure)
        if self.flood_until > time.time() and not request["@type"].startswith(("get", "download", "load", "search")):
            raise TelegramError(429, f"FLOOD_WAIT_{int(self.flood_until - time.time()) + 1}")
        request_id = uuid.uuid4().hex
        pending = asyncio.get_running_loop().create_future()
        self.pending[request_id] = pending
        try:
            await self.write({**request, "@extra": request_id})
            response = await asyncio.wait_for(pending, timeout)
        except TimeoutError:
            raise TelegramError(504, "Telegram 操作结果尚未确认") from None
        finally:
            self.pending.pop(request_id, None)
        if response.get("@type") == "error":
            message = response.get("message", "Telegram 请求失败")
            wait = re.search(r"(?:FLOOD_WAIT_|retry after )(\d+)", message, flags=re.IGNORECASE)
            if wait:
                self.flood_until = max(self.flood_until, time.time() + int(wait[1]))
                raise TelegramError(429, f"FLOOD_WAIT_{wait[1]}")
            raise TelegramError(response.get("code", 400), message)
        return response

    async def read_events(self) -> None:
        try:
            while line := await self.process.stdout.readline():
                obj = json.loads(line)
                kind = obj.get("@type")
                if extra := obj.pop("@extra", None):
                    if (future := self.pending.get(extra)) and not future.done():
                        future.set_result(obj)
                    continue
                if kind == "runtimeUser":
                    self.user = obj["user"]
                elif kind == "runtimeDevice":
                    self.device = obj["device"]
                elif kind == "runtimeError":
                    self.failure = obj["message"]
                    log.warning("TDLib setup failed: %s", obj.get("reason", "unknown"))
                elif kind == "updateAuthorizationState":
                    self.auth = obj["authorization_state"]
                    if self.auth["@type"] == "authorizationStateClosed":
                        self.process.stdin.close()
                    elif self.auth["@type"] == "authorizationStateLoggingOut":
                        self.user = None
                elif kind == "updateConnectionState":
                    self.connection = obj["state"]["@type"]
                elif kind == "updateChatFolders":
                    self.folders = obj["chat_folders"]
                if kind in INTERESTING or kind in {"runtimeUser", "runtimeError"}:
                    # File updates contain internal filesystem paths; the API resolves files by id.
                    if kind == "updateFile":
                        file = obj["file"]
                        obj = {"@type": kind, "id": file["id"], "size": file["size"],
                               "downloaded": file["local"]["downloaded_size"],
                               "complete": file["local"]["is_downloading_completed"]}
                    async with self.condition:
                        self.cursor += 1
                        self.events.append((self.cursor, obj))
                        self.condition.notify_all()
        except (ValueError, OSError):
            self.failure = "Telegram 工作进程返回了无效数据"
            self.process.stdin.close()
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_result({"@type": "error", "code": 503, "message": "Telegram 工作进程已断开"})
            if self.auth["@type"] != "authorizationStateClosed":
                self.failure = self.failure or "Telegram 工作进程已退出"
            async with self.condition:
                self.condition.notify_all()

    async def updates(self, after: int, wait: float) -> dict:
        if after == self.cursor and wait and not self.reader.done():
            async with self.condition:
                if after == self.cursor and not self.reader.done():
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(self.condition.wait(), wait)
        reset = after > self.cursor or bool(self.events and after < self.events[0][0] - 1)
        return {
            "cursor": self.cursor, "reset": reset,
            "items": [] if reset else [{"seq": seq, "data": data} for seq, data in self.events if seq > after],
        }

    async def cancel_qr(self) -> None:
        phase = await self.call({"@type": "getAuthorizationState"}, timeout=5)
        if phase["@type"] == "authorizationStateWaitPhoneNumber":
            return
        if (phase["@type"] != "authorizationStateWaitOtherDeviceConfirmation"
                or self.auth["@type"] == "authorizationStateReady"):
            raise TelegramError(409, "登录状态已变化，请按当前步骤继续")
        await self.call({"@type": "logOut"}, timeout=5)
        try:
            await asyncio.wait_for(self.process.wait(), 10)
        except TimeoutError:
            raise TelegramError(504, "正在结束扫码请求，请稍后重试") from None
        await self.reader
        if self.process.returncode != 0 or self.auth["@type"] != "authorizationStateClosed":
            raise TelegramError(503, "扫码会话退出异常，请重新连接")

    async def stop(self) -> None:
        if self.process.returncode is None:
            with contextlib.suppress(TelegramError):
                await self.write({"@type": "close"})
            self.process.stdin.close()
            try:
                await asyncio.wait_for(self.process.wait(), 12)
            except TimeoutError:
                self.process.kill()
                await self.process.wait()
        await asyncio.gather(self.reader, return_exceptions=True)


def internal_access(request: Request) -> None:
    secret = read_internal_token()
    given = request.headers.get("authorization", "")
    if not secret or not hmac.compare_digest(given, f"Bearer {secret}"):
        raise HTTPException(401, "内部服务鉴权失败")


@asynccontextmanager
async def lifespan(app: FastAPI):
    os.umask(0o077)
    if os.environ.get("PANEL_WORKER_EGRESS_READY") != "1":
        raise RuntimeError("Start the Telegram runtime using the isolated deployment")
    await wait_internal_token()
    app.state.clients = {}
    app.state.lock = asyncio.Lock()
    try:
        yield
    finally:
        await asyncio.gather(*(client.stop() for client in app.state.clients.values()), return_exceptions=True)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None, dependencies=[Depends(internal_access)])


def get_client(request: Request, account_id: uuid.UUID) -> TelegramProcess:
    worker = request.app.state.clients.get(str(account_id))
    if not worker:
        raise HTTPException(404, "Telegram 会话已停止")
    return worker


def environment_credentials() -> dict:
    api_id = os.environ.get("TG_API_ID", "")
    api_hash = os.environ.get("TG_API_HASH", "")
    if not api_id.isdecimal() or not api_hash:
        raise HTTPException(503, "请在部署配置中设置 TG_API_ID 和 TG_API_HASH")
    return {"api_id": int(api_id), "api_hash": api_hash}


def account_directory(account: str) -> Path:
    return Path(os.environ.get("TD_DATA_DIR", "data/tdlib")).resolve() / account


def login_file(directory: Path) -> tuple[Path, str]:
    test_dc = os.environ.get("TG_TEST_DC") == "1"
    name = "td_test.binlog" if test_dc else "td.binlog"
    return directory / "tdlib" / name, "1" if test_dc else "0"


def read_login_file(path: Path) -> bytes:
    try:
        if path.resolve() != path or not stat.S_ISREG(path.stat().st_mode):
            raise FileNotFoundError
        with path.open("rb") as source:
            data = source.read(SESSION_LIMIT + 1)
    except FileNotFoundError:
        raise HTTPException(404, "没有找到可备份的 Telegram 登录库") from None
    except OSError:
        raise HTTPException(503, "Telegram 登录库暂时无法读取") from None
    if not data:
        raise HTTPException(404, "没有找到可备份的 Telegram 登录库")
    if len(data) > SESSION_LIMIT:
        raise HTTPException(413, "账号登录备份超出 32 MiB 上限")
    return data


def install_login_file(directory: Path, path: Path, data: bytes) -> None:
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        raise HTTPException(409, "目标账号已有数据") from None
    except OSError:
        raise HTTPException(503, "Telegram 登录库暂时无法写入") from None
    try:
        path.parent.mkdir(mode=0o700)
        with path.open("xb") as destination:
            destination.write(data)
            destination.flush()
            os.fsync(destination.fileno())
    except OSError:
        shutil.rmtree(directory, ignore_errors=True)
        raise HTTPException(503, "Telegram 登录库暂时无法写入") from None


@app.get("/internal/health")
async def health():
    return {"ready": True}


@app.put("/internal/accounts/{account_id}")
async def start(request: Request, account_id: uuid.UUID, body: StartClient):
    account = str(account_id)
    async with request.app.state.lock:
        workers = request.app.state.clients
        if worker := workers.get(account):
            if not worker.reader.done() and not worker.failure:
                if body.reset_qr:
                    try:
                        await worker.cancel_qr()
                    except TelegramError as error:
                        status = error.code if error.code in {409, 429, 503, 504} else 422
                        raise HTTPException(status, {"code": error.code, "message": error.message}) from None
                if not worker.reader.done():
                    return worker.snapshot()
            await stop_worker(workers, account)
        if len(workers) >= int(os.environ.get("PANEL_MAX_ONLINE", "32")):
            raise HTTPException(429, "Telegram 在线容量已满")
        directory = account_directory(account)
        worker = await TelegramProcess.start(directory, {
            **environment_credentials(), "database_key": body.database_key,
            "proxy": {
                "host": os.environ.get("PANEL_BROKER_HOST", "172.31.149.2"),
                "port": int(os.environ.get("PANEL_BROKER_PORT", "1080")),
                "username": account, "password": body.socks_token,
            },
            "device": body.device.model_dump(),
            "test_dc": os.environ.get("TG_TEST_DC") == "1",
        })
        workers[account] = worker
        return worker.snapshot()


@app.get("/internal/accounts")
async def states(request: Request):
    return {account: worker.snapshot() for account, worker in request.app.state.clients.items()}


@app.delete("/internal/accounts/{account_id}")
async def stop(request: Request, account_id: uuid.UUID):
    async with request.app.state.lock:
        await stop_worker(request.app.state.clients, str(account_id))
    return {"stopped": True}


async def stop_worker(workers: dict[str, TelegramProcess], account: str) -> None:
    if worker := workers.get(account):
        await worker.stop()
        del workers[account]


@app.delete("/internal/accounts/{account_id}/storage")
async def remove_storage(request: Request, account_id: uuid.UUID):
    async with request.app.state.lock:
        await stop_worker(request.app.state.clients, str(account_id))
        target = account_directory(str(account_id))
        if target.exists():
            await asyncio.to_thread(shutil.rmtree, target)
    return {"removed": True}


@app.get("/internal/accounts/{account_id}/login-backup")
async def read_login_backup(request: Request, account_id: uuid.UUID):
    account = str(account_id)
    async with request.app.state.lock:
        if account in request.app.state.clients:
            raise HTTPException(409, "请等待 Telegram 会话关闭后重试")
        path, test_dc = login_file(account_directory(account))
        data = await asyncio.to_thread(read_login_file, path)
    return Response(data, media_type="application/octet-stream", headers={"X-Telegram-Test-DC": test_dc})


@app.put("/internal/accounts/{account_id}/login-backup")
async def write_login_backup(request: Request, account_id: uuid.UUID):
    account = str(account_id)
    directory = account_directory(account)
    path, test_dc = login_file(directory)
    if request.headers.get("x-telegram-test-dc") != test_dc:
        raise HTTPException(409, "备份与当前 Telegram 环境不匹配，请核对 TG_TEST_DC 设置")
    data = await read_limited(request.stream(), SESSION_LIMIT)
    if not data:
        raise HTTPException(422, "备份内没有 Telegram 登录库")
    async with request.app.state.lock:
        if account in request.app.state.clients:
            raise HTTPException(409, "目标账号仍在运行")
        await asyncio.to_thread(install_login_file, directory, path, data)
    return {"restored": True}


@app.post("/internal/accounts/{account_id}/call")
async def call(request: Request, account_id: uuid.UUID, body: dict):
    worker = get_client(request, account_id)
    try:
        result = await worker.call(body)
    except TelegramError as error:
        status = error.code if error.code in {429, 503, 504} else 422
        raise HTTPException(status, {"code": error.code, "message": error.message}) from None
    return result


@app.get("/internal/accounts/{account_id}/events")
async def events(request: Request, account_id: uuid.UUID, after: int = 0, wait: float = 12):
    return await get_client(request, account_id).updates(after, min(18, max(0, wait)))


@app.put("/internal/accounts/{account_id}/uploads/{upload_id}")
async def upload(request: Request, account_id: uuid.UUID, upload_id: uuid.UUID, offset: int | None = None, total: int | None = None):
    worker = get_client(request, account_id)
    return await worker.uploads.write(str(upload_id), request.headers.get("x-filename", "upload"), request.stream(), offset, total)


@app.get("/internal/accounts/{account_id}/uploads/{upload_id}")
async def status_upload(request: Request, account_id: uuid.UUID, upload_id: uuid.UUID):
    return await get_client(request, account_id).uploads.resume(str(upload_id))


@app.post("/internal/accounts/{account_id}/stale-uploads")
async def stale_uploads(request: Request, account_id: uuid.UUID, clear: bool = False):
    return await get_client(request, account_id).uploads.stale_files(clear)


class PrepareMedia(MediaEdit):
    path: str


@app.post("/internal/accounts/{account_id}/media")
async def edit_media(request: Request, account_id: uuid.UUID, body: PrepareMedia):
    worker = get_client(request, account_id)
    await worker.uploads.begin_edit(body.path)
    return await prepare_media(worker.directory, body.path, body)


@app.get("/internal/accounts/{account_id}/files/{file_id}")
async def get_file(request: Request, account_id: uuid.UUID, file_id: int, inline: bool = False):
    worker = get_client(request, account_id)
    try:
        file = await worker.call({
            "@type": "downloadFile", "file_id": file_id, "priority": 16, "offset": 0, "limit": 0,
            "synchronous": True,
        }, timeout=120)
    except TelegramError as error:
        raise HTTPException(504 if error.code == 504 else 422, error.message) from None
    local = file["local"]
    path = Path(local["path"]).resolve()
    if not local["is_downloading_completed"] or not path.is_file() or not path.is_relative_to(worker.directory):
        raise HTTPException(404, "文件还未就绪")
    if path.is_relative_to(worker.directory / "tdlib"):
        raise HTTPException(404, "文件还未就绪")
    return file_response(path, inline)
