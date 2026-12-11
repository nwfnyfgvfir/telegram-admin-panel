import asyncio
import hmac
import sqlite3
import time
import uuid
from collections import deque
from datetime import date
from zipfile import ZipFile

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import Field, ValidationError

from panel.http import AccountId
from panel.session_backup import (
    ENCODED_LIMIT, AccountSnapshot, BackupCredentials, RestoreCredentials,
    decrypt_snapshot, encrypt_snapshot, read_limited,
)
from panel.store import LimitReached


router = APIRouter()
FORM_LIMIT = 8192
RESTORE_WINDOW = 120


class BatchBackupCredentials(BackupCredentials):
    account_ids: list[uuid.UUID] = Field(min_length=1, max_length=1000)


class ZipOutput:
    def __init__(self) -> None:
        self.parts: list[bytes] = []

    def write(self, data: bytes) -> int:
        if data:
            self.parts.append(data)
        return len(data)

    def flush(self) -> None:
        pass

    def drain(self) -> list[bytes]:
        parts, self.parts = self.parts, []
        return parts


def verify_password(request: Request, password: str) -> None:
    panel = request.app.state.panel
    source = request.client.host if request.client else "local"
    now = time.monotonic()
    history = panel.login_attempts.setdefault(source, deque(maxlen=8))
    if len(history) == history.maxlen and history[0] > now - 300:
        raise HTTPException(429, "密码尝试过多，请稍后再试")
    if not hmac.compare_digest(password.encode(), panel.settings.password.encode()):
        history.append(now)
        raise HTTPException(403, "面板管理员密码不正确")
    panel.login_attempts.pop(source, None)


async def credentials(request: Request, model, limit: int):
    data = await read_limited(request.stream(), limit)
    try:
        options = model.model_validate_json(data)
        verify_password(request, options.admin_password)
        return options
    except (ValueError, UnicodeError):
        raise HTTPException(422, "请填写面板管理员密码和至少 12 个字符的备份密码") from None


def require_backups(panel) -> None:
    if panel.settings.mode != "live":
        raise HTTPException(409, "演示模式没有可备份或还原的 Telegram 登录库")
    if panel.session_backup_lock.locked():
        raise HTTPException(409, "已有账号登录备份或还原正在进行")


async def account_backup(panel, account: str, passphrase: str) -> bytes:
    async with panel.pool.lock(account):
        record = panel.account(account)
        if not record["telegram_id"]:
            raise HTTPException(409, "账号需要先完成 Telegram 登录")
        if account in panel.pages:
            raise HTTPException(409, "请先关闭此账号的隔离浏览器")
        resume = bool(record["pinned"] or account in panel.pool.active or account in panel.pool.waiting)
        try:
            await panel.pool.stop_locked(account)
            binlog, test_dc = await panel.remote.read_login_backup(account)
            snapshot = AccountSnapshot.model_validate({
                **{key: record[key] for key in ("name", "grouping", "telegram_id", "telegram_name", "username")},
                "device": panel.store.account_device(account),
                "database_key": panel.store.telegram_database_key(account),
                "test_dc": test_dc,
            })
        except ValidationError:
            raise HTTPException(422, "此账号的登录资料不完整") from None
        finally:
            if resume and (record["gateway_id"] or record["proxy_node_id"]):
                await panel.pool.enqueue(record)
    return await asyncio.to_thread(encrypt_snapshot, snapshot, binlog, passphrase)


@router.post("/accounts/{account_id}/login-backup")
async def download_backup(request: Request, account: AccountId):
    panel = request.app.state.panel
    require_backups(panel)
    async with panel.session_backup_lock:
        options = await credentials(request, BackupCredentials, FORM_LIMIT)
        content = await account_backup(panel, account, options.passphrase)
    filename = f"telegram-login-{date.today().isoformat()}-{account[:8]}.tgbackup"
    return Response(content, media_type="application/octet-stream", headers={
        "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "private, no-store",
    })


@router.post("/accounts/login-backups")
async def download_backups(request: Request):
    panel = request.app.state.panel
    require_backups(panel)
    options = await credentials(request, BatchBackupCredentials, FORM_LIMIT + 48_000)
    selected = list(dict.fromkeys(map(str, options.account_ids)))
    records = {account["id"]: account for account in panel.store.accounts()}
    if not any(records.get(account, {}).get("telegram_id") for account in selected):
        raise HTTPException(409, "所选账号中没有可备份的 Telegram 登录凭据")

    async def archive_content():
        output = ZipOutput()
        saved, skipped = [], []
        async with panel.session_backup_lock:
            with ZipFile(output, "w") as archive:
                for index, account in enumerate(selected, 1):
                    label = " ".join(records.get(account, {}).get("name", f"所选账号 {index}").split())
                    filename = f"{index:04d}-{account[:8]}.tgbackup"
                    try:
                        backup = await account_backup(panel, account, options.passphrase)
                    except HTTPException as error:
                        reason = error.detail if isinstance(error.detail, str) else "暂时无法读取 Telegram 登录库"
                        skipped.append(f"{label} · {reason}")
                        continue
                    archive.writestr(filename, backup)
                    saved.append(f"{filename} · {label}")
                    del backup
                    for chunk in output.drain():
                        yield chunk
                report = [f"备份成功 {len(saved)} 个，跳过 {len(skipped)} 个。",
                          "单个 .tgbackup 文件可以在面板的「还原登录凭据」中上传。", ""]
                if saved:
                    report += ["已备份", *saved, ""]
                if skipped:
                    report += ["跳过的账号", *skipped, ""]
                archive.writestr("备份结果.txt", "\n".join(report))
        for chunk in output.drain():
            yield chunk

    filename = f"telegram-logins-{date.today().isoformat()}.zip"
    return StreamingResponse(archive_content(), media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "private, no-store",
        "X-Accel-Buffering": "no",
    })


@router.post("/accounts/restore-login", status_code=201)
async def restore_backup(request: Request):
    panel = request.app.state.panel
    require_backups(panel)
    async with panel.session_backup_lock:
        options = await credentials(request, RestoreCredentials, ENCODED_LIMIT + FORM_LIMIT)
        snapshot, binlog = await asyncio.to_thread(decrypt_snapshot, options.backup, options.passphrase)
        accounts = panel.store.accounts()
        if any(account["telegram_id"] == snapshot.telegram_id for account in accounts):
            raise HTTPException(409, "这个 Telegram 账号已在面板中。现有会话已保留")
        if len(accounts) >= panel.settings.max_accounts:
            raise HTTPException(409, "账号数量已达到 1,000 个")
        account_id = str(uuid.uuid4())
        async with panel.pool.lock(account_id):
            panel.store.reserve_restored_storage(account_id, time.time() + RESTORE_WINDOW)
            try:
                await panel.remote.install_login_backup(account_id, binlog, snapshot.test_dc)
            except HTTPException as error:
                if error.status_code in {409, 413, 422}:
                    panel.store.finish_account_cleanup(account_id, "telegram")
                raise
            try:
                account = panel.store.restore_account(account_id, snapshot.model_dump(), panel.settings.max_accounts)
            except LimitReached:
                raise HTTPException(409, "账号数量已达到 1,000 个") from None
            except sqlite3.IntegrityError:
                raise HTTPException(409, "这个 Telegram 账号已在面板中。现有会话已保留") from None
    return panel.account_view(account)
