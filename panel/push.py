import asyncio
import base64
import binascii
import hashlib
import hmac
import json
import logging
import time
from typing import Annotated
from urllib.parse import urlsplit, urlunsplit

import http_ece
import httpx
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import APIRouter, HTTPException, Path, Request
from pydantic import Field, field_validator
from py_vapid import Vapid, VapidException

from panel.http import COOKIE, Input
from panel.notifications import NotificationCursor


logger = logging.getLogger(__name__)
router = APIRouter()
PUSH_HOSTS = {"fcm.googleapis.com", "android.googleapis.com", "updates.push.services.mozilla.com", "push.services.mozilla.com"}
PUSH_SUFFIXES = (".notify.windows.com", ".push.apple.com")
PUSH_DIGEST = r"^[0-9a-f]{64}$"
PUSH_TTL = 120


def encode_key(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def decode_key(value: str) -> bytes:
    return base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)


def push_endpoint(value: str) -> str:
    parsed = urlsplit(value)
    host = parsed.hostname or ""
    if (parsed.scheme != "https" or parsed.username is not None or parsed.password is not None or parsed.port not in {None, 443}
            or parsed.fragment or not parsed.path or not (host in PUSH_HOSTS or host.endswith(PUSH_SUFFIXES))):
        raise ValueError("不支持此浏览器推送地址")
    return urlunsplit(("https", host, parsed.path, parsed.query, ""))


class PushKeys(Input):
    p256dh: str = Field(pattern=r"^[A-Za-z0-9_-]{87}=?$")
    auth: str = Field(pattern=r"^[A-Za-z0-9_-]{22}={0,2}$")

    @field_validator("p256dh")
    @classmethod
    def valid_public_point(cls, value: str) -> str:
        try:
            point = decode_key(value.rstrip("="))
            if len(point) != 65 or point[0] != 4:
                raise ValueError
            ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), point)
        except (ValueError, binascii.Error):
            raise ValueError("推送订阅公钥无效") from None
        return encode_key(point)


class PushRegistration(Input):
    endpoint: str = Field(min_length=12, max_length=2048)
    keys: PushKeys
    previous: str | None = Field(default=None, pattern=PUSH_DIGEST)

    @field_validator("endpoint")
    @classmethod
    def supported_endpoint(cls, value: str) -> str:
        return push_endpoint(value)


class PushDelivery:
    def __init__(self, secret: bytes, public_origin: str, client: httpx.AsyncClient) -> None:
        self.client = client
        self.subject = public_origin or "mailto:push@localhost.invalid"
        curve = ec.SECP256R1()
        seed = hmac.digest(secret, b"Telegram Admin Panel Web Push VAPID v1", "sha256")
        number = int.from_bytes(seed, "big") % (curve.group_order - 1) + 1
        private = ec.derive_private_key(number, curve)
        self.vapid = Vapid(private_key=private)
        self.public_key = encode_key(private.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint))

    async def deliver(self, subscription: dict, notice: dict, ttl: int) -> int | None:
        try:
            endpoint = push_endpoint(subscription["endpoint"])
            keys = subscription["keys"]
            payload = {field: notice[field] for field in ("account", "chat", "silent")}
            payload["type"] = "telegram-message"
            encrypted = http_ece.encrypt(
                json.dumps(payload, separators=(",", ":")).encode(),
                private_key=ec.generate_private_key(ec.SECP256R1()), dh=decode_key(keys["p256dh"]),
                auth_secret=decode_key(keys["auth"]), version="aes128gcm",
            )
            origin = "https://" + urlsplit(endpoint).netloc
            headers = self.vapid.sign({"aud": origin, "sub": self.subject, "exp": int(time.time()) + 3600})
            topic = encode_key(hashlib.sha256(f"{notice['account']}:{notice['chat']}".encode()).digest()[:24])
            response = await self.client.post(endpoint, content=encrypted, headers={
                **headers, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
                "TTL": str(ttl), "Topic": topic, "Urgency": "low" if notice["silent"] else "normal",
            }, follow_redirects=False)
        except (httpx.HTTPError, ValueError, http_ece.ECEException, VapidException):
            logger.info("Web Push delivery did not complete")
            return None
        if response.status_code not in {200, 201, 202, 204, 404, 410}:
            logger.info("Web Push provider returned HTTP %s", response.status_code)
        return response.status_code


class PushRelay:
    def __init__(self, panel) -> None:
        self.panel = panel
        self.enabled = panel.settings.mode == "live" and panel.settings.public_origin.startswith("https://")
        self.cursor = NotificationCursor(panel)
        self.http = httpx.AsyncClient(timeout=8, follow_redirects=False, trust_env=False)
        self.delivery = PushDelivery(panel.settings.master_key, panel.settings.public_origin, self.http)
        self.task: asyncio.Task | None = None
        self.slots = asyncio.Semaphore(8)

    def start(self) -> None:
        if self.enabled:
            self.task = asyncio.create_task(self.run())

    async def close(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        await self.http.aclose()

    async def send(self, device: dict, notice: dict) -> None:
        store = self.panel.store
        async with self.slots:
            ttl = min(PUSH_TTL, device["expires_at"] - int(time.time()))
            if ttl <= 0 or not store.push_is_current(device["id"], device["generation"]):
                return
            status = await self.delivery.deliver(device["subscription"], notice, ttl)
            if status in {404, 410}:
                store.expire_push(device["id"], device["generation"])

    async def poll(self) -> None:
        devices = self.panel.store.push_subscriptions()
        if not devices:
            self.cursor.cursors.clear()
            return
        notices = await self.cursor.poll()
        latest = {(notice["account"], notice["chat"]): notice for notice in notices}
        # A busy account can replace pending notifications for the same conversation.
        await asyncio.gather(*(self.send(device, notice) for notice in latest.values() for device in devices))

    async def run(self) -> None:
        while True:
            try:
                await self.poll()
            except Exception:
                logger.exception("Unable to process the Web Push notification batch")
            await asyncio.sleep(2)


@router.get("/notifications/push")
async def push_configuration(request: Request):
    push = request.app.state.panel.push
    return {"available": push.enabled, "public_key": push.delivery.public_key}


@router.put("/notifications/push")
async def subscribe_push(request: Request, body: PushRegistration):
    panel = request.app.state.panel
    if not panel.push.enabled:
        raise HTTPException(409, "闭页推送需要正式部署的 HTTPS 地址")
    identity = hashlib.sha256(body.endpoint.encode()).hexdigest()
    subscription = body.model_dump(exclude={"previous"})
    if not panel.store.save_push_subscription(identity, request.cookies.get(COOKIE, ""), subscription, body.previous):
        raise HTTPException(409, "推送订阅或管理会话已失效")
    if not panel.push.cursor.cursors:
        await panel.push.cursor.poll()
    return {"id": identity}


@router.delete("/notifications/push/{identity}")
async def unsubscribe_push(request: Request, identity: Annotated[str, Path(pattern=PUSH_DIGEST)]):
    request.app.state.panel.store.drop_push(identity, request.cookies.get(COOKIE, ""))
    return {"removed": True}
