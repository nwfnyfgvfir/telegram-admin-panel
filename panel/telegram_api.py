import asyncio
import contextlib
import io
import re
import time
import uuid
from dataclasses import asdict
from typing import Annotated, Literal

import qrcode
from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import Field

from panel.actions import ACTIONS
from panel.diagnostics import diagnostic_error
from panel.http import COOKIE, AccountId, Input, safe_json, sse, stream_response
from panel.media import MediaEdit
from panel.uploads import file_response


router = APIRouter()


def td(kind: str, **fields) -> dict:
    return {"@type": kind, **fields}


def formatted(text: str) -> dict:
    return td("formattedText", text=text, entities=[])


def text_message(text: str, rich: dict | None = None, *, clear_draft: bool = True) -> dict:
    return td("inputMessageText", text=rich if rich is not None else formatted(text), clear_draft=clear_draft)


async def format_message(pool, account: str, text: str, mode: str) -> dict:
    if mode == "markdown" and text:
        rich = await pool.call(account, td("parseMarkdown", text=formatted(text)))
        for entity in rich.get("entities", []):
            if entity["type"]["@type"] != "textEntityTypeTextUrl":
                continue
            emoji = re.fullmatch(r"tg://emoji\?id=([1-9][0-9]{0,18})", entity["type"]["url"])
            if emoji and int(emoji[1]) < 2**63:
                entity["type"] = td("textEntityTypeCustomEmoji", custom_emoji_id=emoji[1])
        return rich
    return formatted(text)


async def markdown_text(pool, account: str, text: dict) -> dict:
    entities = [
        {**entity, "type": td("textEntityTypeTextUrl", url=f"tg://emoji?id={entity['type']['custom_emoji_id']}")}
        if entity["type"]["@type"] == "textEntityTypeCustomEmoji" else entity for entity in text.get("entities", [])
    ]
    return await pool.call(account, td("getMarkdownText", text={**text, "entities": entities}))


def topic(value: int | None) -> dict | None:
    return td("messageTopicForum", forum_topic_id=value) if value else None


class AuthStep(Input):
    step: Literal["phone", "code", "password", "email", "email_code", "qr", "switch_phone", "resend",
                  "recover_request", "recover", "logout"]
    value: str = Field(default="", max_length=300)
    new_password: str = Field(default="", max_length=300)
    hint: str = Field(default="", max_length=100)


AUTH_ACTION_NAMES = {
    "phone": "提交手机号", "code": "提交验证码", "password": "提交两步验证密码", "email": "提交登录邮箱",
    "email_code": "提交邮箱验证码", "qr": "申请登录二维码", "resend": "重新获取验证码",
    "switch_phone": "切换到手机号登录",
    "recover_request": "申请密码恢复", "recover": "恢复登录", "logout": "退出 Telegram 会话",
}


@router.post("/accounts/{account_id}/auth")
async def authorize(request: Request, account: AccountId, body: AuthStep):
    panel = request.app.state.panel
    action = AUTH_ACTION_NAMES[body.step]
    panel.pool.record_diagnostic(account, "info", f"开始{action}")
    try:
        result = await apply_authorization(panel, account, body)
    except HTTPException as error:
        panel.pool.record_diagnostic(account, "error", f"{action}失败 · {diagnostic_error(error)}")
        raise
    panel.pool.record_diagnostic(account, "info", f"{action}请求已处理")
    return result


async def apply_authorization(panel, account: str, body: AuthStep):
    if body.step == "switch_phone":
        await panel.pool.switch_to_phone(account)
        return panel.account_view(panel.account(account), include_auth=True)
    commands = {
        "phone": lambda: td("setAuthenticationPhoneNumber", phone_number=body.value.strip()),
        "code": lambda: td("checkAuthenticationCode", code=body.value.strip()),
        "password": lambda: td("checkAuthenticationPassword", password=body.value),
        "email": lambda: td("setAuthenticationEmailAddress", email_address=body.value.strip()),
        "email_code": lambda: td("checkAuthenticationEmailCode", code=td("emailAddressAuthenticationCode", code=body.value.strip())),
        "qr": lambda: td("requestQrCodeAuthentication", other_user_ids=[]),
        "resend": lambda: td("resendAuthenticationCode", reason=td("resendCodeReasonUserRequest")),
        "recover_request": lambda: td("requestAuthenticationPasswordRecovery"),
        "recover": lambda: td("recoverAuthenticationPassword", recovery_code=body.value.strip(),
                              new_password=body.new_password, new_hint=body.hint),
        "logout": lambda: td("logOut"),
    }
    if body.step not in {"qr", "logout", "resend", "recover_request"} and not body.value:
        raise HTTPException(422, "请填写授权信息")
    if body.step == "recover" and not body.new_password:
        raise HTTPException(422, "请设置恢复后的两步验证密码")
    async with panel.pool.lock(account):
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
    return Response(output.getvalue(), media_type="image/png", headers={"Cache-Control": "private, no-store"})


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
            record = panel.store.account(account)
            if not record:
                break
            entry = panel.pool.active.get(account)
            next_view = panel.account_state(record)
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
    panel = request.app.state.panel
    pool = panel.pool
    await pool.require(account)
    live = (await panel.runtime.states()).get(account) or {}
    folders = live.get("folders") if "folders" in live else (pool.active[account]["state"] or {}).get("folders", [])
    if pool.active.get(account) and isinstance(pool.active[account].get("state"), dict):
        pool.active[account]["state"]["folders"] = folders
    return {"items": safe_json(folders)}


@router.get("/accounts/{account_id}/chats/{chat_id}")
async def get_chat(request: Request, account: AccountId, chat_id: int):
    return safe_json(await request.app.state.panel.pool.call(account, td("getChat", chat_id=chat_id)))


@router.post("/accounts/{account_id}/saved-messages")
async def saved_messages_chat(request: Request, account: AccountId):
    pool = request.app.state.panel.pool
    me = await pool.call(account, td("getMe"))
    user_id = me.get("id")
    if not user_id:
        raise HTTPException(502, "无法获取当前账号信息")
    return safe_json(await pool.call(account, td("createPrivateChat", user_id=user_id, force=False)))


PRIVACY_SETTINGS_ORDER = (
    "userPrivacySettingShowPhoneNumber",
    "userPrivacySettingShowStatus",
    "userPrivacySettingShowProfilePhoto",
    "userPrivacySettingShowLinkInForwardedMessages",
    "userPrivacySettingAllowChatInvites",
    "userPrivacySettingAllowCalls",
    "userPrivacySettingAllowFindingByPhoneNumber",
    "userPrivacySettingShowBio",
    "userPrivacySettingShowBirthdate",
)


def _parse_privacy_rules(rules_obj: dict | None) -> dict:
    rules = (rules_obj or {}).get("rules") or []
    level = "联系人"
    allowed_users: list[int] = []
    restricted_users: list[int] = []
    allowed_groups: list[int] = []
    restricted_groups: list[int] = []
    level_set = False
    for rule in rules:
        kind = rule.get("@type")
        if kind == "userPrivacySettingRuleAllowUsers":
            allowed_users.extend(int(v) for v in rule.get("user_ids", []) if isinstance(v, int))
        elif kind == "userPrivacySettingRuleRestrictUsers":
            restricted_users.extend(int(v) for v in rule.get("user_ids", []) if isinstance(v, int))
        elif kind == "userPrivacySettingRuleAllowChatMembers":
            allowed_groups.extend(int(v) for v in rule.get("chat_ids", []) if isinstance(v, int))
        elif kind == "userPrivacySettingRuleRestrictChatMembers":
            restricted_groups.extend(int(v) for v in rule.get("chat_ids", []) if isinstance(v, int))
        elif not level_set:
            if kind == "userPrivacySettingRuleAllowAll":
                level = "所有人"
                level_set = True
            elif kind == "userPrivacySettingRuleAllowContacts":
                level = "联系人"
                level_set = True
            elif kind == "userPrivacySettingRuleRestrictAll":
                level = "无人"
                level_set = True
    return {
        "level": level,
        "allowed_users": list(dict.fromkeys(allowed_users)),
        "restricted_users": list(dict.fromkeys(restricted_users)),
        "allowed_groups": list(dict.fromkeys(allowed_groups)),
        "restricted_groups": list(dict.fromkeys(restricted_groups)),
    }


@router.get("/accounts/{account_id}/profile")
async def account_profile(request: Request, account: AccountId):
    pool = request.app.state.panel.pool
    me = await pool.call(account, td("getMe"))
    uid = me.get("id")
    full = None
    if uid:
        try:
            full = await pool.call(account, td("getUserFullInfo", user_id=uid))
        except HTTPException:
            full = None
    usernames = (me.get("usernames") or {}).get("active_usernames") or []
    photo = (me.get("profile_photo") or {}).get("small") or {}
    return safe_json({
        "id": uid,
        "first_name": me.get("first_name", ""),
        "last_name": me.get("last_name", ""),
        "username": usernames[0] if usernames else "",
        "bio": ((full or {}).get("bio") or {}).get("text", ""),
        "phone_number": me.get("phone_number", ""),
        "photo_file_id": photo.get("id"),
    })


@router.get("/accounts/{account_id}/contacts")
async def account_contacts(request: Request, account: AccountId, query: str = Query("", max_length=200)):
    pool = request.app.state.panel.pool
    q = query.strip().lstrip("@")
    if q:
        res = await pool.call(account, td("searchContacts", query=q, limit=100))
    else:
        res = await pool.call(account, td("getContacts"))
    uids = [uid for uid in res.get("user_ids", []) if isinstance(uid, int)][:100]
    users = await asyncio.gather(*(pool.call(account, td("getUser", user_id=uid)) for uid in uids),
                                 return_exceptions=True)
    items: list[dict] = []
    for uid, user in zip(uids, users):
        if not isinstance(user, dict):
            continue
        name = " ".join(part for part in (user.get("first_name"), user.get("last_name")) if part) or f"用户 {uid}"
        usernames = (user.get("usernames") or {}).get("active_usernames") or []
        photo = (user.get("profile_photo") or {}).get("small") or {}
        is_bot = (user.get("type") or {}).get("@type") == "userTypeBot"
        items.append({
            "user_id": uid,
            "name": name,
            "first_name": user.get("first_name", ""),
            "last_name": user.get("last_name", ""),
            "username": usernames[0] if usernames else None,
            "phone_number": user.get("phone_number", ""),
            "photo_file_id": photo.get("id"),
            "status_text": "机器人" if is_bot else _user_status_label(user.get("status")),
            "is_bot": is_bot,
        })
    return {"items": safe_json(items)}


@router.get("/accounts/{account_id}/privacy-summary")
async def privacy_summary(request: Request, account: AccountId):
    pool = request.app.state.panel.pool
    rule_results, pwd_result = await asyncio.gather(
        asyncio.gather(
            *(pool.call(account, td("getUserPrivacySettingRules", setting=td(setting))) for setting in PRIVACY_SETTINGS_ORDER),
            return_exceptions=True,
        ),
        pool.call(account, td("getPasswordState")),
        return_exceptions=True,
    )
    rules: list[dict] = []
    if isinstance(rule_results, list):
        for setting, res in zip(PRIVACY_SETTINGS_ORDER, rule_results):
            parsed = _parse_privacy_rules(res if isinstance(res, dict) else None)
            rules.append({"setting": setting, **parsed})
    pwd = pwd_result if isinstance(pwd_result, dict) else {}
    return safe_json({
        "rules": rules,
        "password": {
            "has_password": bool(pwd.get("has_password")),
            "password_hint": pwd.get("password_hint", ""),
            "has_recovery_email": bool(pwd.get("has_recovery_email_address")),
            "email_pattern": pwd.get("email_address_pattern", ""),
        },
    })


@router.get("/accounts/{account_id}/blocked-users")
async def blocked_users(request: Request, account: AccountId):
    pool = request.app.state.panel.pool
    res = await pool.call(account, td("getBlockedMessageSenders", block_list=td("blockListMain"), offset=0, limit=100))
    uids = []
    for row in res.get("senders", []):
        uid = row.get("user_id") or (row.get("sender_id") or {}).get("user_id")
        if isinstance(uid, int):
            uids.append(uid)
    users = await asyncio.gather(*(pool.call(account, td("getUser", user_id=uid)) for uid in uids),
                                 return_exceptions=True)
    items: list[dict] = []
    for uid, user in zip(uids, users):
        if isinstance(user, dict):
            name = " ".join(part for part in (user.get("first_name"), user.get("last_name")) if part) or f"用户 {uid}"
            usernames = (user.get("usernames") or {}).get("active_usernames") or []
            photo = (user.get("profile_photo") or {}).get("small") or {}
            items.append({
                "user_id": uid,
                "name": name,
                "username": usernames[0] if usernames else None,
                "photo_file_id": photo.get("id"),
            })
        else:
            items.append({"user_id": uid, "name": f"用户 {uid}", "username": None, "photo_file_id": None})
    return {"items": safe_json(items)}


@router.get("/accounts/{account_id}/connected-websites")
async def connected_websites_list(request: Request, account: AccountId):
    pool = request.app.state.panel.pool
    res = await pool.call(account, td("getConnectedWebsites"))
    items = [
        {
            "id": str(site.get("id", "")),
            "domain_name": site.get("domain_name") or "未知网站",
            "browser": site.get("browser", ""),
            "platform": site.get("platform", ""),
            "ip_address": site.get("ip_address", ""),
            "location": site.get("location", ""),
            "last_active_date": site.get("last_active_date", 0),
        }
        for site in res.get("websites", [])
    ]
    return {"items": safe_json(items)}


def _user_status_label(status: dict | None) -> str:
    kind = (status or {}).get("@type")
    if kind == "userStatusOnline":
        return "在线"
    if kind == "userStatusRecently":
        return "近期上线"
    if kind == "userStatusLastWeek":
        return "一周内上线"
    if kind == "userStatusLastMonth":
        return "一月内上线"
    if kind == "userStatusOffline" and isinstance((status or {}).get("was_online"), int):
        return "离线"
    return ""


@router.get("/accounts/{account_id}/users/{user_id}/info")
async def sender_info(request: Request, account: AccountId, user_id: int):
    pool = request.app.state.panel.pool
    user = await pool.call(account, td("getUser", user_id=user_id))
    try:
        full = await pool.call(account, td("getUserFullInfo", user_id=user_id))
    except HTTPException:
        full = {}
    photo = user.get("profile_photo") or {}
    names = (user.get("usernames") or {}).get("active_usernames") or []
    return {
        "username": names[0] if names else None,
        "description": (full.get("bio") or {}).get("text", ""),
        "status_text": "机器人" if (user.get("type") or {}).get("@type") == "userTypeBot" else _user_status_label(user.get("status")),
        "photo_file_id": (photo.get("big") or photo.get("small") or {}).get("id"),
    }


@router.get("/accounts/{account_id}/chats/{chat_id}/info")
async def get_chat_info(request: Request, account: AccountId, chat_id: int):
    pool = request.app.state.panel.pool
    chat = await pool.call(account, td("getChat", chat_id=chat_id))
    chat_type = chat.get("type") or {}
    kind = chat_type.get("@type", "")
    settings = chat.get("notification_settings") or {}
    mute_for = int(settings.get("mute_for") or 0)
    photo = (chat.get("photo") or {}).get("big") or (chat.get("photo") or {}).get("small") or {}
    info: dict = {
        "id": chat.get("id", chat_id),
        "title": chat.get("title", ""),
        "kind": kind,
        "is_channel": bool(chat_type.get("is_channel")),
        "view_as_topics": bool(chat.get("view_as_topics")),
        "muted": mute_for > 0,
        "mute_for": mute_for,
        "photo_file_id": photo.get("id"),
        "username": None,
        "description": "",
        "member_count": None,
        "status_text": "",
        "invite_link": None,
        "phone_number": None,
        "is_bot": False,
        "is_verified": False,
        "user_id": None,
        "is_member": True,
        "message_auto_delete_time": int(chat.get("message_auto_delete_time") or 0),
    }
    if kind in {"chatTypePrivate", "chatTypeSecret", "chatTypeSecretChat"} and chat_type.get("user_id"):
        user_id = chat_type["user_id"]
        info["user_id"] = user_id
        user, full = await asyncio.gather(
            pool.call(account, td("getUser", user_id=user_id)),
            pool.call(account, td("getUserFullInfo", user_id=user_id)),
            return_exceptions=True,
        )
        if isinstance(user, dict):
            usernames = (user.get("usernames") or {}).get("active_usernames") or []
            info["username"] = usernames[0] if usernames else None
            info["phone_number"] = user.get("phone_number") or None
            user_type = (user.get("type") or {}).get("@type")
            info["is_bot"] = user_type == "userTypeBot"
            info["is_verified"] = bool((user.get("verification_status") or {}).get("is_verified") or user.get("is_verified"))
            info["status_text"] = "机器人" if info["is_bot"] else _user_status_label(user.get("status"))
        if isinstance(full, dict):
            info["description"] = (full.get("bio") or {}).get("text", "")
    elif kind == "chatTypeSupergroup" and chat_type.get("supergroup_id"):
        sg_id = chat_type["supergroup_id"]
        sg, full = await asyncio.gather(
            pool.call(account, td("getSupergroup", supergroup_id=sg_id)),
            pool.call(account, td("getSupergroupFullInfo", supergroup_id=sg_id)),
            return_exceptions=True,
        )
        if isinstance(sg, dict):
            usernames = (sg.get("usernames") or {}).get("active_usernames") or []
            info["username"] = usernames[0] if usernames else None
            info["member_count"] = sg.get("member_count")
            info["is_forum"] = bool(sg.get("is_forum"))
            info["is_verified"] = bool((sg.get("verification_status") or {}).get("is_verified") or sg.get("is_verified"))
            sg_status = (sg.get("status") or {}).get("@type", "")
            if sg_status in {"chatMemberStatusLeft", "chatMemberStatusBanned"}:
                info["is_member"] = False
        if isinstance(full, dict):
            info["description"] = full.get("description", "")
            if full.get("member_count") is not None:
                info["member_count"] = full.get("member_count")
            info["invite_link"] = (full.get("invite_link") or {}).get("invite_link")
    elif kind == "chatTypeBasicGroup" and chat_type.get("basic_group_id"):
        bg_id = chat_type["basic_group_id"]
        bg, full = await asyncio.gather(
            pool.call(account, td("getBasicGroup", basic_group_id=bg_id)),
            pool.call(account, td("getBasicGroupFullInfo", basic_group_id=bg_id)),
            return_exceptions=True,
        )
        if isinstance(bg, dict):
            info["member_count"] = bg.get("member_count")
            bg_status = (bg.get("status") or {}).get("@type", "")
            if bg_status in {"chatMemberStatusLeft", "chatMemberStatusBanned"}:
                info["is_member"] = False
        if isinstance(full, dict):
            info["description"] = full.get("description", "")
            info["invite_link"] = (full.get("invite_link") or {}).get("invite_link")
    return safe_json(info)


class ChatMute(Input):
    muted: bool


@router.put("/accounts/{account_id}/chats/{chat_id}/mute")
async def mute_chat(request: Request, account: AccountId, chat_id: int, body: ChatMute):
    pool = request.app.state.panel.pool
    chat = await pool.call(account, td("getChat", chat_id=chat_id))
    current = dict(chat.get("notification_settings") or {})
    current.pop("@type", None)
    mute_for = 2147483647 if body.muted else 0
    settings = td("chatNotificationSettings", **{
        "use_default_mute_for": False,
        "mute_for": mute_for,
        "use_default_sound": current.get("use_default_sound", True),
        "sound_id": str(current.get("sound_id", "0")),
        "use_default_show_preview": current.get("use_default_show_preview", True),
        "show_preview": current.get("show_preview", True),
        "use_default_mute_stories": current.get("use_default_mute_stories", True),
        "mute_stories": current.get("mute_stories", False),
        "use_default_story_sound": current.get("use_default_story_sound", True),
        "story_sound_id": str(current.get("story_sound_id", "0")),
        "use_default_show_story_poster": current.get("use_default_show_story_poster", True),
        "show_story_poster": current.get("show_story_poster", True),
        "use_default_disable_pinned_message_notifications": current.get("use_default_disable_pinned_message_notifications", True),
        "disable_pinned_message_notifications": current.get("disable_pinned_message_notifications", False),
        "use_default_disable_mention_notifications": current.get("use_default_disable_mention_notifications", True),
        "disable_mention_notifications": current.get("disable_mention_notifications", False),
    })
    await pool.call(account, td("setChatNotificationSettings", chat_id=chat_id, notification_settings=settings))
    return {"muted": body.muted, "mute_for": mute_for}


SHARED_MEDIA_FILTERS = {
    "media": "searchMessagesFilterPhotoAndVideo",
    "files": "searchMessagesFilterDocument",
    "links": "searchMessagesFilterUrl",
    "voice": "searchMessagesFilterVoiceNote",
}


@router.get("/accounts/{account_id}/chats/{chat_id}/shared-media")
async def shared_media(
    request: Request, account: AccountId, chat_id: int,
    kind: Literal["media", "files", "links", "voice"] = "media",
    before: int = 0, limit: int = Query(24, ge=1, le=50),
):
    pool = request.app.state.panel.pool
    result = await pool.call(account, td(
        "searchChatMessages", chat_id=chat_id, query="", from_message_id=before, offset=0, limit=limit + 1,
        filter=td(SHARED_MEDIA_FILTERS[kind]),
    ))
    items = [item for item in result.get("messages", []) if item["id"] != before][:limit]
    return {"items": safe_json(items), "next": items[-1]["id"] if len(items) >= limit else None}


def _member_role_info(status: dict | None, admin_entry: dict | None = None) -> tuple[str, str, dict | None]:
    kind = (status or {}).get("@type", "")
    if kind == "chatMemberStatusCreator":
        return "creator", (status or {}).get("custom_title", ""), None
    if kind == "chatMemberStatusAdministrator":
        rights = dict((status or {}).get("rights") or {})
        rights.pop("@type", None)
        return "administrator", (status or {}).get("custom_title", ""), rights
    if kind == "chatMemberStatusRestricted":
        return "restricted", "", None
    if kind == "chatMemberStatusBanned":
        return "banned", "", None
    if admin_entry:
        role = "creator" if admin_entry.get("is_owner") else "administrator"
        return role, admin_entry.get("custom_title", ""), None
    return "member", "", None


@router.get("/accounts/{account_id}/chats/{chat_id}/members")
async def chat_members(
    request: Request, account: AccountId, chat_id: int,
    query: str = Query("", max_length=200),
    filter: Literal["all", "admins"] = "all",
    limit: int = Query(50, ge=1, le=100),
):
    pool = request.app.state.panel.pool
    query_clean = query.strip().lstrip("@")
    admin_map: dict[int, dict] = {}
    try:
        admins_res = await pool.call(account, td("getChatAdministrators", chat_id=chat_id))
        for row in admins_res.get("administrators", []):
            uid = row.get("user_id")
            if isinstance(uid, int):
                admin_map[uid] = row
    except HTTPException:
        pass

    raw_members: list[dict] = []
    if filter == "admins":
        try:
            res = await pool.call(account, td(
                "searchChatMembers", chat_id=chat_id, query=query_clean, limit=limit,
                filter=td("chatMembersFilterAdministrators"),
            ))
            raw_members = res.get("members", [])
        except HTTPException:
            raw_members = []
        if not raw_members and admin_map:
            raw_members = [{"member_id": {"@type": "messageSenderUser", "user_id": uid}} for uid in admin_map]
    else:
        try:
            res = await pool.call(account, td(
                "searchChatMembers", chat_id=chat_id, query=query_clean, limit=limit,
                filter=td("chatMembersFilterMembers"),
            ))
            raw_members = res.get("members", [])
        except HTTPException:
            raw_members = []
        if not raw_members and admin_map and not query_clean:
            raw_members = [{"member_id": {"@type": "messageSenderUser", "user_id": uid}} for uid in admin_map]

    entries: list[tuple[int, dict | None]] = []
    seen_ids: set[int] = set()
    for row in raw_members:
        uid = row.get("user_id") or (row.get("member_id") or {}).get("user_id")
        if isinstance(uid, int) and uid not in seen_ids:
            seen_ids.add(uid)
            entries.append((uid, row.get("status")))
    if filter == "all" and not query_clean:
        for uid in admin_map:
            if uid not in seen_ids:
                seen_ids.add(uid)
                entries.append((uid, None))

    users = await asyncio.gather(*(pool.call(account, td("getUser", user_id=uid)) for uid, _ in entries[:limit]),
                                 return_exceptions=True)
    role_rank = {"creator": 0, "administrator": 1, "member": 2, "restricted": 3, "banned": 4}
    items: list[dict] = []
    for (uid, status), user in zip(entries[:limit], users):
        role, custom_title, rights = _member_role_info(status, admin_map.get(uid))
        if isinstance(user, dict):
            name = " ".join(part for part in (user.get("first_name"), user.get("last_name")) if part) or "Telegram 用户"
            usernames = (user.get("usernames") or {}).get("active_usernames") or []
            username = usernames[0] if usernames else None
            photo = (user.get("profile_photo") or {}).get("small") or {}
            is_bot = (user.get("type") or {}).get("@type") == "userTypeBot"
            status_text = "机器人" if is_bot else _user_status_label(user.get("status"))
        else:
            name, username, photo, is_bot, status_text = f"用户 {uid}", None, {}, False, ""
        if query_clean and filter == "admins":
            q = query_clean.casefold()
            if q not in name.casefold() and (not username or q not in username.casefold()):
                continue
        items.append({
            "user_id": uid,
            "name": name,
            "username": username,
            "photo_file_id": photo.get("id"),
            "is_bot": is_bot,
            "status_text": status_text,
            "role": role,
            "custom_title": custom_title,
            "rights": rights,
        })
    items.sort(key=lambda item: (role_rank.get(item["role"], 9), item["name"].casefold()))
    return {"items": safe_json(items)}


@router.get("/accounts/{account_id}/chats/{chat_id}/join-requests")
async def chat_join_requests(
    request: Request, account: AccountId, chat_id: int,
    query: str = Query("", max_length=200),
    invite_link: str = Query("", max_length=1024),
):
    pool = request.app.state.panel.pool
    res = await pool.call(account, td(
        "getChatJoinRequests", chat_id=chat_id, invite_link=invite_link.strip(), query=query.strip(), limit=50,
    ))
    rows = res.get("requests", [])
    uids = [row.get("user_id") for row in rows if isinstance(row.get("user_id"), int)]
    users = await asyncio.gather(*(pool.call(account, td("getUser", user_id=uid)) for uid in uids),
                                 return_exceptions=True)
    user_map = {uid: user for uid, user in zip(uids, users) if isinstance(user, dict)}
    items: list[dict] = []
    for row in rows:
        uid = row.get("user_id")
        if not isinstance(uid, int):
            continue
        user = user_map.get(uid) or {}
        name = " ".join(part for part in (user.get("first_name"), user.get("last_name")) if part) or f"用户 {uid}"
        usernames = (user.get("usernames") or {}).get("active_usernames") or []
        photo = (user.get("profile_photo") or {}).get("small") or {}
        items.append({
            "user_id": uid,
            "name": name,
            "username": usernames[0] if usernames else None,
            "photo_file_id": photo.get("id"),
            "bio": row.get("bio", ""),
            "date": row.get("date", 0),
        })
    return {"items": safe_json(items)}


@router.get("/accounts/{account_id}/inline-query")
async def inline_query_lookup(
    request: Request, account: AccountId,
    bot: str = Query(min_length=2, max_length=64),
    chat_id: int = Query(...),
    query: str = Query("", max_length=256),
    offset: str = Query("", max_length=256),
):
    pool = request.app.state.panel.pool
    username = bot.strip().lstrip("@")
    try:
        bot_chat = await pool.call(account, td("searchPublicChat", username=username))
    except HTTPException:
        return {"available": False, "results": [], "next_offset": ""}
    chat_type = (bot_chat or {}).get("type") or {}
    bot_user_id = chat_type.get("user_id") if chat_type.get("@type") == "chatTypePrivate" else None
    if not isinstance(bot_user_id, int):
        return {"available": False, "results": [], "next_offset": ""}
    try:
        user = await pool.call(account, td("getUser", user_id=bot_user_id))
    except HTTPException:
        return {"available": False, "results": [], "next_offset": ""}
    user_type = (user or {}).get("type") or {}
    if user_type.get("@type") != "userTypeBot" or not user_type.get("is_inline"):
        return {"available": False, "results": [], "next_offset": ""}
    res = await pool.call(account, td(
        "getInlineQueryResults", bot_user_id=bot_user_id, chat_id=chat_id, query=query, offset=offset,
    ))
    return safe_json({
        "available": True,
        "bot_user_id": bot_user_id,
        "inline_query_id": str(res.get("inline_query_id", "")),
        "results": res.get("results", []),
        "next_offset": res.get("next_offset", ""),
    })


@router.get("/accounts/{account_id}/search")
async def global_search(request: Request, account: AccountId, query: str = Query(min_length=1, max_length=200),
                        offset: str = Query("", max_length=2000)):
    pool = request.app.state.panel.pool
    result = await pool.call(
        account, td("searchMessages", query=query, offset=offset, limit=50, min_date=0, max_date=0),
    )
    identifiers = dict.fromkeys(message["chat_id"] for message in result.get("messages", []))
    records = await asyncio.gather(*(pool.call(account, td("getChat", chat_id=ident)) for ident in identifiers),
                                   return_exceptions=True)
    titles = {chat["id"]: chat["title"] for chat in records if isinstance(chat, dict) and chat.get("title")}
    return safe_json({**result, "chat_titles": titles})


async def _resolve_senders(pool, account: str, items: list[dict]) -> dict[str, dict]:
    user_ids: list[int] = []
    chat_ids: list[int] = []
    seen_users: set[int] = set()
    seen_chats: set[int] = set()
    for item in items:
        sender = item.get("sender_id") or {}
        if sender.get("@type") == "messageSenderUser" and isinstance(sender.get("user_id"), int):
            uid = sender["user_id"]
            if uid not in seen_users and len(user_ids) < 40:
                seen_users.add(uid)
                user_ids.append(uid)
        elif sender.get("@type") == "messageSenderChat" and isinstance(sender.get("chat_id"), int):
            cid = sender["chat_id"]
            if cid not in seen_chats and len(chat_ids) < 20:
                seen_chats.add(cid)
                chat_ids.append(cid)
    return await _sender_details(pool, account, user_ids, chat_ids)


class MissingSenders(Input):
    user_ids: list[int] = Field(max_length=40)
    chat_ids: list[int] = Field(max_length=20)


@router.post("/accounts/{account_id}/senders")
async def missing_senders(request: Request, account: AccountId, body: MissingSenders):
    return await _sender_details(request.app.state.panel.pool, account, body.user_ids, body.chat_ids)


async def _sender_details(pool, account: str, user_ids: list[int], chat_ids: list[int]) -> dict[str, dict]:
    users, chats_res = await asyncio.gather(
        asyncio.gather(*(pool.call(account, td("getUser", user_id=uid)) for uid in user_ids), return_exceptions=True),
        asyncio.gather(*(pool.call(account, td("getChat", chat_id=cid)) for cid in chat_ids), return_exceptions=True),
    )
    senders: dict[str, dict] = {}
    for uid, record in zip(user_ids, users):
        if isinstance(record, dict):
            name = " ".join(part for part in (record.get("first_name"), record.get("last_name")) if part) or "Telegram 用户"
            photo = (record.get("profile_photo") or {}).get("small") or {}
            senders[f"u:{uid}"] = {"name": name, "photo_id": photo.get("id")}
    for cid, record in zip(chat_ids, chats_res):
        if isinstance(record, dict):
            photo = (record.get("photo") or {}).get("small") or {}
            senders[f"c:{cid}"] = {"name": record.get("title") or "Telegram 对话", "photo_id": photo.get("id")}
    return senders


@router.get("/accounts/{account_id}/chats/{chat_id}/history")
async def history(
    request: Request, account: AccountId, chat_id: int,
    before: int = 0, query: str = Query("", max_length=200), forum_topic: int | None = None,
    around: int | None = Query(None, gt=0, lt=2**53),
):
    pool = request.app.state.panel.pool
    items: list[dict] = []
    exhausted = False
    if around:
        if query or forum_topic:
            body = td("searchChatMessages", chat_id=chat_id, topic_id=topic(forum_topic), query=query,
                      from_message_id=around, offset=-20, limit=51)
        else:
            body = td("getChatHistory", chat_id=chat_id, from_message_id=around, offset=-20, limit=51, only_local=False)
        res = await pool.call(account, body)
        items = [item for item in res.get("messages", []) if item["id"] != before]
        if items and len(items) < 15 and not query and not forum_topic:
            seen = {m["id"] for m in items}
            more = await pool.call(account, td(
                "getChatHistory", chat_id=chat_id, from_message_id=items[-1]["id"], offset=0, limit=40, only_local=False,
            ))
            items.extend(m for m in more.get("messages", []) if m["id"] not in seen)
    elif query:
        res = await pool.call(account, td(
            "searchChatMessages", chat_id=chat_id, topic_id=topic(forum_topic), query=query,
            from_message_id=before, offset=0, limit=51,
        ))
        items = [item for item in res.get("messages", []) if item["id"] != before]
        if not items:
            exhausted = True
    else:
        cursor = before
        seen = {before} if before else set()
        cold_retried = False
        for _ in range(6):
            if forum_topic:
                body = td("searchChatMessages", chat_id=chat_id, topic_id=topic(forum_topic), query="",
                          from_message_id=cursor, offset=0, limit=50)
            else:
                body = td("getChatHistory", chat_id=chat_id, from_message_id=cursor, offset=0, limit=50, only_local=False)
            res = await pool.call(account, body)
            raw = res.get("messages", [])
            new_items = [item for item in raw if item["id"] not in seen]
            if not new_items:
                if cursor == 0 and not items and not forum_topic and not cold_retried:
                    cold_retried = True
                    chat_obj = await pool.call(account, td("getChat", chat_id=chat_id))
                    last_msg = chat_obj.get("last_message") if isinstance(chat_obj, dict) else None
                    last_id = last_msg.get("id") if isinstance(last_msg, dict) else None
                    if last_id:
                        retry_res = await pool.call(account, td(
                            "getChatHistory", chat_id=chat_id, from_message_id=last_id, offset=-1, limit=50, only_local=False,
                        ))
                        new_items = [item for item in retry_res.get("messages", []) if item["id"] not in seen]
                        if not new_items and last_id not in seen:
                            new_items = [last_msg]
                if not new_items:
                    exhausted = True
                    break
            items.extend(new_items)
            seen.update(item["id"] for item in new_items)
            cursor = new_items[-1]["id"]
            if len(items) >= 35:
                break
    senders = await _resolve_senders(pool, account, items)
    next_id = None if exhausted or not items else items[-1]["id"]
    return {"items": safe_json(items), "next": next_id, "senders": safe_json(senders)}


@router.get("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}")
async def get_chat_message(request: Request, account: AccountId, chat_id: int, message_id: int):
    result = await request.app.state.panel.pool.call(account, td("getMessage", chat_id=chat_id, message_id=message_id))
    if result.get("id") != message_id:
        raise HTTPException(404, "找不到原消息")
    return safe_json(result)


class ChatPin(Input):
    pinned: bool
    archived: bool = False
    folder: int | None = Field(None, gt=0)


@router.put("/accounts/{account_id}/chats/{chat_id}/pinned")
async def pin_chat(request: Request, account: AccountId, chat_id: int, body: ChatPin):
    listing = td("chatListFolder", chat_folder_id=body.folder) if body.folder else td(
        "chatListArchive" if body.archived else "chatListMain",
    )
    return await request.app.state.panel.pool.call(
        account, td("toggleChatIsPinned", chat_id=chat_id, chat_list=listing, is_pinned=body.pinned),
    )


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
    question: str = Field(min_length=1, max_length=255)
    options: list[str] = Field(min_length=2, max_length=12)
    anonymous: bool = True
    multiple: bool = False
    correct_option: int | None = Field(default=None, ge=0, lt=12)
    explanation: str = Field(default="", max_length=200)
    forum_topic: int | None = Field(default=None, gt=0, le=2**31 - 1)
    shuffle: bool = False
    hide_results: bool = False
    operation_id: uuid.UUID


@router.post("/accounts/{account_id}/chats/{chat_id}/poll")
async def post_poll(request: Request, account: AccountId, chat_id: int, body: PollDraft):
    options = [value.strip() for value in body.options]
    if not body.question.strip() or any(not value or len(value) > 100 for value in options):
        raise HTTPException(422, "请填写投票问题和有效选项")
    quiz = body.correct_option is not None
    if quiz and (body.correct_option >= len(options) or body.multiple or body.explanation.count("\n") > 2):
        raise HTTPException(422, "请选择题目中的一个正确选项，解析最多三行")
    kind = (td("inputPollTypeQuiz", correct_option_ids=[body.correct_option], explanation=formatted(body.explanation))
            if quiz else td("inputPollTypeRegular", allow_adding_options=False))
    content = td(
        "inputMessagePoll", question=formatted(body.question.strip()), options=[td("inputPollOption", text=formatted(value)) for value in options],
        type=kind, is_anonymous=body.anonymous, allows_multiple_answers=body.multiple, allows_revoting=not quiz,
        shuffle_options=body.shuffle, hide_results_until_closes=body.hide_results and not quiz,
    )
    return await deduplicate_message(
        request.app.state.panel, account, chat_id, str(body.operation_id),
        td("sendMessage", chat_id=chat_id, topic_id=topic(body.forum_topic), input_message_content=content),
    )


class Vote(Input):
    option_ids: list[Annotated[int, Field(ge=0, le=2**31 - 1)]] = Field(max_length=100)


@router.post("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/vote")
async def vote(request: Request, account: AccountId, chat_id: int, message_id: int, body: Vote):
    return await request.app.state.panel.pool.call(
        account, td("setPollAnswer", chat_id=chat_id, message_id=message_id, option_ids=sorted(set(body.option_ids))),
    )


@router.post("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/stop-poll")
async def stop_poll(request: Request, account: AccountId, chat_id: int, message_id: int):
    return await request.app.state.panel.pool.call(account, td("stopPoll", chat_id=chat_id, message_id=message_id))


class MessageDraft(Input):
    text: str = Field(default="", max_length=4096)
    format: Literal["plain", "markdown"] = "plain"
    operation_id: uuid.UUID
    reply_id: int | None = None
    reply_quote: str | None = Field(default=None, max_length=1024)
    upload_id: uuid.UUID | None = None
    media: Literal["document", "photo", "audio", "video", "voice"] = "document"
    send_at: int | None = None
    forum_topic: int | None = None
    silent: bool = False
    preserve_draft: bool = False
    clip_start: float = Field(default=0, ge=0, le=86400)
    clip_end: float | None = Field(default=None, gt=0, le=86400)


def local_file(path: str) -> dict:
    return td("inputFileLocal", path=path)


def message_content(body: MessageDraft, upload: dict | None, caption: dict) -> dict:
    if not upload:
        return text_message(body.text, caption, clear_draft=not body.preserve_draft)
    media = body.media
    file = local_file(upload["path"])
    if media == "document":
        return td("inputMessageDocument", document=td("inputDocument", document=file), caption=caption)
    if media == "photo":
        return td("inputMessagePhoto", photo=td("inputPhoto", photo=file), caption=caption)
    if media == "video":
        return td("inputMessageVideo", video=td("inputVideo", video=file, duration=upload.get("duration", 0), supports_streaming=True), caption=caption)
    if media == "voice":
        return td("inputMessageVoiceNote", voice_note=td("inputVoiceNote", voice_note=file, duration=upload.get("duration", 0)), caption=caption)
    return td("inputMessageAudio", audio=td("inputAudio", audio=file, duration=upload.get("duration", 0)), caption=caption)


async def deduplicate_message(panel, account: str, chat_id: int, operation: str, payload: dict) -> dict:
    await panel.pool.require(account)
    existing = panel.store.begin_operation(account, operation, "message")
    if existing:
        if existing["kind"] == "message" and existing["reference"]:
            chat, message = (int(part) for part in existing["reference"].split(":"))
            if chat != chat_id:
                raise HTTPException(409, "该提交属于另一对话")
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
    needs_edit = bool(body.clip_start or body.clip_end is not None or (upload and body.media == "voice"))
    if needs_edit:
        if not upload or body.media not in {"voice", "audio", "video"}:
            raise HTTPException(422, "请为音频或视频设置截取范围")
        if body.clip_end is not None and body.clip_end <= body.clip_start:
            raise HTTPException(422, "结束时间必须大于开始时间")
        edit = MediaEdit(mode=body.media, start=body.clip_start, end=body.clip_end)
        await panel.pool.require(account)
        panel.pool.busy[account] = panel.pool.busy.get(account, 0) + 1
        try:
            upload = {**upload, **await panel.runtime.prepare(account, upload["path"], edit)}
        finally:
            panel.pool.busy[account] -= 1
    if body.send_at is not None and body.send_at <= time.time():
        raise HTTPException(422, "发送时间必须晚于当前时间")
    options = td("messageSendOptions", disable_notification=body.silent)
    if body.send_at:
        options["scheduling_state"] = td("messageSchedulingStateSendAtDate", send_date=body.send_at)
    reply = td("inputMessageReplyToMessage", message_id=body.reply_id) if body.reply_id else None
    if reply and body.reply_quote:
        reply["quote"] = td("inputTextQuote", text=formatted(body.reply_quote), position=0)
    rich = await format_message(panel.pool, account, body.text, body.format)
    result = await deduplicate_message(
        panel, account, chat_id, str(body.operation_id),
        td("sendMessage", chat_id=chat_id, topic_id=topic(body.forum_topic), reply_to=reply, options=options,
           input_message_content=message_content(body, upload, rich)),
    )
    return result


class EditMessage(Input):
    text: str = Field(max_length=4096)
    format: Literal["plain", "markdown"] = "plain"
    caption: bool = False
    caption_above: bool = False


@router.patch("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}")
async def edit_message(request: Request, account: AccountId, chat_id: int, message_id: int, body: EditMessage):
    pool = request.app.state.panel.pool
    rich = await format_message(pool, account, body.text, body.format)
    if body.caption:
        return safe_json(await pool.call(account, td(
            "editMessageCaption", chat_id=chat_id, message_id=message_id, caption=rich, show_caption_above_media=body.caption_above,
        )))
    if not body.text.strip():
        raise HTTPException(422, "请填写消息")
    return safe_json(await pool.call(account, td(
        "editMessageText", chat_id=chat_id, message_id=message_id, input_message_content=text_message(body.text, rich, clear_draft=False),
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


class SponsoredEvent(Input):
    action: Literal["view", "click"]


@router.post("/accounts/{account_id}/chats/{chat_id}/sponsored/{message_id}/event")
async def sponsored_event(request: Request, account: AccountId, chat_id: int, message_id: int, body: SponsoredEvent):
    command = (
        td("viewMessages", chat_id=chat_id, message_ids=[message_id], source=td("messageSourceChatHistory"), force_read=True)
        if body.action == "view" else
        td("clickChatSponsoredMessage", chat_id=chat_id, message_id=message_id, is_media_click=False, from_fullscreen=False)
    )
    return await request.app.state.panel.pool.call(account, command)


def record_upload(panel, account: str, identity: str, result: dict) -> dict:
    for key, data in list(panel.uploads.items()):
        if data["created"] + 3600 < time.monotonic():
            panel.uploads.pop(key)
    if result["complete"]:
        panel.uploads[(account, identity)] = {**result, "created": time.monotonic()}
    return {"id": identity, "size": result["size"], "filename": result.get("filename"), "complete": result["complete"]}


@router.get("/accounts/{account_id}/uploads/{upload_id}")
async def upload_status(request: Request, account: AccountId, upload_id: uuid.UUID):
    panel = request.app.state.panel
    await panel.pool.require(account)
    return record_upload(panel, account, str(upload_id), await panel.runtime.upload_state(account, str(upload_id)))


@router.put("/accounts/{account_id}/uploads/{upload_id}")
async def upload_file(request: Request, account: AccountId, upload_id: uuid.UUID, offset: int | None = None, total: int | None = None):
    panel = request.app.state.panel
    await panel.pool.require(account)
    content_length = request.headers.get("content-length")
    if content_length and int(content_length) > panel.settings.upload_limit:
        raise HTTPException(413, "文件超出上传上限")
    filename = request.headers.get("x-filename", "upload")
    panel.pool.busy[account] = panel.pool.busy.get(account, 0) + 1
    try:
        result = await panel.runtime.upload(account, str(upload_id), filename, request.stream(), offset, total)
    finally:
        panel.pool.busy[account] -= 1
    return record_upload(panel, account, str(upload_id), result)


@router.get("/accounts/{account_id}/files/{file_id}")
async def file(request: Request, account: AccountId, file_id: int, inline: bool = False):
    panel = request.app.state.panel
    await panel.pool.require(account)
    if panel.settings.mode == "demo":
        demo_file = panel.runtime.cached_file(account, file_id)
        if not demo_file or not demo_file.is_file():
            raise HTTPException(404, "此演示文件不存在")
        return file_response(demo_file, inline)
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
    forum_topic: int | None = None
    values: dict = Field(default_factory=dict)
    confirmed: bool = False


@router.post("/accounts/{account_id}/actions/{action_id}")
async def perform_action(request: Request, account: AccountId, action_id: str, body: PerformAction):
    action = ACTIONS.get(action_id)
    if not action:
        raise HTTPException(404, "操作不存在")
    if action.confirm and not body.confirmed:
        raise HTTPException(409, "请确认执行此操作")
    pool = request.app.state.panel.pool
    values = dict(body.values)
    if action_id == "stars" and not values.get("user_id"):
        values["user_id"] = (await pool.call(account, td("getMe")))["id"]
    command = action.request(values, body.chat_id)
    if action_id in {"password", "recovery_email"}:
        changing_password = action_id == "password"
        new_value = command["new_password" if changing_password else "new_recovery_email_address"]
        if not new_value and values.get("remove") is not True:
            raise HTTPException(422, "请明确确认移除操作")
        current = command["old_password" if changing_password else "password"]
        if not current and (not changing_password or not new_value):
            raise HTTPException(422, "请输入当前两步验证密码")
    if action_id == "folder_edit":
        original = await pool.call(account, td("getChatFolder", chat_folder_id=command["chat_folder_id"]))
        changed = command["folder"]
        if changed["name"]["text"]["text"] == (original.get("name") or {}).get("text", {}).get("text"):
            changed["name"] = original["name"]
        if "included_chat_ids" in values:
            pinned = set(original.get("pinned_chat_ids", []))
            changed["included_chat_ids"] = [ident for ident in changed.get("included_chat_ids", []) if ident not in pinned]
        command["folder"] = {**original, **changed}
    if action_id == "send_inline":
        command["topic_id"] = topic(body.forum_topic)
    result = await pool.call(account, command)
    if action_id == "inline_query" and result.get("inline_query_id") is not None:
        result = {**result, "inline_query_id": str(result["inline_query_id"])}
    return safe_json(result)


class StoryDraft(Input):
    upload_id: uuid.UUID
    music_upload_id: uuid.UUID | None = None
    operation_id: uuid.UUID | None = None
    caption: str = Field(default="", max_length=1024)
    kind: Literal["photo", "video"] = "photo"
    audience: Literal["everyone", "close_friends", "contacts"] = "contacts"
    target_chat_id: int | None = None
    duration: float = Field(default=0, ge=0, le=300)
    protect: bool = False


@router.post("/accounts/{account_id}/stories")
async def post_story(request: Request, account: AccountId, body: StoryDraft):
    panel = request.app.state.panel
    upload = panel.uploads.get((account, str(body.upload_id)))
    if not upload:
        raise HTTPException(404, "故事媒体已过期")
    music = panel.uploads.get((account, str(body.music_upload_id))) if body.music_upload_id else None
    if body.music_upload_id and not music:
        raise HTTPException(404, "故事配乐已过期")
    user = await panel.pool.call(account, td("getMe"))
    story_media = local_file(upload["path"])
    content = td("inputStoryContentPhoto", photo=story_media, added_sticker_file_ids=[]) if body.kind == "photo" else td(
        "inputStoryContentVideo", video=story_media, added_sticker_file_ids=[], duration=body.duration, cover_frame_timestamp=0,
    )
    audiences = {"everyone": "Everyone", "close_friends": "CloseFriends", "contacts": "Contacts"}
    privacy = td(f"storyPrivacySettings{audiences[body.audience]}")
    command = td(
        "postStory", chat_id=body.target_chat_id or user["id"], content=content, caption=formatted(body.caption),
        music=td("inputAudio", audio=local_file(music["path"])) if music else None,
        privacy_settings=privacy, active_period=86400, album_ids=[], is_posted_to_chat_page=True, protect_content=body.protect,
    )
    operation = str(body.operation_id) if body.operation_id else None
    if operation and (previous := panel.store.begin_operation(account, operation, "story")):
        if previous["kind"] == "story" and previous["reference"]:
            poster, identity = (int(part) for part in previous["reference"].split(":"))
            return safe_json(await panel.pool.call(account, td("getStory", story_poster_chat_id=poster, story_id=identity, only_local=False)))
        raise HTTPException(409, "故事已提交或结果尚未确认，请先核对故事列表")
    try:
        result = await panel.pool.call(account, command)
    except HTTPException as error:
        if operation:
            panel.store.finish_operation(account, operation, "unknown" if error.status_code >= 500 else "rejected")
        raise
    if operation:
        panel.store.finish_operation(account, operation, "submitted", f"{result['poster_chat_id']}:{result['id']}")
    return safe_json(result)


@router.get("/accounts/{account_id}/stories")
async def story_list(request: Request, account: AccountId, poster_id: int | None = None,
                     list_type: Literal["active", "profile", "archive"] = "active", before: int = 0):
    pool = request.app.state.panel.pool
    poster = poster_id or (await pool.call(account, td("getMe")))["id"]
    if list_type == "active":
        result = await pool.call(account, td("getChatActiveStories", chat_id=poster))
        return {"poster_id": poster, "items": safe_json(result.get("stories", [])), "next": 0}
    method = "getChatPostedToChatPageStories" if list_type == "profile" else "getChatArchivedStories"
    result = await pool.call(account, td(method, chat_id=poster, from_story_id=before, limit=25))
    items = [{"story_id": item["id"], "date": item["date"]} for item in result.get("stories", []) if item["id"] != before]
    more = bool(items) and len(items) < result.get("total_count", 0)
    return {"poster_id": poster, "items": items, "next": items[-1]["story_id"] if more else 0}


@router.get("/accounts/{account_id}/stories/{poster_id}/{story_id}")
async def story_detail(request: Request, account: AccountId, poster_id: int, story_id: int):
    pool = request.app.state.panel.pool
    return safe_json(await pool.call(account, td("getStory", story_poster_chat_id=poster_id, story_id=story_id, only_local=False)))


class EditStory(Input):
    caption: str = Field(max_length=1024)


@router.patch("/accounts/{account_id}/stories/{poster_id}/{story_id}")
async def edit_story(request: Request, account: AccountId, poster_id: int, story_id: int, body: EditStory):
    return await request.app.state.panel.pool.call(account, td(
        "editStory", story_poster_chat_id=poster_id, story_id=story_id, caption=formatted(body.caption),
    ))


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
