import base64
import binascii
import hashlib
import os
from dataclasses import dataclass
from pathlib import Path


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
        encoded = os.environ.get("PANEL_MASTER_KEY", "")
        password = os.environ.get("PANEL_ADMIN_PASSWORD", "")
        internal_token = os.environ.get("PANEL_INTERNAL_TOKEN", "")
        origin = os.environ.get("PANEL_PUBLIC_ORIGIN", "").rstrip("/")
        if mode == "live" and (not encoded or len(password) < 12 or len(internal_token) < 32):
            raise RuntimeError("Set PANEL_MASTER_KEY, a 12+ character administrator password, and a 32+ character internal token")
        if encoded:
            try:
                master_key = base64.b64decode(encoded, altchars=b"-_", validate=True)
            except (ValueError, binascii.Error):
                raise RuntimeError("PANEL_MASTER_KEY must encode 32 bytes in URL-safe Base64") from None
            if len(master_key) != 32:
                raise RuntimeError("PANEL_MASTER_KEY must encode 32 bytes in URL-safe Base64")
        else:
            master_key = hashlib.sha256(b"telegram-admin-panel synthetic demo data").digest()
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
