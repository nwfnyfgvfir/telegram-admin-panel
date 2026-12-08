import asyncio
import contextlib
import io
import time
import uuid
from dataclasses import asdict
from typing import Literal

import qrcode
from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import Field

from panel.actions import ACTIONS
from panel.http import COOKIE, AccountId, Input, safe_json, sse, stream_response


router = APIRouter()


def td(kind: str, **fields) -> dict:
    return {"@type": kind, **fields}


def formatted(text: str) -> dict:
    return td("formattedText", text=text, entities=[])


def text_message(text: str) -> dict:
    return td("inputMessageText", text=formatted(text), clear_draft=True)


def topic(value: int | None) -> dict | None:
    return td("messageTopicForum", forum_topic_id=value) if value else None


class AuthStep(Input):
    step: Literal["phone", "code", "password", "email", "email_code", "qr", "resend", "logout"]
    value: str = Field(default="", max_length=300)


@router.post("/accounts/{account_id}/auth")
async def authorize(request: Request, account: AccountId, body: AuthStep):
    panel = request.app.state.panel
    commands = {
        "phone": lambda: td("setAuthenticationPhoneNumber", phone_number=body.value.strip()),
        "code": lambda: td("checkAuthenticationCode", code=body.value.strip()),
        "password": lambda: td("checkAuthenticationPassword", password=body.value),
        "email": lambda: td("setAuthenticationEmailAddress", email_address=body.value.strip()),
        "email_code": lambda: td("checkAuthenticationEmailCode", code=td("emailAddressAuthenticationCode", code=body.value.strip())),
        "qr": lambda: td("requestQrCodeAuthentication", other_user_ids=[]),
        "resend": lambda: td("resendAuthenticationCode", reason=td("resendCodeReasonUserRequest")),
        "logout": lambda: td("logOut"),
    }
    if body.step not in {"qr", "logout", "resend"} and not body.value:
        raise HTTPException(422, "请填写授权信息")
    if body.step == "logout":
        await panel.close_page(account)
        panel.store.update_account(account, {"pinned": False})
    await panel.pool.call(account, commands[body.step](), authorized=body.step == "logout")
    if body.step == "logout":
        panel.store.clear_user(account)
    await panel.pool.refresh()
    return panel.account_view(panel.account(account), include_auth=True)


@router.get("/accounts/{account_id}/auth/qr")
async def qr_code(request: Request, account: AccountId):
    panel = request.app.state.panel
    panel.account(account)
    state = panel.pool.snapshot(account)["auth"] or {}
    if state.get("@type") != "authorizationStateWaitOtherDeviceConfirmation" or not state.get("link"):
        raise HTTPException(409, "登录二维码尚未就绪")
    output = io.BytesIO()
    qrcode.make(state["link"], box_size=5, border=4).save(output, format="PNG")
    return Response(output.getvalue(), media_type="image/png")


@router.get("/accounts/{account_id}/events")
async def account_events(request: Request, account: AccountId, after: int = 0):
    panel = request.app.state.panel
    panel.account(account)
    token = request.cookies.get(COOKIE, "")
    raw_cursor = request.headers.get("last-event-id", str(after))
    cursor = max(0, int(raw_cursor)) if raw_cursor.isdecimal() and len(raw_cursor) < 16 else 0

    async def events():
        nonlocal cursor
        view = None
        yield "retry: 2000\n\n"
        while panel.store.session_valid(token) and not await request.is_disconnected():
            entry = panel.pool.active.get(account)
            next_view = panel.pool.snapshot(account)
            if next_view != view:
                view = next_view
                yield sse("state", view)
            if not entry or not entry["state"]:
                await asyncio.sleep(1)
                continue
            try:
                updates = await panel.runtime.events(account, cursor)
            except HTTPException:
                yield sse("unavailable", {"status": "waiting"})
                await asyncio.sleep(2)
                continue
            cursor = updates["cursor"]
            if updates["reset"]:
                yield sse("reset", {}, cursor)
            for item in updates["items"]:
                reconcile_update(panel, account, item["data"])
                yield sse("telegram", item["data"], item["seq"])
            if not updates["items"]:
                yield ": heartbeat\n\n"
    return StreamingResponse(
        events(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


def reconcile_update(panel, account: str, obj: dict) -> None:
    if obj.get("@type") in {"updateMessageSendSucceeded", "updateMessageSendFailed"}:
        message = obj["message"]
        old = f"{message['chat_id']}:{obj['old_message_id']}"
        new = f"{message['chat_id']}:{message['id']}"
        result = "sent" if obj["@type"] == "updateMessageSendSucceeded" else "rejected"
        panel.store.replace_message_reference(account, old, new, result)


@router.get("/accounts/{account_id}/chats")
async def chats(
    request: Request, account: AccountId, archived: bool = False,
    query: str = Query("", max_length=200), limit: int = Query(50, ge=1, le=100), folder: int | None = None,
):
    pool = request.app.state.panel.pool
    listing = td("chatListFolder", chat_folder_id=folder) if folder else td("chatListArchive" if archived else "chatListMain")
    if query.strip():
        result = await pool.call(account, td("searchChats", query=query.strip(), limit=limit))
    else:
        result = await pool.call(account, td("getChats", chat_list=listing, limit=limit))
        if len(result.get("chat_ids", [])) < limit:
            try:
                await pool.call(account, td("loadChats", chat_list=listing, limit=limit))
            except HTTPException as error:
                if not isinstance(error.detail, dict) or error.detail.get("code") != 404:
                    if not result.get("chat_ids"):
                        raise
            result = await pool.call(account, td("getChats", chat_list=listing, limit=limit))
    values = await asyncio.gather(
        *(pool.call(account, td("getChat", chat_id=chat)) for chat in result.get("chat_ids", [])),
        return_exceptions=True,
    )
    return {"items": safe_json([value for value in values if isinstance(value, dict)])}


@router.get("/accounts/{account_id}/chat-folders")
async def chat_folders(request: Request, account: AccountId):
    pool = request.app.state.panel.pool
    await pool.require(account)
    return {"items": safe_json((pool.active[account]["state"] or {}).get("folders", []))}


@router.get("/accounts/{account_id}/chats/{chat_id}")
async def get_chat(request: Request, account: AccountId, chat_id: int):
    return safe_json(await request.app.state.panel.pool.call(account, td("getChat", chat_id=chat_id)))


@router.get("/accounts/{account_id}/search")
async def global_search(request: Request, account: AccountId, query: str = Query(min_length=1, max_length=200),
                        offset: str = Query("", max_length=2000)):
    result = await request.app.state.panel.pool.call(
        account, td("searchMessages", query=query, offset=offset, limit=50, min_date=0, max_date=0),
    )
    return safe_json(result)


@router.get("/accounts/{account_id}/chats/{chat_id}/history")
async def history(
    request: Request, account: AccountId, chat_id: int,
    before: int = 0, query: str = Query("", max_length=200), forum_topic: int | None = None,
):
    pool = request.app.state.panel.pool
    if query or forum_topic:
        body = td("searchChatMessages", chat_id=chat_id, topic_id=topic(forum_topic), query=query,
                  from_message_id=before, offset=0, limit=51)
    else:
        body = td("getChatHistory", chat_id=chat_id, from_message_id=before, offset=0, limit=51, only_local=False)
    history = await pool.call(account, body)
    items = [item for item in history.get("messages", []) if item["id"] != before]
    return {"items": safe_json(items), "next": items[-1]["id"] if items else None}


@router.post("/accounts/{account_id}/chats/{chat_id}/open")
async def open_chat(request: Request, account: AccountId, chat_id: int):
    await request.app.state.panel.pool.call(account, td("openChat", chat_id=chat_id))
    return {"open": True}


@router.post("/accounts/{account_id}/chats/{chat_id}/close")
async def close_chat(request: Request, account: AccountId, chat_id: int):
    await request.app.state.panel.pool.call(account, td("closeChat", chat_id=chat_id))
    return {"open": False}


class ReadMessages(Input):
    message_ids: list[int] = Field(min_length=1, max_length=100)


@router.post("/accounts/{account_id}/chats/{chat_id}/read")
async def read_messages(request: Request, account: AccountId, chat_id: int, body: ReadMessages):
    return await request.app.state.panel.pool.call(
        account, td("viewMessages", chat_id=chat_id, message_ids=body.message_ids,
                    source=td("messageSourceChatHistory"), force_read=True),
    )


class PollDraft(Input):
    question: str = Field(min_length=1, max_length=300)
    options: list[str] = Field(min_length=2, max_length=12)
    anonymous: bool = True
    multiple: bool = False
    operation_id: uuid.UUID


@router.post("/accounts/{account_id}/chats/{chat_id}/poll")
async def post_poll(request: Request, account: AccountId, chat_id: int, body: PollDraft):
    options = [value.strip() for value in body.options]
    if not body.question.strip() or any(not value or len(value) > 100 for value in options):
        raise HTTPException(422, "请填写投票问题和有效选项")
    content = td(
        "inputMessagePoll", question=formatted(body.question), options=[td("inputPollOption", text=formatted(value)) for value in options],
        type=td("inputPollTypeRegular", allow_adding_options=False), is_anonymous=body.anonymous,
        allows_multiple_answers=body.multiple,
    )
    return await deduplicate_message(
        request.app.state.panel, account, chat_id, str(body.operation_id),
        td("sendMessage", chat_id=chat_id, input_message_content=content),
    )


class Vote(Input):
    option_ids: list[int] = Field(max_length=12)


@router.post("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/vote")
async def vote(request: Request, account: AccountId, chat_id: int, message_id: int, body: Vote):
    return await request.app.state.panel.pool.call(
        account, td("setPollAnswer", chat_id=chat_id, message_id=message_id, option_ids=body.option_ids),
    )


class MessageDraft(Input):
    text: str = Field(default="", max_length=4096)
    operation_id: uuid.UUID
    reply_id: int | None = None
    reply_quote: str | None = Field(default=None, max_length=1024)
    upload_id: uuid.UUID | None = None
    media: Literal["document", "photo", "audio", "video", "voice"] = "document"
    send_at: int | None = None
    forum_topic: int | None = None
    silent: bool = False


def local_file(path: str) -> dict:
    return td("inputFileLocal", path=path)


def message_content(body: MessageDraft, upload: dict | None) -> dict:
    if not upload:
        return text_message(body.text)
    media = body.media
    file = local_file(upload["path"])
    caption = formatted(body.text)
    if media == "document":
        return td("inputMessageDocument", document=td("inputDocument", document=file), caption=caption)
    if media == "photo":
        return td("inputMessagePhoto", photo=td("inputPhoto", photo=file), caption=caption)
    if media == "video":
        return td("inputMessageVideo", video=td("inputVideo", video=file, supports_streaming=True), caption=caption)
    if media == "voice":
        return td("inputMessageVoiceNote", voice_note=td("inputVoiceNote", voice_note=file), caption=caption)
    return td("inputMessageAudio", audio=td("inputAudio", audio=file), caption=caption)


async def deduplicate_message(panel, account: str, chat_id: int, operation: str, payload: dict) -> dict:
    await panel.pool.require(account)
    existing = panel.store.begin_operation(account, operation, "message")
    if existing:
        if existing["kind"] == "message" and existing["reference"]:
            chat, message = (int(part) for part in existing["reference"].split(":"))
            stored = await panel.pool.call(account, td("getMessage", chat_id=chat, message_id=message))
            return {"message": safe_json(stored), "operation": existing["status"]}
        raise HTTPException(409, "同一提交已处理或结果尚未确认，请先核对消息历史")
    try:
        result = await panel.pool.call(account, payload)
    except HTTPException as error:
        panel.store.finish_operation(account, operation, "unknown" if error.status_code >= 500 else "rejected")
        raise
    status = "submitted" if result.get("sending_state") else "sent"
    panel.store.finish_operation(account, operation, status, f"{chat_id}:{result['id']}")
    return {"message": safe_json(result), "operation": status}


@router.post("/accounts/{account_id}/chats/{chat_id}/messages")
async def send_message(request: Request, account: AccountId, chat_id: int, body: MessageDraft):
    panel = request.app.state.panel
    if not body.upload_id and not body.text.strip():
        raise HTTPException(422, "请填写消息或选择文件")
    upload = panel.uploads.get((account, str(body.upload_id))) if body.upload_id else None
    if body.upload_id and not upload:
        raise HTTPException(404, "上传文件已过期")
    if body.send_at is not None and body.send_at <= time.time():
        raise HTTPException(422, "发送时间必须晚于当前时间")
    options = td("messageSendOptions", disable_notification=body.silent)
    if body.send_at:
        options["scheduling_state"] = td("messageSchedulingStateSendAtDate", send_date=body.send_at)
    reply = td("inputMessageReplyToMessage", message_id=body.reply_id) if body.reply_id else None
    if reply and body.reply_quote:
        reply["quote"] = td("inputTextQuote", text=formatted(body.reply_quote), position=0)
    result = await deduplicate_message(
        panel, account, chat_id, str(body.operation_id),
        td("sendMessage", chat_id=chat_id, topic_id=topic(body.forum_topic), reply_to=reply, options=options,
           input_message_content=message_content(body, upload)),
    )
    return result


class EditMessage(Input):
    text: str = Field(min_length=1, max_length=4096)


@router.patch("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}")
async def edit_message(request: Request, account: AccountId, chat_id: int, message_id: int, body: EditMessage):
    return safe_json(await request.app.state.panel.pool.call(account, td(
        "editMessageText", chat_id=chat_id, message_id=message_id, input_message_content=text_message(body.text),
    )))


@router.delete("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}")
async def delete_message(request: Request, account: AccountId, chat_id: int, message_id: int, revoke: bool = False):
    return await request.app.state.panel.pool.call(
        account, td("deleteMessages", chat_id=chat_id, message_ids=[message_id], revoke=revoke),
    )


class ForwardMessage(Input):
    target_chat_id: int
    send_copy: bool = False


@router.post("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/forward")
async def forward_message(request: Request, account: AccountId, chat_id: int, message_id: int, body: ForwardMessage):
    return safe_json(await request.app.state.panel.pool.call(account, td(
        "forwardMessages", from_chat_id=chat_id, chat_id=body.target_chat_id,
        message_ids=[message_id], send_copy=body.send_copy, remove_caption=False,
    )))


class Reaction(Input):
    emoji: str = Field(min_length=1, max_length=16)
    remove: bool = False


@router.post("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/reaction")
async def react(request: Request, account: AccountId, chat_id: int, message_id: int, body: Reaction):
    params = dict(chat_id=chat_id, message_id=message_id, reaction_type=td("reactionTypeEmoji", emoji=body.emoji))
    if not body.remove:
        params.update(is_big=False, update_recent_reactions=True)
    return await request.app.state.panel.pool.call(account, td("removeMessageReaction" if body.remove else "addMessageReaction", **params))


@router.get("/accounts/{account_id}/chats/{chat_id}/sponsored")
async def sponsored(request: Request, account: AccountId, chat_id: int):
    return safe_json(await request.app.state.panel.pool.call(account, td("getChatSponsoredMessages", chat_id=chat_id)))


@router.put("/accounts/{account_id}/uploads/{upload_id}")
async def upload_file(request: Request, account: AccountId, upload_id: uuid.UUID):
    panel = request.app.state.panel
    await panel.pool.require(account)
    if panel.settings.mode == "demo":
        raise HTTPException(409, "文件上传需要连接真实 Telegram 账号")
    content_length = request.headers.get("content-length")
    if content_length and int(content_length) > panel.settings.upload_limit:
        raise HTTPException(413, "文件超出上传上限")
    filename = request.headers.get("x-filename", "upload")
    panel.pool.busy[account] = panel.pool.busy.get(account, 0) + 1
    try:
        result = await panel.runtime.upload(account, str(upload_id), filename, request.stream())
    finally:
        panel.pool.busy[account] -= 1
    for key, data in list(panel.uploads.items()):
        if data["created"] + 3600 < time.monotonic():
            panel.uploads.pop(key)
    panel.uploads[(account, str(upload_id))] = {**result, "created": time.monotonic()}
    return {"id": upload_id, "size": result["size"], "filename": result["filename"]}


@router.get("/accounts/{account_id}/files/{file_id}")
async def file(request: Request, account: AccountId, file_id: int, inline: bool = False):
    panel = request.app.state.panel
    await panel.pool.require(account)
    if panel.settings.mode == "demo":
        raise HTTPException(404, "演示会话无服务端文件")
    panel.pool.busy[account] = panel.pool.busy.get(account, 0) + 1
    try:
        response = await panel.runtime.file(account, file_id, inline, request.headers.get("range"))
    finally:
        panel.pool.busy[account] -= 1
    return stream_response(response)


@router.get("/accounts/{account_id}/actions")
async def list_actions(request: Request, account: AccountId):
    request.app.state.panel.account(account)
    return {"items": [
        {"id": identity, "label": action.label, "scope": action.scope, "confirm": action.confirm,
         "fields": [asdict(field) for field in action.fields]}
        for identity, action in ACTIONS.items()
    ]}


class PerformAction(Input):
    chat_id: int | None = None
    values: dict = Field(default_factory=dict)
    confirmed: bool = False


@router.post("/accounts/{account_id}/actions/{action_id}")
async def perform_action(request: Request, account: AccountId, action_id: str, body: PerformAction):
    action = ACTIONS.get(action_id)
    if not action:
        raise HTTPException(404, "操作不存在")
    if action.confirm and not body.confirmed:
        raise HTTPException(409, "请确认执行此操作")
    return safe_json(await request.app.state.panel.pool.call(account, action.request(body.values, body.chat_id)))


class StoryDraft(Input):
    upload_id: uuid.UUID
    caption: str = Field(default="", max_length=1024)
    kind: Literal["photo", "video"] = "photo"
    audience: Literal["everyone", "close_friends", "contacts"] = "contacts"
    target_chat_id: int | None = None
    duration: float = Field(default=0, ge=0, le=300)


@router.post("/accounts/{account_id}/stories")
async def post_story(request: Request, account: AccountId, body: StoryDraft):
    panel = request.app.state.panel
    upload = panel.uploads.get((account, str(body.upload_id)))
    if not upload:
        raise HTTPException(404, "故事媒体已过期")
    user = await panel.pool.call(account, td("getMe"))
    story_media = local_file(upload["path"])
    content = td("inputStoryContentPhoto", photo=story_media, added_sticker_file_ids=[]) if body.kind == "photo" else td(
        "inputStoryContentVideo", video=story_media, added_sticker_file_ids=[], duration=body.duration, cover_frame_timestamp=0,
    )
    audiences = {"everyone": "Everyone", "close_friends": "CloseFriends", "contacts": "Contacts"}
    privacy = td(f"storyPrivacySettings{audiences[body.audience]}")
    result = await panel.pool.call(account, td(
        "postStory", chat_id=body.target_chat_id or user["id"], content=content, caption=formatted(body.caption),
        privacy_settings=privacy, active_period=86400, album_ids=[], is_posted_to_chat_page=True, protect_content=False,
    ))
    return safe_json(result)


@router.post("/accounts/{account_id}/stories/{poster_id}/{story_id}/open")
async def view_story(request: Request, account: AccountId, poster_id: int, story_id: int):
    return await request.app.state.panel.pool.call(
        account, td("openStory", story_poster_chat_id=poster_id, story_id=story_id),
    )


@router.post("/accounts/{account_id}/stories/{poster_id}/{story_id}/close")
async def close_story(request: Request, account: AccountId, poster_id: int, story_id: int):
    return await request.app.state.panel.pool.call(
        account, td("closeStory", story_poster_chat_id=poster_id, story_id=story_id),
    )
