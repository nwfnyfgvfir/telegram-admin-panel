import asyncio

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from panel.http import COOKIE, sse


router = APIRouter()


def incoming_notices(items: list[dict], account: str, name: str) -> list[dict]:
    notices = []
    for item in items:
        event = item["data"]
        if event["@type"] != "updateNotificationGroup":
            continue
        for notice in event["added_notifications"]:
            details = notice["type"]
            if details["@type"] == "notificationTypeNewMessage" and not details["message"].get("is_outgoing"):
                notices.append({"account": account, "name": name, "chat": event["chat_id"],
                                "id": notice["id"], "silent": notice["is_silent"]})
    return notices


class NotificationCursor:
    def __init__(self, panel) -> None:
        self.panel = panel
        self.cursors: dict[str, tuple[dict, int]] = {}

    async def pending(self, account: str, entry: dict, since: int) -> list[dict]:
        panel = self.panel
        try:
            updates = await panel.runtime.events(account, since)
        except HTTPException:
            return []
        if panel.pool.active.get(account) is not entry:
            return []
        self.cursors[account] = entry, updates["cursor"]
        record = panel.store.account(account)
        return incoming_notices(updates["items"], account, record["name"]) if record and not updates["reset"] else []

    async def poll(self) -> list[dict]:
        panel, cursor = self.panel, self.cursors
        for account in cursor.keys() - panel.pool.active.keys():
            cursor.pop(account)
        jobs = []
        for account, entry in panel.pool.active.items():
            state = entry["state"]
            if not state or state["auth"]["@type"] != "authorizationStateReady":
                cursor.pop(account, None)
                continue
            next_cursor = state["cursor"]
            last_entry, last_cursor = cursor.get(account, (None, 0))
            if last_entry is not entry:
                cursor[account] = entry, next_cursor
            elif next_cursor > last_cursor:
                jobs.append(self.pending(account, entry, last_cursor))
        return [notice for batch in await asyncio.gather(*jobs) for notice in batch]


@router.get("/notifications")
async def notifications(request: Request):
    panel = request.app.state.panel
    token = request.cookies.get(COOKIE, "")
    cursor = NotificationCursor(panel)

    async def stream():
        yield "retry: 3500\n\n"
        while panel.store.session_valid(token) and not await request.is_disconnected():
            for notice in await cursor.poll():
                if not panel.store.session_valid(token):
                    return
                yield sse("incoming", notice)
            yield ": heartbeat\n\n"
            await asyncio.sleep(2)

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
