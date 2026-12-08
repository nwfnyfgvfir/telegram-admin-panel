import asyncio
import copy
import time
from collections import defaultdict

from panel.store import Store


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


def seed(store: Store, directory) -> None:
    marker = directory / ".demo-seeded"
    if marker.exists() or store.accounts():
        return
    gateway = store.create_gateway({
        "name": "主要出口", "host": "resin.example", "port": 2260,
        "admin_url": "https://resin.example", "platform": "Default",
        "proxy_token": "demo-token", "admin_token": "demo-token",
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
    def __init__(self, store: Store) -> None:
        self.store = store
        self.active: dict[str, dict] = {}
        self.messages: dict[tuple[str, int], list[dict]] = {}
        self.updates: dict[str, list[dict]] = defaultdict(list)
        self.counter = max(chat_id for chat_id, *_ in CHAT_FIXTURES) * 10 + 3

    async def start(self, account_id: str, _key: str, _token: str) -> dict:
        account = self.store.account(account_id)
        user = dict(
            id=int(account["telegram_id"] or time.time_ns() % (10**12)), first_name=account["name"],
            usernames={"active_usernames": [account["username"]]} if account["username"] else {},
        )
        self.active[account_id] = {
            "auth": {"@type": "authorizationStateReady"}, "connection": "connectionStateReady",
            "failure": None, "user": user, "cursor": len(self.updates[account_id]), "flood_until": 0,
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
        history = self.history(account_id, chat_id)
        if method in {"getChats", "searchChats", "searchChatsOnServer"}:
            ids = [row[0] for row in CHAT_FIXTURES if body.get("query", "").lower() in row[1].lower()]
            return {"chat_ids": ids}
        if method == "getChat":
            item = next((row for row in CHAT_FIXTURES if row[0] == chat_id), None)
            return {"@type": "chat", "id": chat_id, "title": item[1] if item else "演示对话",
                    "unread_count": item[3] if item else 0, "type": {"@type": item[4] if item else "chatTypePrivate", "user_id": 202},
                    "last_message": history[0] if history else None, "positions": [], "permissions": {}}
        if method in {"getChatHistory", "searchChatMessages"}:
            query = body.get("query", "")
            offset = body.get("from_message_id", 0)
            items = [item for item in history if (not offset or item["id"] < offset)
                     and query.casefold() in item["content"].get("text", {}).get("text", "").casefold()]
            return {"messages": items[:body.get("limit", 50)], "total_count": len(items)}
        if method == "searchMessages":
            query = body.get("query", "").casefold()
            return {"messages": [
                item for fixture in CHAT_FIXTURES for item in self.history(account_id, fixture[0])
                if query in item["content"].get("text", {}).get("text", "").casefold()
            ], "next_offset": ""}
        if method == "getMessage":
            return next((item for item in history if item["id"] == body["message_id"]), {})
        if method in {"sendMessage", "editMessageText"}:
            self.counter += 1
            content = body["input_message_content"]
            item = message(chat_id, content.get("text", {}).get("text", "文件"), body.get("message_id", self.counter), True)
            item["date"] = int(time.time())
            if content["@type"] == "inputMessagePoll":
                item["content"] = {"@type": "messagePoll", "poll": {
                    "question": content["question"], "options": [
                        {"text": option["text"], "is_chosen": False, "vote_percentage": 0} for option in content["options"]
                    ],
                    "allows_multiple_answers": content["allows_multiple_answers"], "is_closed": False, "can_see_results": True,
                }}
            if method == "editMessageText":
                history[:] = [item if old["id"] == item["id"] else old for old in history]
            else:
                history.insert(0, item)
            self.add_update(account_id, {"@type": "updateNewMessage", "message": item})
            return item
        if method == "deleteMessages":
            history[:] = [item for item in history if item["id"] not in body["message_ids"]]
        if method == "setPollAnswer":
            target = next((item for item in history if item["id"] == body["message_id"]), None)
            if target and "poll" in target["content"]:
                checked = body["option_ids"]
                for index, item in enumerate(target["content"]["poll"]["options"]):
                    item["is_chosen"] = index in checked
                    item["vote_percentage"] = 100 // len(checked) if index in checked else 0
                self.add_update(account_id, {"@type": "updateMessageContent", "chat_id": chat_id,
                                             "message_id": target["id"], "new_content": target["content"]})
        if method == "getMe":
            return self.active[account_id]["user"]
        if method in {"getUser", "getUserFullInfo"}:
            return {"id": body["user_id"], "first_name": "陈雨", "bio": {"text": "设计与产品"}}
        if method == "getActiveSessions":
            return {"sessions": [{"id": "1", "is_current": True, "device_model": "演示会话",
                                  "application_name": "会话工作台", "platform": "Demo"}]}
        if method == "getContacts":
            return {"user_ids": [202, 205]}
        if method == "getPremiumState":
            return {"state": "演示数据", "features": []}
        if method == "getStarTransactions":
            return {"transactions": [], "next_offset": ""}
        if method == "getChatActiveStories":
            return {"stories": []}
        if method == "getChatSponsoredMessages":
            return {"messages": []}
        if method == "logOut":
            self.active[account_id]["auth"] = {"@type": "authorizationStateClosed"}
            self.active[account_id]["user"] = None
        return {"@type": "ok"}
