import hashlib
import json
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import Field

from panel.http import AccountId, Input
from panel.telegram_api import format_message, markdown_text, td, topic


router = APIRouter()
DRAFT_PATH = "/accounts/{account_id}/chats/{chat_id}/draft"
ForumTopic = Annotated[int | None, Query(gt=0, le=2**31 - 1)]


class DraftChange(Input):
    revision: str = Field(pattern=r"^(?:empty|[a-f0-9]{64})$")
    text: str = Field(default="", max_length=4096)
    format: Literal["plain", "markdown"] = "plain"
    reply_id: int | None = Field(default=None, gt=0, le=2**53 - 1)
    replace_unsupported: bool = False


async def read_native(pool, account: str, chat_id: int, forum_topic: int | None) -> dict | None:
    request = (td("getForumTopic", chat_id=chat_id, forum_topic_id=forum_topic) if forum_topic
               else td("getChat", chat_id=chat_id))
    return (await pool.call(account, request)).get("draft_message")


def revision_of(native: dict | None) -> str:
    if not native:
        return "empty"
    content = {key: value for key, value in native.items() if key != "date"}
    return hashlib.sha256(json.dumps(content, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


async def present(pool, account: str, native: dict | None) -> dict:
    result = {"revision": revision_of(native), "text": "", "format": "plain", "reply_id": None, "unsupported": False}
    if not native:
        return result
    content = native.get("content") or {}
    reply = native.get("reply_to") or {}
    text = content.get("text") or {}
    if (content.get("@type") not in {None, "draftMessageContentText"} or native.get("suggested_post_info")
            or str(native.get("effect_id") or "0") != "0" or content.get("link_preview_options")
            or (reply and (reply.get("@type") != "inputMessageReplyToMessage" or reply.get("quote")
                           or reply.get("checklist_task_id") or reply.get("poll_option_id")))):
        return {**result, "unsupported": True}
    result.update(text=text.get("text", ""), reply_id=reply.get("message_id"))
    if text.get("entities"):
        markup = await markdown_text(pool, account, text)
        if markup.get("entities") or len(markup["text"]) > 4096:
            return {**result, "unsupported": True}
        result.update(text=markup["text"], format="markdown")
    return result


@router.get(DRAFT_PATH)
async def get_draft(request: Request, account: AccountId, chat_id: int, forum_topic: ForumTopic = None):
    pool = request.app.state.panel.pool
    return await present(pool, account, await read_native(pool, account, chat_id, forum_topic))


@router.put(DRAFT_PATH)
async def set_draft(request: Request, account: AccountId, chat_id: int, body: DraftChange, forum_topic: ForumTopic = None):
    panel = request.app.state.panel
    pool = panel.pool
    lock = panel.draft_locks[hash((account, chat_id, forum_topic)) % len(panel.draft_locks)]
    async with lock:
        native = await read_native(pool, account, chat_id, forum_topic)
        current = await present(pool, account, native)
        if current["revision"] != body.revision or (current["unsupported"] and not body.replace_unsupported):
            raise HTTPException(409, {"message": "云草稿已变化", "draft": current})
        updated = None
        if body.text.strip() or body.reply_id:
            rich = await format_message(pool, account, body.text, body.format)
            reply = td("inputMessageReplyToMessage", message_id=body.reply_id) if body.reply_id else None
            updated = td("draftMessage", content=td("draftMessageContentText", text=rich), reply_to=reply)
        if updated is not None or native is not None:
            await pool.call(account, td("setChatDraftMessage", chat_id=chat_id, topic_id=topic(forum_topic), draft_message=updated))
        return await present(pool, account, await read_native(pool, account, chat_id, forum_topic))
