import base64
import hmac
import io
import secrets
import struct
import time
import uuid
from urllib.parse import quote

import qrcode
from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from panel.account_backups import verify_password
from panel.http import COOKIE, Input

router = APIRouter()


def totp(secret: str, step: int) -> str:
    mac = hmac.digest(base64.b32decode(secret), struct.pack(">Q", step), "sha1")
    offset = mac[-1] & 15
    value = int.from_bytes(mac[offset:offset + 4], "big") & 0x7fffffff
    return f"{value % 1000000:06d}"


class AdminSecurity:
    def __init__(self, store, settings):
        self.store = store
        self.pending = None
        fingerprint = hmac.digest(store.key, b"admin-v1\0" + settings.username.encode()
                                  + b"\0" + settings.password.encode(), "sha256")
        with store.connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS admin_policy (
                    id INTEGER PRIMARY KEY CHECK(id=1), fingerprint BLOB NOT NULL,
                    secret BLOB, last_step INTEGER NOT NULL DEFAULT -1
                );
                CREATE TABLE IF NOT EXISTS admin_devices (
                    id TEXT PRIMARY KEY, digest TEXT UNIQUE REFERENCES sessions(digest) ON DELETE CASCADE,
                    ip TEXT, agent TEXT, created INTEGER
                );
                CREATE TABLE IF NOT EXISTS admin_log (
                    id INTEGER PRIMARY KEY, ts INTEGER, ip TEXT, agent TEXT, event TEXT
                );
            """)
            row = db.execute("SELECT fingerprint FROM admin_policy").fetchone()
            if not row or not hmac.compare_digest(row[0], fingerprint):
                db.execute("DELETE FROM sessions")
                db.execute("INSERT INTO admin_policy(id,fingerprint) VALUES(1,?) "
                           "ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint", (fingerprint,))

    def enabled(self):
        with self.store.connection() as db:
            return db.execute("SELECT secret IS NOT NULL FROM admin_policy").fetchone()[0] == 1

    def check(self, code):
        with self.store.connection() as db:
            row = db.execute("SELECT secret,last_step FROM admin_policy").fetchone()
            if row["secret"] is None:
                return True
            key = self.store._unseal("admin-totp", row["secret"])
            step = matched_step(key, code)
            if step is None or step <= row["last_step"]:
                return False
            return db.execute("UPDATE admin_policy SET last_step=? WHERE last_step<? AND secret=?",
                              (step, step, row["secret"])).rowcount == 1

    def record(self, request, event, token=None):
        now = int(time.time())
        ip = request.client.host if request.client else "local"
        agent = request.headers.get("user-agent", "")[:240]
        with self.store.connection() as db:
            if token:
                db.execute("INSERT INTO admin_devices VALUES(?,?,?,?,?)",
                           (uuid.uuid4().hex, self.store._digest(token), ip, agent, now))
            db.execute("INSERT INTO admin_log(ts,ip,agent,event) VALUES(?,?,?,?)", (now, ip, agent, event))
            db.execute("DELETE FROM admin_log WHERE id <= (SELECT max(id)-200 FROM admin_log)")


def matched_step(key, code):
    if len(code) != 6 or not code.isascii() or not code.isdigit():
        return None
    now = int(time.time()) // 30
    return next((step for step in (now, now - 1, now + 1)
                 if hmac.compare_digest(totp(key, step), code)), None)


class Credentials(Input):
    password: str = Field(min_length=1, max_length=200)
    code: str = Field(default="", max_length=6)


@router.get("/security")
async def overview(request: Request):
    panel = request.app.state.panel
    current = panel.store._digest(request.cookies[COOKIE])
    with panel.store.connection() as db:
        devices = db.execute("SELECT d.id, ip, agent, created, expires_at, d.digest=? AS current "
                             "FROM admin_devices d JOIN sessions s ON d.digest=s.digest "
                             "WHERE expires_at>? ORDER BY created DESC", (current, int(time.time())))
        return {"enabled": panel.security.enabled(), "devices": [dict(r) for r in devices],
                "events": [dict(r) for r in db.execute("SELECT ts,ip,agent,event FROM admin_log ORDER BY id DESC LIMIT 30")]}


@router.delete("/security/devices/{device}")
async def revoke(request: Request, device: str):
    panel = request.app.state.panel
    with panel.store.connection() as db:
        if device == "all":
            db.execute("DELETE FROM sessions")
        else:
            db.execute("DELETE FROM sessions WHERE digest=(SELECT digest FROM admin_devices WHERE id=?)", (device,))
    panel.security.record(request, "revoke")
    return {"ok": True}


@router.post("/security/enroll")
async def enroll(request: Request, body: Credentials):
    panel = request.app.state.panel
    verify_password(request, body.password)
    if panel.security.enabled():
        raise HTTPException(409, "两步验证已开启")
    key = base64.b32encode(secrets.token_bytes(20)).decode()
    name = quote(panel.settings.username, safe="")
    uri = f"otpauth://totp/TelegramPanel:{name}?secret={key}&issuer=TelegramPanel"
    image = io.BytesIO()
    qrcode.make(uri).save(image, format="PNG")
    panel.security.pending = (panel.store._digest(request.cookies[COOKIE]), time.monotonic() + 300, key)
    return {"qr": "data:image/png;base64," + base64.b64encode(image.getvalue()).decode(), "key": key}


@router.post("/security/confirm")
async def confirm(request: Request, body: Credentials):
    panel = request.app.state.panel
    verify_password(request, body.password)
    current = panel.store._digest(request.cookies[COOKIE])
    pending = panel.security.pending
    if not pending or pending[0] != current or pending[1] < time.monotonic():
        raise HTTPException(409, "绑定已过期，请重新生成二维码")
    step = matched_step(pending[2], body.code)
    if step is None:
        raise HTTPException(422, "动态验证码错误")
    with panel.store.connection() as db:
        if not db.execute("UPDATE admin_policy SET secret=?, last_step=? WHERE secret IS NULL",
                          (panel.store._seal("admin-totp", pending[2]), step)).rowcount:
            raise HTTPException(409, "两步验证已开启")
        db.execute("DELETE FROM sessions WHERE digest<>?", (current,))
    panel.security.pending = None
    panel.security.record(request, "enroll")
    return {"ok": True}
