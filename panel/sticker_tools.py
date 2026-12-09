import base64
import binascii
import hmac
import json
import time
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Path, Query, Request
from pydantic import Field

from panel.http import AccountId, Input
from panel.telegram_api import deduplicate_message, td, topic


router = APIRouter()


def choice_token(key: str, command: dict) -> str:
    encoded = base64.urlsafe_b64encode(json.dumps([int(time.time()) + 600, command], separators=(",", ":")).encode())
    return f"{encoded.decode()}.{hmac.digest(key.encode(), encoded, 'sha256').hex()}"


def read_choice(key: str, token: str) -> dict:
    encoded, _, signature = token.partition(".")
    try:
        if hmac.compare_digest(hmac.digest(key.encode(), encoded.encode(), "sha256").hex(), signature):
            expires, payload = json.loads(base64.urlsafe_b64decode(encoded))
            if expires >= time.time():
                return payload
    except (binascii.Error, ValueError, TypeError):
        pass
    raise HTTPException(404, "请重新搜索并选择此媒体")


def sticker_item(sticker: dict) -> dict:
    emoji_id = sticker.get("full_type", {}).get("custom_emoji_id")
    return {"file": sticker["sticker"]["id"], "format": sticker["format"]["@type"], "label": sticker.get("emoji") or "贴纸",
            "emoji_id": str(emoji_id) if emoji_id else None}


def gif_item(animation: dict) -> dict:
    return {"file": animation["animation"]["id"], "format": animation.get("mime_type", "video/mp4"),
            "label": animation.get("file_name") or "GIF"}


def file_id(value: int) -> dict:
    return td("inputFileId", id=value)


@router.get("/accounts/{account_id}/chats/{chat_id}/media-picker")
async def media_results(request: Request, account: AccountId, chat_id: int,
                        kind: Literal["stickers", "gifs", "emoji"] = "stickers", query: Annotated[str, Query(max_length=120)] = ""):
    panel = request.app.state.panel
    pool = panel.pool
    key = panel.store.account_key(account, f"media-picker:{chat_id}")
    query = query.strip()
    if kind != "gifs":
        sticker_type = td("stickerTypeCustomEmoji" if kind == "emoji" else "stickerTypeRegular")
        recent = not query and kind == "stickers"
        command = td("getRecentStickers", is_attached=False) if recent else td(
            "getStickers", sticker_type=sticker_type, query=query, chat_id=chat_id, limit=24,
        )
        selected = (await pool.call(account, command)).get("stickers", [])
        if query and len(selected) < 24:
            public = await pool.call(account, td("searchStickers", sticker_type=sticker_type, emojis="", query=query,
                                                 input_language_codes=["zh-CN", "en"], offset=0, limit=24))
            merged = {sticker["sticker"]["id"]: sticker for sticker in selected + public.get("stickers", [])}
            selected = list(merged.values())
        items = []
        for sticker in selected[:24]:
            item = sticker_item(sticker)
            if kind == "stickers":
                media = td("inputSticker", sticker=file_id(item["file"]), width=sticker["width"], height=sticker["height"])
                item["token"] = choice_token(key, td("sendMessage", input_message_content=td("inputMessageSticker", sticker=media, emoji=item["label"])))
            items.append(item)
        return {"items": items}
    if query:
        name = (await pool.call(account, td("getOption", name="animation_search_bot_username"))).get("value")
        if not name:
            raise HTTPException(409, "Telegram 未提供 GIF 搜索机器人")
        bot = await pool.call(account, td("searchPublicChat", username=name))
        result = await pool.call(account, td("getInlineQueryResults", bot_user_id=bot["type"]["user_id"], chat_id=chat_id, query=query, offset=""))
        items = [dict(gif_item(item["animation"]), token=choice_token(key, td(
            "sendInlineQueryResultMessage", query_id=result["inline_query_id"], result_id=item["id"], hide_via_bot=True,
        ))) for item in result.get("results", []) if item.get("@type") == "inlineQueryResultAnimation"]
        return {"items": items[:24]}
    items = []
    for animation in (await pool.call(account, td("getSavedAnimations"))).get("animations", [])[:24]:
        item = gif_item(animation)
        media = td("inputAnimation", animation=file_id(item["file"]), duration=animation["duration"],
                   width=animation["width"], height=animation["height"])
        item["token"] = choice_token(key, td("sendMessage", input_message_content=td("inputMessageAnimation", animation=media)))
        items.append(item)
    return {"items": items}


class SelectedMedia(Input):
    token: str = Field(min_length=1, max_length=4096)
    operation_id: uuid.UUID
    forum_topic: int | None = None


@router.post("/accounts/{account_id}/chats/{chat_id}/media-picker")
async def send_media(request: Request, account: AccountId, chat_id: int, body: SelectedMedia):
    panel = request.app.state.panel
    key = panel.store.account_key(account, f"media-picker:{chat_id}")
    command = read_choice(key, body.token)
    return await deduplicate_message(
        panel, account, chat_id, str(body.operation_id), {**command, "chat_id": chat_id, "topic_id": topic(body.forum_topic)},
    )


@router.get("/accounts/{account_id}/custom-emoji/{emoji_id}")
async def custom_emoji(request: Request, account: AccountId, emoji_id: Annotated[str, Path(pattern=r"^[1-9][0-9]{0,18}$")]):
    if int(emoji_id) >= 2**63:
        raise HTTPException(422, "自定义表情 ID 超出范围")
    result = await request.app.state.panel.pool.call(account, td("getCustomEmojiStickers", custom_emoji_ids=[emoji_id]))
    if not result.get("stickers"):
        raise HTTPException(404, "当前账号无法加载此自定义表情")
    return sticker_item(result["stickers"][0])
