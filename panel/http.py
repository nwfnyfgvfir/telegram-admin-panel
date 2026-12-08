import hmac
import ipaddress
import json
import time
import uuid
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator


COOKIE = "panel_session"
SESSION_TTL = 8 * 60 * 60


def session(request: Request) -> None:
    app = request.app.state.panel
    if not app.store.session_valid(request.cookies.get(COOKIE, "")):
        raise HTTPException(401, "请先登录管理面板")
    if request.method not in {"GET", "HEAD"}:
        if request.headers.get("x-panel-request") != "1" or not valid_origin(request, app.settings.public_origin):
            raise HTTPException(403, "请求来源无效")


def valid_origin(connection, expected: str = "") -> bool:
    origin = connection.headers.get("origin")
    if not origin:
        return connection.scope["type"] == "http"
    actual_scheme = "https" if connection.url.scheme in {"wss", "https"} else "http"
    return hmac.compare_digest(origin.encode(), (expected or f"{actual_scheme}://{connection.url.netloc}").encode())


def account_id(account_id: uuid.UUID) -> str:
    return str(account_id)


AccountId = Annotated[str, Depends(account_id)]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)


class Login(Input):
    username: str = Field(max_length=80)
    password: str = Field(max_length=200)


class Gateway(Input):
    name: str = Field(min_length=1, max_length=90)
    host: str = Field(min_length=1, max_length=253)
    port: int = Field(ge=1, le=65535, default=2260)
    admin_url: str = Field(min_length=1, max_length=2048)
    platform: str = Field(min_length=1, max_length=100, default="Default")
    proxy_token: str = Field(min_length=1, max_length=255)
    admin_token: str = Field(min_length=1, max_length=512)

    @field_validator("name", "platform")
    @classmethod
    def clean(cls, text: str) -> str:
        if not text.strip():
            raise ValueError("名称不能为空")
        return text.strip()

    @field_validator("host")
    @classmethod
    def host_only(cls, text: str) -> str:
        text = text.strip().strip("[]")
        try:
            return str(ipaddress.ip_address(text))
        except ValueError:
            if not text or any(not (character.isalnum() or character in ".-") for character in text):
                raise ValueError("请填写代理主机名或 IP") from None
            return text.encode("idna").decode("ascii")

    @field_validator("platform")
    @classmethod
    def valid_platform(cls, text: str) -> str:
        if any(character.isspace() or character in ".:|/\\@?#%~" for character in text) or len(text.encode()) > 200:
            raise ValueError("Resin Platform 格式无效")
        return text

    @field_validator("admin_url")
    @classmethod
    def management_origin(cls, text: str) -> str:
        parsed = urlsplit(text.strip())
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username
                or parsed.password or parsed.query or parsed.fragment):
            raise ValueError("请填写 Resin 管理接口地址")
        _ = parsed.port
        return text.strip().rstrip("/")

    @field_validator("proxy_token", "admin_token")
    @classmethod
    def credential(cls, text: str) -> str:
        if any(not character.isprintable() for character in text) or len(text.encode()) > 255:
            raise ValueError("代理凭据长度或格式无效")
        return text


class NewAccount(Input):
    name: str = Field(min_length=1, max_length=90)
    grouping: str = Field(max_length=90, default="")
    gateway_id: uuid.UUID | None = None

    @field_validator("name")
    @classmethod
    def clean_name(cls, text: str) -> str:
        if not text.strip():
            raise ValueError("账号名称不能为空")
        return text.strip()


class AccountPatch(Input):
    name: str | None = Field(min_length=1, max_length=90, default=None)
    grouping: str | None = Field(max_length=90, default=None)
    gateway_id: uuid.UUID | None = None
    pinned: bool | None = None


def safe_json(data):
    if isinstance(data, list):
        return [safe_json(item) for item in data]
    if isinstance(data, dict):
        return {key: safe_json(value) for key, value in data.items()
                if key != "@extra" and not (key == "path" and data.get("@type") == "localFile")}
    return data


def stream_response(response) -> StreamingResponse:
    async def content():
        try:
            async for chunk in response.aiter_bytes():
                yield chunk
        finally:
            await response.aclose()
    headers = {header: response.headers[header] for header in
               ("content-disposition", "content-length", "content-type", "content-range", "accept-ranges")
               if header in response.headers}
    headers.update({"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})
    return StreamingResponse(content(), status_code=response.status_code, headers=headers)


def sse(event: str, obj: dict, sequence: int | None = None) -> str:
    identity = f"id: {sequence}\n" if sequence is not None else ""
    return identity + f"event: {event}\ndata: {json.dumps(safe_json(obj), ensure_ascii=True)}\n\n"


def unexpired(record, lifetime: float) -> bool:
    return bool(record and time.monotonic() - record["created"] < lifetime)
