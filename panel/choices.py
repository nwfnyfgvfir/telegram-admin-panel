import asyncio
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request

from panel.http import AccountId
from panel.telegram_api import chats, td, topic


router = APIRouter()
ChoiceKind = Literal[
    "users", "people", "bots", "inline-bots", "contacts", "blocked", "members", "admins", "requests",
    "chats", "groups", "public", "folders", "sessions", "unconfirmed-sessions", "websites", "topics",
    "messages", "stories", "story-albums", "album-stories",
]


def choice(identity, label: str, detail: str = "", **metadata) -> dict:
    return {"value": str(identity), "label": label, "detail": detail, **metadata}


def user_choice(user: dict) -> dict:
    username = next(iter((user.get("usernames") or {}).get("active_usernames", [])), "")
    name = " ".join(filter(None, (user.get("first_name"), user.get("last_name"))))
    bot = user.get("type") or {}
    return choice(user["id"], name or username or "已删除的用户", f"@{username}" if username else "",
                  bot=bot.get("@type") == "userTypeBot", inline_bot=bot.get("is_inline", False),
                  first_name=user.get("first_name", ""), last_name=user.get("last_name", ""))


def chat_choice(chat: dict) -> dict:
    kind = chat.get("type") or {}
    detail = "频道" if kind.get("is_channel") else {
        "chatTypeBasicGroup": "群组", "chatTypeSupergroup": "群组", "chatTypeSecretChat": "秘密聊天",
    }.get(kind.get("@type"), "私聊")
    return choice(chat["id"], chat.get("title") or "未命名对话", detail)


async def matched(pool, account: str, requests: list[dict]) -> list[dict]:
    if not requests:
        return []
    results = await asyncio.gather(*(pool.call(account, request) for request in requests), return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException) and not isinstance(result, HTTPException):
            raise result
    return [result for result in results if isinstance(result, dict) and result.get("id") is not None]


async def user_records(pool, account: str, identifiers) -> list[dict]:
    ids = list(dict.fromkeys(value for value in identifiers if value))
    return await matched(pool, account, [td("getUser", user_id=value) for value in ids[:100]])


async def chat_records(pool, account: str, identifiers) -> list[dict]:
    return await matched(pool, account, [td("getChat", chat_id=value) for value in list(dict.fromkeys(identifiers))[:100]])


def member_ids(rows: list[dict]) -> list[int]:
    return [row.get("user_id") or (row.get("member_id") or {}).get("user_id") for row in rows]


async def chat_candidates(request: Request, account: str, pool, query: str, public_only: bool = False) -> list[dict]:
    if public_only:
        if not query:
            return []
        result = await pool.call(account, td("searchPublicChats", query=query))
        return await chat_records(pool, account, result.get("chat_ids", []))
    current = (await chats(request, account, query=query, limit=100))["items"]
    if len(query) >= 3:
        try:
            public = await pool.call(account, td("searchPublicChats", query=query))
        except HTTPException:
            return current
        seen = {item["id"] for item in current}
        return [*current, *await chat_records(pool, account, (value for value in public.get("chat_ids", []) if value not in seen))]
    if not query:
        archived = (await chats(request, account, archived=True, query="", limit=100))["items"]
        return list({item["id"]: item for item in [*current, *archived]}.values())
    return current


def media_title(record: dict) -> str:
    content = record.get("content", {})
    for key in ("text", "caption"):
        label = (content.get(key) or record.get(key) or {}).get("text")
        if label:
            return " ".join(label.split())[:160]
    return {
        "messagePhoto": "图片", "messageVideo": "视频", "messageVoiceNote": "语音", "messageSticker": "贴纸",
        "messageAnimation": "动图", "messageDocument": "文件", "messagePoll": "投票",
        "storyContentPhoto": "照片故事", "storyContentVideo": "视频故事",
    }.get(content.get("@type"), "故事" if "poster_chat_id" in record or "story_id" in record else "消息")


@router.get("/accounts/{account_id}/choices")
async def choices(
    request: Request, account: AccountId, kind: ChoiceKind, query: str = Query("", max_length=200),
    chat_id: int | None = None, forum_topic: int | None = None, album_id: int | None = None,
    invite_link: str = Query("", max_length=1024),
    before: int = Query(0, ge=0, lt=2**53), selected: list[int] = Query(default=[], max_length=100),
):
    panel = request.app.state.panel
    pool = panel.pool
    query = query.strip().lstrip("@")
    next_cursor = 0
    if kind in {"chats", "groups", "public"}:
        records = (await chat_records(pool, account, selected) if selected else
                   await chat_candidates(request, account, pool, query, public_only=kind == "public"))
        items = [chat_choice(chat) for chat in records if kind != "groups" or
                 ((chat.get("type") or {}).get("@type") in {"chatTypeBasicGroup", "chatTypeSupergroup"}
                  and not chat["type"].get("is_channel"))]
    elif kind in {"users", "people", "bots", "inline-bots", "contacts", "blocked", "members", "admins", "requests"}:
        if selected:
            ids = selected
        elif kind == "blocked":
            result = await pool.call(account, td("getBlockedMessageSenders", block_list=td("blockListMain"),
                                                 offset=before, limit=50))
            rows = result.get("senders", [])
            ids = [row.get("user_id") for row in rows]
            next_cursor = before + len(rows) if rows and before + len(rows) < result.get("total_count", 0) else 0
        elif kind in {"members", "admins", "requests"}:
            if chat_id is None:
                raise HTTPException(422, "请先选择对话")
            if kind == "members":
                result = await pool.call(account, td("searchChatMembers", chat_id=chat_id, query=query, limit=50,
                                                     filter=td("chatMembersFilterMembers")))
                ids = member_ids(result.get("members", []))
            elif kind == "admins":
                result = await pool.call(account, td("getChatAdministrators", chat_id=chat_id))
                ids = member_ids(result.get("administrators", []))
            else:
                result = await pool.call(account, td("getChatJoinRequests", chat_id=chat_id, invite_link=invite_link, query=query, limit=50))
                ids = member_ids(result.get("requests", []))
        else:
            result = await pool.call(account, td("searchContacts", query=query, limit=100))
            ids = result.get("user_ids", [])
            if kind != "contacts":
                records = await chat_candidates(request, account, pool, query)
                direct = [item["type"].get("user_id") for item in records if (item.get("type") or {}).get("@type") == "chatTypePrivate"]
                ids = [*direct, *ids] if kind in {"bots", "inline-bots"} else [*ids, *direct]
        items = [user_choice(user) for user in await user_records(pool, account, ids)]
        if kind in {"bots", "inline-bots", "people"}:
            items = [item for item in items if (item["inline_bot"] if kind == "inline-bots"
                     else item["bot"] if kind == "bots" else not item["bot"])]
    elif kind == "folders":
        await pool.require(account)
        folders = (await panel.runtime.states()).get(account, {}).get("folders", [])
        items = [choice(folder["id"], folder["name"]["text"]["text"]) for folder in folders]
    elif kind in {"sessions", "unconfirmed-sessions"}:
        result = await pool.call(account, td("getActiveSessions"))
        items = [choice(session["id"], session.get("device_model") or session.get("application_name") or "未知设备",
                        " · ".join(filter(None, (session.get("application_name"), session.get("location"),
                                                  "当前会话" if session.get("is_current") else None))),
                        date=session.get("last_active_date"), current=session.get("is_current", False))
                 for session in result.get("sessions", []) if kind != "unconfirmed-sessions" or session.get("is_unconfirmed")]
    elif kind == "websites":
        result = await pool.call(account, td("getConnectedWebsites"))
        items = [choice(site["id"], site.get("domain_name") or "未知网站",
                        " · ".join(filter(None, (site.get("browser"), site.get("platform")))), date=site.get("last_active_date"))
                 for site in result.get("websites", [])]
    elif kind == "stories":
        own = chat_id is None
        poster = chat_id or (await pool.call(account, td("getMe")))["id"]
        if before:
            method = "getChatArchivedStories" if own else "getChatPostedToChatPageStories"
            result = await pool.call(account, td(method, chat_id=poster, from_story_id=before, limit=25))
            details = [story for story in result.get("stories", []) if story["id"] != before]
            next_cursor = details[-1]["id"] if details else 0
        else:
            active = await pool.call(account, td("getChatActiveStories", chat_id=poster))
            method = "getChatArchivedStories" if own else "getChatPostedToChatPageStories"
            archive = await pool.call(account, td(method, chat_id=poster, from_story_id=0, limit=25))
            details = archive.get("stories", [])
            seen = {story["id"] for story in details}
            next_cursor = details[-1]["id"] if details else 0
            active_ids = [story["story_id"] for story in active.get("stories", []) if story["story_id"] not in seen]
            details = [*await matched(pool, account, [td("getStory", story_poster_chat_id=poster, story_id=ident)
                                                     for ident in active_ids]), *details]
        items = [choice(story["id"], media_title(story), date=story.get("date")) for story in details]
    else:
        if chat_id is None:
            raise HTTPException(422, "请先选择对话")
        if kind == "topics":
            result = await pool.call(account, td("getForumTopics", chat_id=chat_id, query=query, limit=50))
            items = [choice(row["info"]["forum_topic_id"], row["info"]["name"]) for row in result.get("topics", [])]
        elif kind == "story-albums":
            result = await pool.call(account, td("getChatStoryAlbums", chat_id=chat_id))
            items = [choice(album["id"], album.get("name") or "未命名相册") for album in result.get("albums", [])]
        elif kind == "album-stories":
            if album_id is None:
                return {"items": [], "next": 0}
            result = await pool.call(account, td("getStoryAlbumStories", chat_id=chat_id, story_album_id=album_id,
                                                 offset=before, limit=30))
            stories = result.get("stories", [])
            items = [choice(story["id"], media_title(story), date=story.get("date")) for story in stories]
            next_cursor = before + len(stories) if stories and before + len(stories) < result.get("total_count", 0) else 0
        else:
            args = {"chat_id": chat_id, "from_message_id": before, "offset": 0, "limit": 30}
            body = td("searchChatMessages", **args, query=query, topic_id=topic(forum_topic)) if query or forum_topic else td(
                "getChatHistory", **args,
            )
            result = await pool.call(account, body)
            messages = [message for message in result.get("messages", []) if message["id"] != before]
            items = [choice(message["id"], media_title(message), date=message.get("date")) for message in messages]
            next_cursor = result.get("next_from_message_id") if "next_from_message_id" in result else (
                messages[-1]["id"] if messages else 0
            )
    if query and kind not in {"chats", "groups", "public", "messages", "topics", "members", "requests"}:
        fold = query.casefold()
        items = [item for item in items if fold in f'{item["label"]} {item["detail"]}'.casefold()]
    return {"items": items, "next": next_cursor or 0}
