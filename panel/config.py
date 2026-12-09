import asyncio
import base64
import binascii
import hashlib
import os
import secrets
import time
import uuid
from dataclasses import dataclass
from pathlib import Path


def _decode_master_key(encoded: str) -> bytes:
    try:
        master_key = base64.b64decode(encoded, altchars=b"-_", validate=True)
    except (ValueError, binascii.Error):
        raise RuntimeError("PANEL_MASTER_KEY must encode 32 bytes in URL-safe Base64") from None
    if len(master_key) != 32:
        raise RuntimeError("PANEL_MASTER_KEY must encode 32 bytes in URL-safe Base64")
    return master_key


def _write_secret_file(path: Path, generated: str) -> str:
    if path.is_file():
        return path.read_text(encoding="utf-8").strip()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    payload = (generated + "\n").encode("utf-8")
    temp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    try:
        fd = os.open(temp, flags, 0o600)
        try:
            os.write(fd, payload)
            os.fsync(fd)
        finally:
            os.close(fd)
        if os.name == "posix":
            temp.chmod(0o600)
        try:
            os.link(temp, path)
            return generated
        except FileExistsError:
            return path.read_text(encoding="utf-8").strip()
        except OSError:
            # Fallback for filesystems that disallow hard links.
            try:
                direct = os.open(path, flags, 0o600)
            except FileExistsError:
                return path.read_text(encoding="utf-8").strip()
            try:
                os.write(direct, payload)
                os.fsync(direct)
            finally:
                os.close(direct)
            if os.name == "posix":
                path.chmod(0o600)
            return generated
    finally:
        temp.unlink(missing_ok=True)


def load_or_create_master_key(path: Path) -> bytes:
    generated = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii")
    return _decode_master_key(_write_secret_file(path, generated))


def load_or_create_internal_token(path: Path) -> str:
    token = _write_secret_file(path, secrets.token_urlsafe(32))
    if len(token) < 32:
        raise RuntimeError("PANEL_INTERNAL_TOKEN file must contain at least 32 characters")
    return token


def read_internal_token() -> str:
    if direct := os.environ.get("PANEL_INTERNAL_TOKEN", "").strip():
        return direct
    if file_path := os.environ.get("PANEL_INTERNAL_TOKEN_FILE", "").strip():
        try:
            token = Path(file_path).read_text(encoding="utf-8").strip()
        except OSError:
            return ""
        return token if len(token) >= 32 else ""
    return ""


async def wait_internal_token(timeout: float = 30.0) -> str:
    deadline = time.monotonic() + timeout
    while True:
        if token := read_internal_token():
            return token
        if time.monotonic() >= deadline:
            raise RuntimeError("Set PANEL_INTERNAL_TOKEN or ensure PANEL_INTERNAL_TOKEN_FILE is ready")
        await asyncio.sleep(0.2)


@dataclass(frozen=True)
class Settings:
    mode: str
    data: Path
    master_key: bytes
    username: str
    password: str
    public_origin: str
    secure_cookies: bool
    max_accounts: int
    max_online: int
    max_browsers: int
    broker_bind: str
    broker_host: str
    broker_port: int
    telegram_runtime: str
    browser_runtime: str
    internal_token: str
    upload_limit: int

    @classmethod
    def from_env(cls) -> "Settings":
        mode = os.environ.get("PANEL_MODE", "live")
        if mode not in {"live", "demo"}:
            raise RuntimeError("PANEL_MODE must be live or demo")
        encoded = os.environ.get("PANEL_MASTER_KEY", "").strip()
        master_key_file = os.environ.get("PANEL_MASTER_KEY_FILE", "").strip()
        password = os.environ.get("PANEL_ADMIN_PASSWORD", "")
        internal_token = os.environ.get("PANEL_INTERNAL_TOKEN", "").strip()
        internal_token_file = os.environ.get("PANEL_INTERNAL_TOKEN_FILE", "").strip()
        origin = os.environ.get("PANEL_PUBLIC_ORIGIN", "").rstrip("/")
        if mode == "live":
            if len(password) < 12:
                raise RuntimeError("Set a 12+ character administrator password")
            if encoded:
                master_key = _decode_master_key(encoded)
            elif master_key_file:
                master_key = load_or_create_master_key(Path(master_key_file))
            else:
                raise RuntimeError("Set PANEL_MASTER_KEY or PANEL_MASTER_KEY_FILE")
            if internal_token:
                if len(internal_token) < 32:
                    raise RuntimeError("Set a 32+ character internal token")
            elif internal_token_file:
                internal_token = load_or_create_internal_token(Path(internal_token_file))
            else:
                raise RuntimeError("Set PANEL_INTERNAL_TOKEN or PANEL_INTERNAL_TOKEN_FILE")
        else:
            master_key = (
                _decode_master_key(encoded)
                if encoded
                else hashlib.sha256(b"telegram-admin-panel synthetic demo data").digest()
            )
        return cls(
            mode=mode,
            data=Path(os.environ.get("PANEL_DATA_DIR", "data/demo" if mode == "demo" else "data/live")),
            master_key=master_key,
            username=os.environ.get("PANEL_ADMIN_USERNAME", "admin"),
            password=password or "demo-workspace",
            public_origin=origin,
            secure_cookies=mode == "live",
            max_accounts=1_000,
            max_online=positive_integer("PANEL_MAX_ONLINE", 32),
            max_browsers=positive_integer("PANEL_MAX_BROWSERS", 4),
            broker_bind=os.environ.get("PANEL_BROKER_BIND", "127.0.0.1"),
            broker_host=os.environ.get("PANEL_BROKER_HOST", "127.0.0.1"),
            broker_port=positive_integer("PANEL_BROKER_PORT", 1080),
            telegram_runtime=os.environ.get("PANEL_TELEGRAM_RUNTIME", "http://172.31.149.3:8001"),
            browser_runtime=os.environ.get("PANEL_BROWSER_RUNTIME", "http://172.31.149.4:8002"),
            internal_token=internal_token,
            upload_limit=positive_integer("PANEL_UPLOAD_LIMIT_MIB", 4096) * 1024 * 1024,
        )


def positive_integer(name: str, default: int) -> int:
    value = int(os.environ.get(name, str(default)))
    if value < 1:
        raise RuntimeError(f"{name} must be positive")
    return value
