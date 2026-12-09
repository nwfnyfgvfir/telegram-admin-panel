import asyncio
import uuid
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from panel.http import AccountId, Input, safe_json
from panel.telegram_api import EditMessage, format_message, markdown_text, td


router = APIRouter()


@router.post("/accounts/{account_id}/formatted-text")
async def preview_text(request: Request, account: AccountId, body: EditMessage):
    return await format_message(request.app.state.panel.pool, account, body.text, body.format)


@router.get("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/markdown")
async def editable_markdown(request: Request, account: AccountId, chat_id: int, message_id: int):
    pool = request.app.state.panel.pool
    message = await pool.call(account, td("getMessage", chat_id=chat_id, message_id=message_id))
    content = message.get("content", {})
    text = content.get("text") or content.get("caption")
    if not text:
        raise HTTPException(422, "这条消息没有可编辑的文本")
    result = await markdown_text(pool, account, text)
    return {"text": result["text"]}


@router.get("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/info")
async def message_info(request: Request, account: AccountId, chat_id: int, message_id: int):
    pool = request.app.state.panel.pool
    params = {"chat_id": chat_id, "message_id": message_id}
    properties = await pool.call(account, td("getMessageProperties", **params))
    enabled = {
        key: td(method, **params)
        for key, flag, method in (
            ("viewers", "can_get_viewers", "getMessageViewers"),
            ("link", "can_get_link", "getMessageLink"),
            ("read", "can_get_read_date", "getMessageReadDate"),
        )
        if properties.get(flag)
    }
    results = await asyncio.gather(*(pool.call(account, command) for command in enabled.values()), return_exceptions=True)
    response = {"available": list(enabled)}
    for key, value in zip(enabled, results, strict=True):
        if isinstance(value, dict):
            response[key] = safe_json(value)
        elif not isinstance(value, HTTPException):
            raise value
    viewers = response.get("viewers", {}).get("viewers", [])
    names = await asyncio.gather(
        *(pool.call(account, td("getUser", user_id=viewer["user_id"])) for viewer in viewers[:100]),
        return_exceptions=True,
    )
    for viewer, user in zip(viewers, names):
        if isinstance(user, dict):
            viewer["name"] = " ".join(part for part in (user.get("first_name"), user.get("last_name")) if part)
        elif not isinstance(user, HTTPException):
            raise user
    return response


class BulkMessages(Input):
    message_ids: list[int] = Field(min_length=1, max_length=100)
    action: Literal["delete", "forward"]
    target_chat_id: int | None = None
    revoke: bool = False
    operation_id: uuid.UUID | None = None


@router.post("/accounts/{account_id}/chats/{chat_id}/message-selection")
async def selected_messages(request: Request, account: AccountId, chat_id: int, body: BulkMessages):
    panel = request.app.state.panel
    message_ids = sorted(set(body.message_ids))
    if any(not 0 < value < 2**53 for value in message_ids):
        raise HTTPException(422, "选择中含有无效的消息")
    if body.action == "delete":
        await panel.pool.call(account, td("deleteMessages", chat_id=chat_id, message_ids=message_ids, revoke=body.revoke))
        return {"deleted": message_ids}
    if not body.target_chat_id or not body.operation_id:
        raise HTTPException(422, "请选择目标对话")
    await panel.pool.require(account)
    operation = str(body.operation_id)
    if panel.store.begin_operation(account, operation, "forward"):
        raise HTTPException(409, "转发已提交，请先核对目标对话")
    try:
        result = await panel.pool.call(account, td(
            "forwardMessages", chat_id=body.target_chat_id, from_chat_id=chat_id, message_ids=message_ids,
            send_copy=False, remove_caption=False,
        ))
    except HTTPException as error:
        panel.store.finish_operation(account, operation, "unknown" if error.status_code >= 500 else "rejected")
        raise
    panel.store.finish_operation(account, operation, "submitted")
    count = sum(isinstance(item, dict) for item in result.get("messages", []))
    return {"submitted": count, "requested": len(message_ids)}


class LinkRequest(Input):
    url: str = Field(min_length=1, max_length=8192)


def is_telegram_link(url: str) -> bool:
    try:
        parsed = urlsplit(url)
        if parsed.scheme == "tg":
            return not parsed.username and bool(parsed.netloc or parsed.path)
        return (parsed.scheme in {"http", "https"} and parsed.hostname in
                {"t.me", "telegram.me", "telegram.dog", "www.t.me", "www.telegram.me", "www.telegram.dog"}
                and not parsed.username and not parsed.password
                and parsed.port in {None, 80 if parsed.scheme == "http" else 443})
    except ValueError:
        return False


@router.post("/accounts/{account_id}/links/resolve")
async def resolve_link(request: Request, account: AccountId, body: LinkRequest):
    url = body.url.strip()
    if not is_telegram_link(url):
        return {"kind": "external"}
    pool = request.app.state.panel.pool
    result = await pool.call(account, td("getInternalLinkType", link=url))
    kind = result.get("@type")
    if kind == "internalLinkTypePublicChat":
        chat = await pool.call(account, td("searchPublicChat", username=result["chat_username"]))
        if result.get("open_profile"):
            return {"kind": "profile", "chat": safe_json(chat)}
        draft = result.get("draft_text", "")[:4096]
        if draft.startswith("@"):
            draft = (" " + draft)[:4096]
        return {"kind": "chat", "chat": safe_json(chat), "draft": draft}
    if kind == "internalLinkTypeMessage":
        info = await pool.call(account, td("getMessageLinkInfo", url=result.get("url") or url))
        if not info.get("chat_id") or not info.get("message"):
            raise HTTPException(404, "当前账号无法访问这条消息")
        chat = await pool.call(account, td("getChat", chat_id=info["chat_id"]))
        return {"kind": "message", "chat": safe_json(chat), "message": safe_json(info["message"]),
                "topic": (info.get("topic_id") or {}).get("forum_topic_id")}
    if kind == "internalLinkTypeChatInvite":
        invite = await pool.call(account, td("checkChatInviteLink", invite_link=result["invite_link"]))
        if invite.get("chat_id"):
            chat = await pool.call(account, td("getChat", chat_id=invite["chat_id"]))
            return {"kind": "chat", "chat": safe_json(chat)}
        return {"kind": "invite", "title": invite.get("title", ""), "member_count": invite.get("member_count"),
                "creates_join_request": bool(invite.get("creates_join_request"))}
    if kind in {"internalLinkTypeWebApp", "internalLinkTypeMainWebApp"}:
        chat = await pool.call(account, td("searchPublicChat", username=result["bot_username"]))
        return {"kind": "mini", "bot_user_id": chat.get("type", {}).get("user_id"),
                "short_name": result.get("web_app_short_name", ""), "start_parameter": result.get("start_parameter", "")}
    if kind == "internalLinkTypeInvoice":
        return {"kind": "invoice", "slug": result["invoice_name"]}
    return {"kind": "unsupported"}


@router.post("/accounts/{account_id}/links/join")
async def join_invite_link(request: Request, account: AccountId, body: LinkRequest):
    if not is_telegram_link(body.url):
        raise HTTPException(422, "邀请链接格式无效")
    pool = request.app.state.panel.pool
    link = await pool.call(account, td("getInternalLinkType", link=body.url))
    if link.get("@type") != "internalLinkTypeChatInvite":
        raise HTTPException(422, "此链接不是群组或频道邀请")
    result = await pool.call(account, td("joinChatByInviteLink", invite_link=link["invite_link"]))
    if result.get("chat_id"):
        chat = await pool.call(account, td("getChat", chat_id=result["chat_id"]))
        return {"chat": safe_json(chat)}
    return {"pending": True}
