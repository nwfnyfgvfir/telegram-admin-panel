import asyncio
import base64
import copy
import gzip
import json
import time
from collections import defaultdict
from itertools import count
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import tdjson
from fastapi import HTTPException

from panel.device import tdlib_device
from panel.media import MediaEdit, prepare_media
from panel.store import Store
from panel.uploads import Uploads


DEMO_EMOJI_ID = "9007199254741093"
DEMO_STICKER_ID = 79001
DEMO_GIF_ID = 79002


ACCOUNTS = [
    ("产品协作", "工作", "@product_desk", True),
    ("社区运营", "社群", "@community_desk", True),
    ("个人收藏", "个人", "@reading_notes", False),
    ("设计项目", "工作", "@design_workspace", False),
    ("活动对接", "社群", "@events_contact", False),
    ("资料归档", "个人", "@file_archive", False),
]
CHAT_FIXTURES = [
    (201, "产品协作小组", "明天把整理好的页面截图发到群里吧。", 3, "chatTypeSupergroup"),
    (202, "陈雨", "收到，我下午确认一下。", 0, "chatTypePrivate"),
    (203, "收藏夹", "界面设计参考和项目资料", 0, "chatTypePrivate"),
    (204, "设计观察", "本周更新了三篇交互案例。", 1, "chatTypeSupergroup"),
    (205, "周楠", "我把资料放到项目文件夹了。", 0, "chatTypePrivate"),
]
DEMO_FORUM = 204
DEMO_TOPICS = {1: "常规", 101: "交互案例"}
DEMO_USERS = {
    202: ("陈雨", "chen_yu", False),
    205: ("周楠", "zhou_nan", False),
    206: ("示例动图机器人", "gif_demo", True),
}


def seed(store: Store, directory) -> None:
    marker = directory / ".demo-seeded"
    if marker.exists() or store.accounts():
        return
    gateway = store.create_gateway({
        "name": "主要出口", "host": "resin.example", "port": 2260,
        "platform": "Default", "proxy_token": "demo-token",
    })
    for index, (name, group, username, pinned) in enumerate(ACCOUNTS, 5001):
        account = store.create_account(name, group, gateway["id"] if index != 5006 else None, 1000)
        store.remember_user(account["id"], {
            "id": index, "first_name": name, "usernames": {"active_usernames": [username[1:]]},
        })
        store.update_account(account["id"], {"pinned": pinned})
    marker.touch()


def message(chat: int, text: str, number: int, outgoing: bool = False) -> dict:
    return {
        "@type": "message", "id": number, "chat_id": chat, "date": int(time.time()) - 60,
        "is_outgoing": outgoing, "sender_id": {"@type": "messageSenderUser", "user_id": 202},
        "can_be_saved": True, "content": {"@type": "messageText", "text": {"text": text, "entities": []}},
    }


class DemoRuntime:
    def __init__(self, store: Store, upload_limit: int) -> None:
        tdjson.td_execute(b'{"@type":"setLogVerbosityLevel","new_verbosity_level":0}')
        self.store = store
        self.store.init_demo_drafts()
        self.directory = store.path.parent / "fixtures"
        self.upload_limit = upload_limit
        self.uploads: dict[str, Uploads] = {}
        self.files: dict[tuple[str, int], Path] = {}
        self.active: dict[str, dict] = {}
        self.messages: dict[tuple[str, int], list[dict]] = {}
        self.scheduled_messages: dict[tuple[str, int], list[dict]] = defaultdict(list)
        self.archived_chats: set[tuple[str, int]] = set()
        self.pinned_chats: set[tuple[str, int, str]] = set()
        self.unread_chats: set[tuple[str, int]] = set()
        self.muted_chats: set[tuple[str, int]] = set()
        self.chat_titles: dict[tuple[str, int], str] = {}
        self.chat_descriptions: dict[tuple[str, int], str] = {}
        self.chat_auto_delete: dict[tuple[str, int], int] = {}
        self.chat_invites: dict[tuple[str, int], str] = {}
        self.chat_member_statuses: dict[tuple[str, int], dict[int, dict]] = {}
        self.chat_pending_requests: dict[tuple[str, int], list[int]] = {}
        self.chat_topics: dict[tuple[str, int], dict[int, dict]] = {}
        self.account_bios: dict[str, str] = {}
        self.demo_contacts: dict[str, list[int]] = {}
        self.demo_privacy: dict[str, dict[str, dict]] = defaultdict(dict)
        self.demo_blocked: dict[str, list[int]] = {}
        self.demo_websites: dict[str, list[dict]] = {}
        self.demo_password: dict[str, dict] = {}
        self.demo_sessions: dict[str, list[dict]] = {}
        self.left_chats: set[tuple[str, int]] = set()
        self.demo_story_albums: dict[tuple[str, int], list[dict]] = {}
        self.created_chats: dict[tuple[str, int], tuple[str, dict]] = {}
        self.chat_folders: dict[str, dict[int, dict]] = defaultdict(dict)
        self.stories: dict[tuple[str, int], dict[int, dict]] = defaultdict(dict)
        self.updates: dict[str, list[dict]] = defaultdict(list)
        self.counter = max(chat_id for chat_id, *_ in CHAT_FIXTURES) * 10 + 3
        highest_user_id = max((int(account["telegram_id"] or 0) for account in store.accounts()), default=0)
        self.user_ids = count(highest_user_id + 1)

    def upload_directory(self, account: str) -> Uploads:
        if account not in self.uploads:
            self.uploads[account] = Uploads(self.directory / account / "uploads", self.upload_limit)
        return self.uploads[account]

    async def upload(self, account: str, upload_id: str, filename: str, stream,
                     offset: int | None = None, total: int | None = None) -> dict:
        return await self.upload_directory(account).write(upload_id, filename, stream, offset, total)

    async def upload_state(self, account: str, upload_id: str) -> dict:
        return await self.upload_directory(account).resume(upload_id)

    async def stale_uploads(self, account: str, clear: bool) -> dict:
        # Uploaded originals are also the demo's backing store for messages and stories.
        protected = {path for (owner, _), path in self.files.items() if owner == account}
        return await self.upload_directory(account).stale_files(clear, protected)

    async def prepare(self, account: str, path: str, edit: MediaEdit) -> dict:
        await self.upload_directory(account).begin_edit(path)
        return await prepare_media(self.directory / account, path, edit)

    def cached_file(self, account: str, file_id: int) -> Path | None:
        path = self.files.get((account, file_id))
        if path and not path.exists() and file_id in (DEMO_GIF_ID, DEMO_STICKER_ID):
            self.picker_media(account)
        return path

    def picker_media(self, account: str) -> tuple[dict, dict]:
        directory = self.directory / account / "media"
        directory.mkdir(parents=True, exist_ok=True)
        tgs, gif = directory / "demo-shape.tgs", directory / "demo.gif"
        if not tgs.exists():
            transform = {"o": {"a": 0, "k": 100}, "r": {"a": 0, "k": 0}, "p": {"a": 0, "k": [32, 32, 0]},
                         "a": {"a": 0, "k": [0, 0, 0]}, "s": {"a": 0, "k": [100, 100, 100]}}
            animation = {"v": "5.9.0", "fr": 30, "ip": 0, "op": 30, "w": 64, "h": 64, "assets": [], "layers": [{
                "ty": 4, "ind": 1, "ks": transform, "ip": 0, "op": 30, "st": 0, "sr": 1,
                "shapes": [{"ty": "el", "d": 1, "p": {"a": 0, "k": [0, 0]}, "s": {"a": 0, "k": [49, 49]}},
                           {"ty": "fl", "c": {"a": 0, "k": [0.20, 0.57, 0.39, 1]}, "o": {"a": 0, "k": 100}, "r": 1}],
            }]}
            tgs.write_bytes(gzip.compress(json.dumps(animation).encode()))
        if not gif.exists():
            gif.write_bytes(base64.b64decode("R0lGODlhAQABAIAAAFx0aP///yH5BAAAAAAALAAAAAABAAEAAAIBRAA7"))
        self.files[(account, DEMO_STICKER_ID)] = tgs
        self.files[(account, DEMO_GIF_ID)] = gif
        sticker = {"width": 64, "height": 64, "sticker": {"id": DEMO_STICKER_ID, "size": tgs.stat().st_size}, "emoji": "🟢",
                   "format": {"@type": "stickerFormatTgs"}, "full_type": {"custom_emoji_id": DEMO_EMOJI_ID}}
        gif_data = {"duration": 1, "width": 1, "height": 1, "animation": {"id": DEMO_GIF_ID, "size": gif.stat().st_size},
                    "mime_type": "image/gif", "file_name": "演示 GIF"}
        return sticker, gif_data

    async def start(self, account_id: str, _key: str, _token: str, device: dict[str, str]) -> dict:
        account = self.store.account(account_id)
        user = dict(
            id=int(account["telegram_id"]) if account["telegram_id"] else next(self.user_ids), first_name=account["name"],
            usernames={"active_usernames": [account["username"]]} if account["username"] else {},
        )
        self.active[account_id] = {
            "auth": {"@type": "authorizationStateReady"}, "connection": "connectionStateReady",
            "failure": None, "user": user, "device": tdlib_device(device),
            "cursor": len(self.updates[account_id]), "flood_until": 0,
        }
        if account["gateway_id"] or account.get("proxy_node_id"):
            self.active[account_id]["egress"] = {
                "status": "verified", "ip": "198.51.100.24", "checked_at": time.time(), "reason": None,
            }
        return copy.deepcopy(self.active[account_id])

    async def stop(self, account_id: str) -> None:
        self.active.pop(account_id, None)

    async def close(self) -> None:
        self.active.clear()

    async def states(self) -> dict:
        return copy.deepcopy(self.active)

    def history(self, account_id: str, chat: int) -> list[dict]:
        key = account_id, chat
        if key not in self.messages:
            item = next((fixture for fixture in CHAT_FIXTURES if fixture[0] == chat), None)
            self.messages[key] = [
                message(chat, item[2], chat * 10 + 3),
                message(chat, "好，我会把最后一版整理好。", chat * 10 + 2, True),
                message(chat, "今天的更新已经同步，等你有空再看。", chat * 10 + 1),
            ] if item else []
            if chat == 201:
                self.messages[key][1]["is_pinned"] = True
            if chat == DEMO_FORUM:
                for initial in self.messages[key]:
                    initial["topic_id"] = {"@type": "messageTopicForum", "forum_topic_id": 1}
        return self.messages[key]

    def add_update(self, account_id: str, item: dict) -> None:
        self.updates[account_id].append(item)
        self.active[account_id]["cursor"] = len(self.updates[account_id])

    async def events(self, account_id: str, after: int) -> dict:
        await asyncio.sleep(0.2)
        updates = self.updates[account_id]
        return {
            "cursor": len(updates), "reset": after > len(updates),
            "items": [{"seq": i + 1, "data": value} for i, value in enumerate(updates) if i >= after],
        }

    async def call(self, account_id: str, body: dict) -> dict:
        method = body["@type"]
        chat_id = body.get("chat_id", CHAT_FIXTURES[0][0])
        chat_key = (account_id, chat_id)
        history = self.history(account_id, chat_id)
        if method in {"getStorageStatistics", "optimizeStorage"}:
            selected = {item["@type"] for item in body.get("file_types", [])}
            items = []
            for ident, kind in ((DEMO_STICKER_ID, "fileTypeSticker"), (DEMO_GIF_ID, "fileTypeAnimation")):
                path = self.files.get((account_id, ident))
                if not path or not path.is_file() or (selected and kind not in selected):
                    continue
                items.append({"file_type": {"@type": kind}, "size": path.stat().st_size, "count": 1})
                if method == "optimizeStorage":
                    path.unlink()
            return {"by_chat": [{"by_file_type": items}], "count": len(items), "size": sum(i["size"] for i in items)}
        if method in {"parseMarkdown", "getMarkdownText"}:
            return json.loads(tdjson.td_execute(json.dumps(body).encode()))
        if method in {"getChats", "searchChats", "searchChatsOnServer", "searchPublicChats"}:
            query = body.get("query", "").casefold()
            ids = [row[0] for row in CHAT_FIXTURES
                   if query in row[1].casefold() or row[0] in DEMO_USERS and query in DEMO_USERS[row[0]][1]]
            if method == "searchPublicChats" and query and any(query in field.casefold() for field in DEMO_USERS[206][:2]):
                ids.append(206)
            if method != "searchPublicChats":
                ids.extend(ident for (owner, ident), (title, _) in self.created_chats.items()
                           if owner == account_id and ident not in ids and query in title.casefold())
            if method == "getChats":
                listing = body.get("chat_list", {}).get("@type", "chatListMain")
                archived = listing == "chatListArchive"
                ids = [identifier for identifier in ids if ((account_id, identifier) in self.archived_chats) == archived]
                ids.sort(key=lambda identifier: (account_id, identifier, listing) not in self.pinned_chats)
            ids = ids[:body.get("limit", 100)]
            return {"chat_ids": ids}
        if method == "getChat":
            item = next((row for row in CHAT_FIXTURES if row[0] == chat_id), None)
            title = item[1] if item else DEMO_USERS.get(chat_id, ("演示对话", "", False))[0]
            kind = item[4] if item else "chatTypePrivate"
            category: dict = {"@type": kind, "user_id": chat_id if chat_id in DEMO_USERS else 202}
            if kind == "chatTypeSupergroup":
                category = {"@type": kind, "supergroup_id": chat_id, "is_channel": False}
            elif kind == "chatTypeBasicGroup":
                category = {"@type": kind, "basic_group_id": chat_id}
            if chat_key in self.created_chats:
                title, category = self.created_chats[chat_key]
            if chat_key in self.chat_titles:
                title = self.chat_titles[chat_key]
            listing = "chatListArchive" if chat_key in self.archived_chats else "chatListMain"
            mute_for = 2147483647 if chat_key in self.muted_chats else 0
            return {"@type": "chat", "id": chat_id, "title": title,
                    "unread_count": item[3] if item else 0, "type": category,
                    "last_message": history[0] if history else None, "permissions": {},
                    "last_read_outbox_message_id": history[0]["id"] if history else 0,
                    "message_auto_delete_time": self.chat_auto_delete.get(chat_key, 0),
                    "notification_settings": {"mute_for": mute_for, "use_default_mute_for": False},
                    "positions": [{"list": {"@type": listing}, "is_pinned": (*chat_key, listing) in self.pinned_chats}],
                    "is_marked_as_unread": chat_key in self.unread_chats,
                    "view_as_topics": chat_id == DEMO_FORUM, "draft_message": self.store.demo_draft(account_id, chat_id, 0)}
        if method == "setChatNotificationSettings":
            settings = body.get("notification_settings") or {}
            mute_for = int(settings.get("mute_for") or 0)
            if mute_for > 0:
                self.muted_chats.add(chat_key)
            else:
                self.muted_chats.discard(chat_key)
            self.add_update(account_id, {"@type": "updateChatNotificationSettings", "chat_id": chat_id,
                                         "notification_settings": {"mute_for": mute_for, "use_default_mute_for": False}})
            return {"@type": "ok"}
        if method == "getSupergroup":
            sg_id = body["supergroup_id"]
            is_left = (account_id, sg_id) in self.left_chats or sg_id == 208
            if sg_id == 208 and (account_id, 208) not in self.left_chats and (account_id, 208) in self.chat_member_statuses:
                is_left = False
            return {"id": sg_id, "usernames": {"active_usernames": ["demo_channel" if sg_id == 208 else "workspace_demo"]},
                    "member_count": 320 if sg_id == 208 else 128,
                    "status": {"@type": "chatMemberStatusLeft" if is_left else "chatMemberStatusMember"}}
        if method == "joinChat":
            self.left_chats.discard(chat_key)
            self.chat_member_statuses.setdefault(chat_key, {202: {"@type": "chatMemberStatusMember"}})
            return {"@type": "ok"}
        if method == "leaveChat":
            self.left_chats.add(chat_key)
            return {"@type": "ok"}
        if method == "getSupergroupFullInfo":
            sg_key = (account_id, body["supergroup_id"])
            return {"description": self.chat_descriptions.get(sg_key, "演示超级群组与协作公告"), "member_count": 128,
                    "invite_link": {"invite_link": self.chat_invites.get(sg_key, "https://t.me/+demo_workspace")}}
        if method == "getBasicGroup":
            return {"id": body["basic_group_id"], "member_count": 6}
        if method == "getBasicGroupFullInfo":
            bg_key = (account_id, body["basic_group_id"])
            return {"description": self.chat_descriptions.get(bg_key, "演示群组"),
                    "invite_link": {"invite_link": self.chat_invites.get(bg_key, "https://t.me/+demo_group")}}
        if method == "setChatTitle":
            self.chat_titles[chat_key] = body["title"]
            return {"@type": "ok"}
        if method == "setChatDescription":
            self.chat_descriptions[chat_key] = body["description"]
            return {"@type": "ok"}
        if method == "setChatMessageAutoDeleteTime":
            self.chat_auto_delete[chat_key] = int(body.get("message_auto_delete_time") or 0)
            return {"@type": "ok"}
        if method == "createChatInviteLink":
            self.counter += 1
            link = f"https://t.me/+demo_{self.counter}"
            self.chat_invites[chat_key] = link
            return {"@type": "chatInviteLink", "invite_link": link, "name": body.get("name", ""),
                    "creates_join_request": bool(body.get("creates_join_request"))}
        if method in {"addChatToList", "toggleChatIsPinned", "toggleChatIsMarkedAsUnread"}:
            if method == "addChatToList":
                self.archived_chats.discard(chat_key)
                if body["chat_list"]["@type"] == "chatListArchive":
                    self.archived_chats.add(chat_key)
            elif method == "toggleChatIsPinned":
                key = (*chat_key, body["chat_list"]["@type"])
                self.pinned_chats.discard(key)
                if body["is_pinned"]:
                    self.pinned_chats.add(key)
            else:
                self.unread_chats.discard(chat_key)
                if body["is_marked_as_unread"]:
                    self.unread_chats.add(chat_key)
            return {"@type": "ok"}
        if method == "getChatScheduledMessages":
            return {"messages": self.scheduled_messages[chat_key]}
        if method in {"getForumTopic", "getForumTopics", "createForumTopic", "editForumTopic", "toggleForumTopicIsClosed", "toggleForumTopicIsPinned", "deleteForumTopic"}:
            topic_map = self.chat_topics.setdefault(
                chat_key,
                {ident: {"forum_topic_id": ident, "name": name, "is_closed": False, "is_pinned": False}
                 for ident, name in DEMO_TOPICS.items()} if chat_id == DEMO_FORUM else {},
            )
            if method == "createForumTopic":
                self.counter += 1
                topic_map[self.counter] = {"forum_topic_id": self.counter, "name": body["name"], "is_closed": False, "is_pinned": False}
                return {"@type": "forumTopicInfo", **topic_map[self.counter]}
            if method == "editForumTopic" and body["forum_topic_id"] in topic_map:
                topic_map[body["forum_topic_id"]]["name"] = body["name"]
                return {"@type": "ok"}
            if method == "toggleForumTopicIsClosed" and body["forum_topic_id"] in topic_map:
                topic_map[body["forum_topic_id"]]["is_closed"] = bool(body.get("is_closed"))
                return {"@type": "ok"}
            if method == "toggleForumTopicIsPinned" and body["forum_topic_id"] in topic_map:
                topic_map[body["forum_topic_id"]]["is_pinned"] = bool(body.get("is_pinned"))
                return {"@type": "ok"}
            if method == "deleteForumTopic":
                topic_map.pop(body["forum_topic_id"], None)
                return {"@type": "ok"}
            q_topic = body.get("query", "").casefold()
            topics = [{"info": info,
                       "draft_message": self.store.demo_draft(account_id, chat_id, ident)}
                      for ident, info in topic_map.items() if not q_topic or q_topic in info["name"].casefold()]
            if method == "getForumTopic":
                for item in topics:
                    if item["info"]["forum_topic_id"] == body["forum_topic_id"]:
                        return item
                raise HTTPException(404, "找不到该话题")
            return {"topics": topics}
        if method == "setChatDraftMessage":
            forum_topic = (body.get("topic_id") or {}).get("forum_topic_id", 0)
            value = copy.deepcopy(body.get("draft_message"))
            if value:
                value["date"] = int(time.time())
            self.store.save_demo_draft(account_id, chat_id, forum_topic, value)
            update = {"@type": "updateChatDraftMessage", "chat_id": chat_id, "draft_message": value}
            if forum_topic:
                update.update({"@type": "updateForumTopic", "forum_topic_id": forum_topic})
            self.add_update(account_id, update)
            return {"@type": "ok"}
        if method in {"getChatHistory", "searchChatMessages"}:
            query = body.get("query", "")
            before = body.get("from_message_id", 0)
            topic = body.get("topic_id")
            filter_type = (body.get("filter") or {}).get("@type")
            def matches_filter(item: dict) -> bool:
                if not filter_type:
                    return True
                if filter_type == "searchMessagesFilterPinned":
                    return bool(item.get("is_pinned"))
                content_type = (item.get("content") or {}).get("@type", "")
                if filter_type == "searchMessagesFilterPhotoAndVideo":
                    return content_type in {"messagePhoto", "messageVideo"}
                if filter_type == "searchMessagesFilterDocument":
                    return content_type == "messageDocument"
                if filter_type == "searchMessagesFilterVoiceNote":
                    return content_type == "messageVoiceNote"
                if filter_type == "searchMessagesFilterUrl":
                    text = ((item.get("content") or {}).get("text") or {}).get("text", "")
                    return "http://" in text or "https://" in text
                return True
            items = [item for item in history if (not topic or item.get("topic_id") == topic)
                     and matches_filter(item)
                     and (not query or query.casefold() in (item["content"].get("text") or item["content"].get("caption")
                                                            or {}).get("text", "").casefold())]
            start = next((index for index, item in enumerate(items) if item["id"] <= before), len(items)) if before else 0
            start = max(0, start + body.get("offset", 0))
            end = start + body.get("limit", 50)
            return {"messages": items[start:end], "total_count": len(items),
                    "next_from_message_id": items[end]["id"] if end < len(items) else 0}
        if method == "searchMessages":
            query = body.get("query", "").casefold()
            return {"messages": [
                item for fixture in CHAT_FIXTURES for item in self.history(account_id, fixture[0])
                if query in item["content"].get("text", {}).get("text", "").casefold()
            ], "next_offset": ""}
        if method == "getMessage":
            return next((item for item in [*history, *self.scheduled_messages[chat_key]] if item["id"] == body["message_id"]), {})
        if method == "getMessageProperties":
            return {"can_get_link": True, "can_get_viewers": True, "can_get_read_date": True, "can_be_pinned": True}
        if method in {"pinChatMessage", "unpinChatMessage"}:
            target = next((item for item in history if item["id"] == body["message_id"]), None)
            if target is None:
                raise HTTPException(404, "找不到该消息")
            target["is_pinned"] = method == "pinChatMessage"
            self.add_update(account_id, {"@type": "updateMessageIsPinned", "chat_id": chat_id,
                                         "message_id": target["id"], "is_pinned": target["is_pinned"]})
            return {"@type": "ok"}
        if method == "getMessageAvailableReactions":
            if not any(item["id"] == body["message_id"] for item in history):
                raise HTTPException(404, "找不到该消息")
            return {"top_reactions": [{"type": {"@type": "reactionTypeEmoji", "emoji": emoji}}
                                      for emoji in ("👍", "❤", "🔥", "👏", "😁", "🎉")]}
        if method in {"addMessageReaction", "removeMessageReaction"}:
            target = next((item for item in history if item["id"] == body["message_id"]), None)
            if not target:
                raise HTTPException(404, "找不到该消息")
            info = target.setdefault("interaction_info", {"reactions": {"reactions": []}})
            reactions = info["reactions"]["reactions"]
            existing = next((item for item in reactions if item["type"] == body["reaction_type"]), None)
            if method == "removeMessageReaction" and existing:
                reactions.remove(existing)
            elif method == "addMessageReaction" and not existing:
                reactions.append({"type": body["reaction_type"], "is_chosen": True, "total_count": 1})
            self.add_update(account_id, {"@type": "updateMessageInteractionInfo", "chat_id": chat_id,
                                         "message_id": target["id"], "interaction_info": copy.deepcopy(info)})
            return {"@type": "ok"}
        if method == "markChecklistTasksAsDone":
            target = next((item for item in history if item["id"] == body["message_id"]), None)
            checklist = target["content"].get("list") if target else None
            if not checklist or not checklist["can_mark_tasks_as_done"]:
                raise HTTPException(403, "不能操作该清单")
            tasks = {task["id"]: task for task in checklist["tasks"]}
            done, undone = body["marked_as_done_task_ids"], body["marked_as_not_done_task_ids"]
            if any(identifier not in tasks for identifier in done + undone):
                raise HTTPException(400, "找不到该任务")
            for identifier in done:
                tasks[identifier]["completion_date"] = int(time.time())
            for identifier in undone:
                tasks[identifier]["completion_date"] = 0
            self.add_update(account_id, {"@type": "updateMessageContent", "chat_id": chat_id,
                                         "message_id": target["id"], "new_content": copy.deepcopy(target["content"])})
            return {"@type": "ok"}
        if method == "getMessageViewers":
            return {"viewers": [{"user_id": 202, "view_date": int(time.time())}]}
        if method == "getMessageReadDate":
            return {"@type": "messageReadDateRead", "read_date": int(time.time())}
        if method == "getMessageLink":
            return {"link": f"https://t.me/workspace_demo/{body['message_id']}", "is_public": True}
        if method == "getInternalLinkType":
            link = urlsplit(body["link"])
            parts = link.path.strip("/").split("/")
            if link.scheme == "tg":
                args = parse_qs(link.query)
                if link.netloc == "resolve" and args.get("post"):
                    return {"@type": "internalLinkTypeMessage", "url": body["link"]}
                if args.get("domain"):
                    return {"@type": "internalLinkTypePublicChat", "chat_username": args["domain"][0]}
            if parts[0].startswith("+") or parts[0] == "joinchat":
                return {"@type": "internalLinkTypeChatInvite", "invite_link": body["link"]}
            if len(parts) > 1 and parts[-1].isdigit():
                return {"@type": "internalLinkTypeMessage", "url": body["link"]}
            return {"@type": "internalLinkTypePublicChat", "chat_username": parts[0]}
        if method == "getMessageLinkInfo":
            link = urlsplit(body["url"])
            identifier = parse_qs(link.query).get("post", [link.path.rsplit("/", 1)[-1]])[0]
            messages = self.history(account_id, 201)
            target = next((item for item in messages if str(item["id"]) == identifier), None)
            return {"chat_id": 201, "message": target}
        if method == "searchPublicChat":
            username = body["username"].casefold()
            if username == "demo_channel":
                self.created_chats.setdefault((account_id, 208), ("公开频道预览", {"@type": "chatTypeSupergroup", "supergroup_id": 208, "is_channel": True}))
                return await self.call(account_id, {"@type": "getChat", "chat_id": 208})
            target = next((ident for ident, (_, handle, _) in DEMO_USERS.items() if handle == username), 201)
            return await self.call(account_id, {"@type": "getChat", "chat_id": target})
        if method in {"createPrivateChat", "createNewSecretChat", "createNewBasicGroupChat", "createNewSupergroupChat"}:
            user_id = body.get("user_id")
            if method == "createPrivateChat":
                me_id = (self.active.get(account_id) or {}).get("user", {}).get("id")
                target_id = 203 if user_id == me_id else user_id
                return await self.call(account_id, {"@type": "getChat", "chat_id": target_id})
            self.counter += 1
            title = body.get("title") or DEMO_USERS.get(user_id, ("演示会话", "", False))[0]
            kind = {"createNewSecretChat": "chatTypeSecretChat", "createNewBasicGroupChat": "chatTypeBasicGroup",
                    "createNewSupergroupChat": "chatTypeSupergroup"}[method]
            ident = self.counter
            self.created_chats[(account_id, ident)] = (title, {"@type": kind, "user_id": user_id,
                                                               "is_channel": body.get("is_channel", False)})
            if method == "createNewBasicGroupChat":
                return {"@type": "createdBasicGroupChat", "chat_id": ident}
            return await self.call(account_id, {"@type": "getChat", "chat_id": ident})
        if method in {"createChatFolder", "editChatFolder", "getChatFolder", "deleteChatFolder"}:
            folders = self.chat_folders[account_id]
            folder_id = body.get("chat_folder_id")
            if method == "getChatFolder":
                if folder_id not in folders:
                    raise HTTPException(404, "没有找到此文件夹")
                return folders[folder_id]
            if method == "deleteChatFolder":
                folders.pop(folder_id, None)
            else:
                if folder_id is None:
                    self.counter += 1
                    folder_id = self.counter
                folders[folder_id] = copy.deepcopy(body["folder"])
            infos = [{"id": ident, "name": folder["name"]} for ident, folder in folders.items()]
            self.active[account_id]["folders"] = infos
            self.add_update(account_id, {"@type": "updateChatFolders", "chat_folders": infos})
            return {"@type": "chatFolderInfo", "id": folder_id, "name": folders[folder_id]["name"]} if folder_id in folders else {"@type": "ok"}
        if method == "checkChatInviteLink":
            return {"title": "演示群组", "member_count": 5, "creates_join_request": False}
        if method == "joinChatByInviteLink":
            return {"chat_id": 201}
        if method in {"getRecentStickers", "getStickers", "searchStickers", "getCustomEmojiStickers"}:
            if method == "getCustomEmojiStickers" and DEMO_EMOJI_ID not in body["custom_emoji_ids"]:
                return {"stickers": []}
            sticker, _ = self.picker_media(account_id)
            return {"stickers": [sticker]}
        if method == "getSavedAnimations":
            _, animation = self.picker_media(account_id)
            return {"animations": [animation]}
        if method == "getOption" and body.get("name") == "animation_search_bot_username":
            return {"@type": "optionValueString", "value": "gif_demo"}
        if method == "getInlineQueryResults":
            _, animation = self.picker_media(account_id)
            return {"inline_query_id": "9007199254741094", "results": [{"@type": "inlineQueryResultAnimation", "id": "demo-gif", "animation": animation}]}
        if method == "sendInlineQueryResultMessage" and body.get("result_id") == "demo-gif":
            return await self.call(account_id, {"@type": "sendMessage", "chat_id": chat_id,
                                               "input_message_content": {"@type": "inputMessageAnimation"}})
        if method == "editMessageCaption":
            item = next((old for old in history if old["id"] == body["message_id"]), None)
            types = {"messageAnimation", "messageAudio", "messageDocument", "messagePhoto", "messageVideo", "messageVoiceNote"}
            if not item or not item["is_outgoing"] or item["content"]["@type"] not in types:
                raise HTTPException(400, "这条消息不能编辑说明")
            item["content"].update(caption=body["caption"], show_caption_above_media=body["show_caption_above_media"])
            self.add_update(account_id, {"@type": "updateMessageContent", "chat_id": chat_id,
                                         "message_id": item["id"], "new_content": copy.deepcopy(item["content"])})
            return item
        if method in {"sendMessage", "editMessageText"}:
            self.counter += 1
            content = body["input_message_content"]
            item = message(chat_id, content.get("text", {}).get("text", "文件"), body.get("message_id", self.counter), True)
            item["date"] = int(time.time())
            if body.get("topic_id"):
                item["topic_id"] = body["topic_id"]
            if body.get("reply_to"):
                item["reply_to"] = {"@type": "messageReplyToMessage", "chat_id": chat_id, "message_id": body["reply_to"]["message_id"]}
            if content["@type"] == "inputMessagePoll":
                poll_type = {**content["type"], "@type": content["type"]["@type"].replace("inputPollType", "pollType")}
                order = list(range(len(content["options"])))
                item["content"] = {"@type": "messagePoll", "poll": {
                    "question": content["question"], "options": [
                        {"id": str(index + 10), "text": option["text"], "is_chosen": False, "vote_percentage": 0}
                        for index, option in enumerate(content["options"])
                    ],
                    "option_order": list(reversed(order)) if content.get("shuffle_options") else [], "type": poll_type,
                    "allows_multiple_answers": content["allows_multiple_answers"], "allows_revoting": content["allows_revoting"],
                    "is_closed": False, "can_see_results": not content.get("hide_results_until_closes"), "total_voter_count": 0,
                }}
            elif content["@type"] == "inputMessageText":
                item["content"]["text"] = content["text"]
            elif content["@type"] == "inputMessageContact":
                item["content"] = {"@type": "messageContact", "contact": content["contact"]}
            elif content["@type"] == "inputMessageLocation":
                item["content"] = {"@type": "messageLocation", "location": content["location"]}
            elif content["@type"] == "inputMessageDice":
                sides = {"🎲": 6, "🎯": 6, "🏀": 5, "⚽": 5, "🎳": 6, "🎰": 64}
                item["content"] = {"@type": "messageDice", "emoji": content["emoji"], "value": 1 + self.counter % sides[content["emoji"]]}
            elif content["@type"] == "inputMessageChecklist":
                checklist = content["checklist"]
                item["content"] = {"@type": "messageChecklist", "list": {
                    **checklist, "can_mark_tasks_as_done": True,
                    "tasks": [{**task, "completion_date": 0} for task in checklist["tasks"]],
                }}
            elif content["@type"] in {"inputMessageSticker", "inputMessageAnimation"}:
                sticker, animation = self.picker_media(account_id)
                item["content"] = ({"@type": "messageSticker", "sticker": sticker} if content["@type"] == "inputMessageSticker"
                                   else {"@type": "messageAnimation", "animation": animation})
            elif content["@type"] in {"inputMessageAudio", "inputMessageVideo", "inputMessageDocument", "inputMessageVoiceNote", "inputMessagePhoto"}:
                key = {"inputMessageAudio": "audio", "inputMessageVideo": "video", "inputMessageDocument": "document",
                       "inputMessageVoiceNote": "voice_note", "inputMessagePhoto": "photo"}[content["@type"]]
                source = Path(content[key][key]["path"])
                self.files[(account_id, item["id"])] = source
                file = {"id": item["id"], "size": source.stat().st_size}
                media = {"sizes": [{"photo": file}]} if key == "photo" else {
                    ("voice" if key == "voice_note" else key): file, "file_name": source.name,
                }
                item["content"] = {"@type": content["@type"].replace("inputMessage", "message", 1),
                                   "caption": content["caption"], key: media}
            if method == "editMessageText":
                previous = next((old for old in history if old["id"] == item["id"]), None)
                if not previous or not previous["is_outgoing"] or previous["content"]["@type"] != "messageText":
                    raise HTTPException(400, "这条消息不能编辑文本")
                previous["content"] = item["content"]
                item = previous
            else:
                scheduled = body.get("options", {}).get("scheduling_state")
                if scheduled:
                    item["scheduling_state"] = scheduled
                    self.scheduled_messages[chat_key].append(item)
                else:
                    history.insert(0, item)
                if content.get("clear_draft"):
                    await self.call(account_id, {"@type": "setChatDraftMessage", "chat_id": chat_id,
                                                 "topic_id": body.get("topic_id"), "draft_message": None})
            if not item.get("scheduling_state"):
                self.add_update(account_id, {"@type": "updateNewMessage", "message": copy.deepcopy(item)})
            return item
        if method == "deleteMessages":
            history[:] = [item for item in history if item["id"] not in body["message_ids"]]
        if method == "forwardMessages":
            original = self.history(account_id, body["from_chat_id"])
            copies = []
            for identifier in body["message_ids"]:
                source = next((item for item in original if item["id"] == identifier), None)
                if source:
                    self.counter += 1
                    item = {**source, "chat_id": chat_id, "id": self.counter, "date": int(time.time()), "is_outgoing": True}
                    copies.append(item)
                    history.insert(0, item)
                    self.add_update(account_id, {"@type": "updateNewMessage", "message": item})
            return {"messages": copies}
        if method in {"setPollAnswer", "stopPoll"}:
            target = next((item for item in history if item["id"] == body["message_id"]), None)
            poll = target["content"].get("poll") if target else None
            if not poll or poll["is_closed"]:
                raise HTTPException(400, "投票已结束或不存在")
            if method == "stopPoll":
                if not target["is_outgoing"]:
                    raise HTTPException(403, "只能结束自己发起的投票")
                poll.update(is_closed=True, can_see_results=True)
            else:
                checked = body["option_ids"]
                if (any(not 0 <= index < len(poll["options"]) for index in checked)
                        or (not poll["allows_multiple_answers"] and len(checked) > 1)
                        or (not poll["allows_revoting"] and any(item["is_chosen"] for item in poll["options"]))):
                    raise HTTPException(400, "不能应用这些投票选项")
                for index, item in enumerate(poll["options"]):
                    item.update(is_chosen=index in checked, vote_percentage=100 if index in checked else 0)
                poll["total_voter_count"] = int(bool(checked))
            self.add_update(account_id, {"@type": "updateMessageContent", "chat_id": chat_id,
                                         "message_id": target["id"], "new_content": copy.deepcopy(target["content"])})
            return {"@type": "ok"}
        if method == "getMe":
            return self.active[account_id]["user"]
        if method == "setName":
            self.active[account_id]["user"]["first_name"] = body.get("first_name", "")
            self.active[account_id]["user"]["last_name"] = body.get("last_name", "")
            return {"@type": "ok"}
        if method == "setUsername":
            uname = body.get("username", "").strip().lstrip("@")
            self.active[account_id]["user"]["usernames"] = {"active_usernames": [uname]} if uname else {}
            return {"@type": "ok"}
        if method == "setBio":
            self.account_bios[account_id] = body.get("bio", "")
            return {"@type": "ok"}
        if method in {"getUser", "getUserFullInfo"}:
            me = self.active[account_id]["user"]
            if me and body["user_id"] == me["id"]:
                return {**me, "bio": {"text": self.account_bios.get(account_id, "演示账号简介")},
                        "type": {"@type": "userTypeRegular", "is_inline": False}}
            name, handle, bot = DEMO_USERS.get(body["user_id"], ("陈雨", "", False))
            return {"id": body["user_id"], "first_name": name, "bio": {"text": "设计与产品"},
                    "usernames": {"active_usernames": [handle] if handle else []},
                    "type": {"@type": "userTypeBot" if bot else "userTypeRegular", "is_inline": bot}}
        if method == "getUserPrivacySettingRules":
            setting = (body.get("setting") or {}).get("@type", "")
            return self.demo_privacy[account_id].get(setting, {
                "@type": "userPrivacySettingRules",
                "rules": [{"@type": "userPrivacySettingRuleAllowContacts"}, {"@type": "userPrivacySettingRuleRestrictAll"}],
            })
        if method == "setUserPrivacySettingRules":
            setting = (body.get("setting") or {}).get("@type", "")
            self.demo_privacy[account_id][setting] = body.get("rules") or {}
            return {"@type": "ok"}
        if method == "getPasswordState":
            return self.demo_password.get(account_id, {
                "has_password": False, "password_hint": "", "has_recovery_email_address": False, "email_address_pattern": "",
            })
        if method == "setPassword":
            previous = self.demo_password.get(account_id, {})
            enabled = bool(body.get("new_password"))
            email = previous.get("email_address_pattern", "") if enabled else ""
            pwd = self.demo_password[account_id] = {
                "has_password": enabled,
                "password_hint": body.get("new_hint", "") if enabled else "",
                "has_recovery_email_address": bool(email),
                "email_address_pattern": email,
            }
            if enabled and body.get("set_recovery_email_address"):
                pwd["recovery_email_address_code_info"] = {"email_address_pattern": body["new_recovery_email_address"]}
            return pwd
        if method == "getBlockedMessageSenders":
            blocked = self.demo_blocked.setdefault(account_id, [206])
            return {"total_count": len(blocked), "senders": [{"@type": "messageSenderUser", "user_id": uid} for uid in blocked]}
        if method == "setMessageSenderBlockList":
            uid = (body.get("sender_id") or {}).get("user_id")
            blocked = self.demo_blocked.setdefault(account_id, [206])
            if body.get("block_list"):
                if isinstance(uid, int) and uid not in blocked:
                    blocked.append(uid)
            elif uid in blocked:
                blocked.remove(uid)
            return {"@type": "ok"}
        if method == "getConnectedWebsites":
            sites = self.demo_websites.setdefault(account_id, [{
                "id": "9001", "domain_name": "docs.example.com", "browser": "Chrome", "platform": "Windows",
                "ip_address": "198.51.100.24", "location": "演示地区", "last_active_date": int(time.time()) - 3600,
            }])
            return {"websites": sites}
        if method == "disconnectWebsite":
            sites = self.demo_websites.setdefault(account_id, [])
            target = str(body.get("website_id", ""))
            self.demo_websites[account_id] = [s for s in sites if str(s.get("id")) != target]
            return {"@type": "ok"}
        if method in {"getActiveSessions", "confirmSession", "terminateSession", "terminateAllOtherSessions"}:
            device = self.active[account_id].get("device") or self.store.account_device(account_id) or {}
            sessions = self.demo_sessions.setdefault(account_id, [
                {
                    "id": "1", "is_current": True, "is_unconfirmed": False,
                    "device_model": device.get("device_model", "演示会话"),
                    "system_version": device.get("system_version", ""),
                    "application_version": device.get("application_version", ""),
                    "application_name": "会话工作台",
                    "platform": device.get("system_version", "Demo"),
                },
                {
                    "id": "2", "is_current": False, "is_unconfirmed": True,
                    "device_model": "Windows Desktop", "system_version": "Windows 11",
                    "application_version": "5.10.3", "application_name": "Telegram Desktop",
                    "platform": "Windows", "ip_address": "198.51.100.88", "location": "演示地区",
                    "log_in_date": int(time.time()) - 1800, "last_active_date": int(time.time()) - 120,
                },
            ])
            if method == "confirmSession":
                sid = str(body.get("session_id", ""))
                for s in sessions:
                    if str(s["id"]) == sid:
                        s["is_unconfirmed"] = False
                return {"@type": "ok"}
            if method == "terminateSession":
                sid = str(body.get("session_id", ""))
                self.demo_sessions[account_id] = [s for s in sessions if str(s["id"]) != sid]
                return {"@type": "ok"}
            if method == "terminateAllOtherSessions":
                self.demo_sessions[account_id] = [s for s in sessions if s.get("is_current")]
                return {"@type": "ok"}
            return {"sessions": sessions}
        if method == "getRecoveryEmailAddress":
            pwd = self.demo_password.get(account_id, {})
            return {"recovery_email_address": pwd.get("email_address_pattern", "")}
        if method == "setRecoveryEmailAddress":
            pwd = self.demo_password.get(account_id)
            if not pwd or not pwd["has_password"]:
                raise HTTPException(409, "请先开启两步验证")
            if address := body.get("new_recovery_email_address"):
                pwd["recovery_email_address_code_info"] = {"email_address_pattern": address}
            else:
                pwd.pop("recovery_email_address_code_info", None)
                pwd.update(has_recovery_email_address=False, email_address_pattern="")
            return pwd
        if method == "checkRecoveryEmailAddressCode":
            pwd = self.demo_password.get(account_id)
            if not pwd or not pwd["has_password"]:
                raise HTTPException(409, "请先开启两步验证")
            if pending := pwd.pop("recovery_email_address_code_info", None):
                pwd.update(has_recovery_email_address=True, email_address_pattern=pending["email_address_pattern"])
            return pwd
        if method in {"resendRecoveryEmailAddressCode", "requestPasswordRecovery", "checkPasswordRecoveryCode"}:
            return {"@type": "ok"}
        if method == "recoverPassword":
            pwd = self.demo_password.setdefault(account_id, {})
            pwd.update(has_password=True, password_hint=body.get("new_hint", ""))
            return pwd
        if method in {"getContacts", "searchContacts", "addContact", "removeContacts"}:
            contacts = self.demo_contacts.setdefault(account_id, [202, 205])
            if method == "addContact":
                uid = body.get("user_id")
                if isinstance(uid, int) and uid not in contacts:
                    contacts.append(uid)
                return {"@type": "ok"}
            if method == "removeContacts":
                remove_ids = set(body.get("user_ids") or [])
                self.demo_contacts[account_id] = [uid for uid in contacts if uid not in remove_ids]
                return {"@type": "ok"}
            query = body.get("query", "").casefold()
            return {"user_ids": [ident for ident in contacts
                                 if not query or any(query in field.casefold() for field in DEMO_USERS.get(ident, ("", "", False))[:2])]}
        if method in {"searchChatMembers", "getChatAdministrators", "getChatMember", "setChatMemberStatus", "addChatMember"}:
            statuses = self.chat_member_statuses.setdefault(chat_key, {
                202: {"@type": "chatMemberStatusAdministrator", "custom_title": "管理员",
                      "rights": {"can_change_info": True, "can_delete_messages": True, "can_invite_users": True, "can_pin_messages": True}},
                205: {"@type": "chatMemberStatusMember"},
            })
            if method == "getChatMember":
                uid = body["member_id"]["user_id"]
                if uid not in statuses:
                    raise HTTPException(404, "找不到该成员")
                return {"member_id": body["member_id"], "status": statuses[uid]}
            if method == "setChatMemberStatus":
                uid = (body.get("member_id") or {}).get("user_id")
                status = body.get("status") or {"@type": "chatMemberStatusMember"}
                if status.get("@type") == "chatMemberStatusBanned":
                    statuses.pop(uid, None)
                elif isinstance(uid, int):
                    statuses[uid] = status
                return {"@type": "ok"}
            if method == "addChatMember":
                uid = body.get("user_id")
                if isinstance(uid, int) and uid not in statuses:
                    statuses[uid] = {"@type": "chatMemberStatusMember"}
                return {"@type": "ok"}
            if method == "getChatAdministrators":
                return {"administrators": [
                    {"user_id": uid, "is_owner": st.get("@type") == "chatMemberStatusCreator",
                     "custom_title": st.get("custom_title", "")}
                    for uid, st in statuses.items()
                    if st.get("@type") in {"chatMemberStatusCreator", "chatMemberStatusAdministrator"}
                ]}
            query = body.get("query", "").casefold()
            only_admins = (body.get("filter") or {}).get("@type") == "chatMembersFilterAdministrators"
            return {"members": [
                {"member_id": {"@type": "messageSenderUser", "user_id": uid}, "status": st}
                for uid, st in statuses.items()
                if (not only_admins or st.get("@type") in {"chatMemberStatusCreator", "chatMemberStatusAdministrator"})
                and (not query or any(query in field.casefold() for field in DEMO_USERS.get(uid, ("", "", False))[:2]))
            ]}
        if method in {"getChatJoinRequests", "processChatJoinRequest"}:
            pending = self.chat_pending_requests.setdefault(chat_key, [205])
            if method == "processChatJoinRequest":
                uid = body.get("user_id")
                if uid in pending:
                    pending.remove(uid)
                if body.get("approve") and isinstance(uid, int):
                    statuses = self.chat_member_statuses.setdefault(chat_key, {
                        202: {"@type": "chatMemberStatusAdministrator", "custom_title": "管理员",
                              "rights": {"can_change_info": True, "can_delete_messages": True, "can_invite_users": True, "can_pin_messages": True}},
                    })
                    statuses.setdefault(uid, {"@type": "chatMemberStatusMember"})
                return {"@type": "ok"}
            query = body.get("query", "").casefold()
            return {"requests": [
                {"user_id": uid, "bio": "申请加入讨论", "date": int(time.time()) - 300}
                for uid in pending
                if not query or any(query in field.casefold() for field in DEMO_USERS.get(uid, ("", "", False))[:2])
            ]}
        if method == "getPremiumState":
            return {"state": "当前账号为标准版（可升级 Telegram Premium）", "features": []}
        if method == "getPremiumFeatures":
            return {"features": [
                {"@type": "premiumFeatureIncreasedLimits"},
                {"@type": "premiumFeatureIncreasedUploadFileSize"},
                {"@type": "premiumFeatureImprovedDownloadSpeed"},
                {"@type": "premiumFeatureVoiceRecognition"},
                {"@type": "premiumFeatureDisabledAds"},
                {"@type": "premiumFeatureCustomEmoji"},
            ]}
        if method == "getAvailableGifts":
            return {"gifts": [
                {"id": "101", "star_count": 50, "remaining_count": 999, "total_count": 1000, "sticker": {"emoji": "🎁"}},
                {"id": "102", "star_count": 150, "remaining_count": 200, "total_count": 500, "sticker": {"emoji": "🌹"}},
                {"id": "103", "star_count": 500, "remaining_count": 40, "total_count": 100, "sticker": {"emoji": "💎"}},
            ]}
        if method == "getStarTransactions":
            return {"star_amount": {"star_count": 120}, "transactions": [
                {"id": "tx-1", "star_amount": {"star_count": 150}, "date": int(time.time()) - 7200, "type": {"@type": "starTransactionTypeAppStoreDeposit"}},
                {"id": "tx-2", "star_amount": {"star_count": -30}, "date": int(time.time()) - 1800, "type": {"@type": "starTransactionTypeGiftPurchase"}},
            ], "next_offset": ""}
        if method == "getChatStatistics":
            return {
                "@type": "chatStatisticsChannel",
                "period": {"start_date": int(time.time()) - 604800, "end_date": int(time.time())},
                "member_count": {"value": 1280, "previous_value": 1210, "growth_rate_percentage": 5.8},
                "mean_message_view_count": {"value": 640, "previous_value": 590, "growth_rate_percentage": 8.5},
                "mean_message_share_count": {"value": 42, "previous_value": 36, "growth_rate_percentage": 16.7},
                "mean_message_reaction_count": {"value": 85, "previous_value": 74, "growth_rate_percentage": 14.9},
                "enabled_notifications_percentage": 68.4,
            }
        if method == "getMessageStatistics":
            return {"@type": "messageStatistics", "message_interaction_graph": {"@type": "statisticsGraphData"}, "view_count": 512, "forward_count": 19, "reaction_count": 37}
        if method == "getStoryStatistics":
            return {"@type": "storyStatistics", "view_count": 214, "share_count": 11, "reaction_count": 28}
        if method == "getStoryInteractions":
            return {"total_count": 2, "interactions": [
                {"actor_id": {"@type": "messageSenderUser", "user_id": 202}, "interaction_date": int(time.time()) - 600,
                 "type": {"@type": "storyInteractionTypeView", "chosen_reaction_type": {"@type": "reactionTypeEmoji", "emoji": "❤"}}},
                {"actor_id": {"@type": "messageSenderUser", "user_id": 205}, "interaction_date": int(time.time()) - 240,
                 "type": {"@type": "storyInteractionTypeView"}},
            ], "next_offset": ""}
        if method in {"getChatStoryAlbums", "createStoryAlbum", "reorderStoryAlbums", "reorderStoryAlbumStories", "getStoryAlbumStories"}:
            album_key = (account_id, body.get("chat_id") or body.get("story_poster_chat_id") or chat_id)
            albums = self.demo_story_albums.setdefault(album_key, [])
            if method == "createStoryAlbum":
                self.counter += 1
                item = {"id": self.counter, "name": body["name"], "story_ids": list(body.get("story_ids") or [])}
                albums.append(item)
                return item
            if method == "reorderStoryAlbums":
                order = list(body.get("story_album_ids") or [])
                by_id = {a["id"]: a for a in albums}
                self.demo_story_albums[album_key] = [by_id[i] for i in order if i in by_id] + [a for a in albums if a["id"] not in order]
                return {"@type": "ok"}
            if method == "reorderStoryAlbumStories":
                aid = body.get("story_album_id")
                for a in albums:
                    if a["id"] == aid:
                        a["story_ids"] = list(body.get("story_ids") or [])
                return {"@type": "ok"}
            if method == "getStoryAlbumStories":
                aid = body.get("story_album_id")
                found = next((a for a in albums if a["id"] == aid), None)
                story_map = self.stories[(account_id, album_key[1])]
                items = [story_map[sid] for sid in (found.get("story_ids", []) if found else []) if sid in story_map]
                return {"stories": items, "total_count": len(items)}
            return {"albums": albums}
        if method in {"getStarPaymentOptions", "getStarGiftPaymentOptions", "getPremiumGiftPaymentOptions"}:
            if method == "getPremiumGiftPaymentOptions":
                return {"options": [{"currency": "USD", "amount": 1299, "month_count": 3}]}
            return {"options": [{"currency": "USD", "amount": 199, "star_count": 100}, {"currency": "USD", "amount": 499, "star_count": 250}]}
        if method == "importContacts":
            return {"user_ids": [0 for _ in body["contacts"]]}
        if method == "postStory":
            self.counter += 1
            content = body["content"]
            is_video = content["@type"] == "inputStoryContentVideo"
            source = Path(content["video" if is_video else "photo"]["path"])
            self.files[(account_id, self.counter)] = source
            file = {"id": self.counter, "size": source.stat().st_size}
            story = {"@type": "story", "id": self.counter, "poster_chat_id": chat_id, "date": int(time.time()),
                     "caption": body["caption"], "can_be_edited": True, "can_be_deleted": True,
                     "content": {"video": {"video": file}} if is_video else {"photo": {"sizes": [{"photo": file}]}}}
            if body.get("music"):
                self.counter += 1
                soundtrack = Path(body["music"]["audio"]["path"])
                self.files[(account_id, self.counter)] = soundtrack
                story["music"] = {"audio": {"id": self.counter, "size": soundtrack.stat().st_size}}
            self.stories[(account_id, chat_id)][story["id"]] = story
            return story
        if method == "getChatActiveStories":
            return {"stories": [{"story_id": story["id"], "date": story["date"]}
                                for story in self.stories[(account_id, chat_id)].values()]}
        if method in {"getChatArchivedStories", "getChatPostedToChatPageStories"}:
            before = body.get("from_story_id", 0)
            remaining = [story for identity, story in reversed(self.stories[(account_id, chat_id)].items()) if not before or identity < before]
            return {"stories": remaining[:body["limit"]], "total_count": len(remaining)}
        if method in {"getStory", "editStory", "openStory", "closeStory", "deleteStory", "setStoryReaction"}:
            entries = self.stories[(account_id, body["story_poster_chat_id"])]
            story_id = body["story_id"]
            if story_id not in entries:
                raise HTTPException(404, "此演示故事不存在")
            if method == "getStory":
                return entries[story_id]
            if method == "editStory":
                entries[story_id]["caption"] = body["caption"]
            if method == "deleteStory":
                del entries[story_id]
        if method == "getChatSponsoredMessages":
            return {"messages": []}
        if method == "logOut":
            self.active[account_id]["auth"] = {"@type": "authorizationStateClosed"}
            self.active[account_id]["user"] = None
        return {"@type": "ok"}
