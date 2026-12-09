import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from panel.http import AccountId, Input
from panel.telegram_api import deduplicate_message, formatted, td, topic


router = APIRouter()
CHAT_PATH = "/accounts/{account_id}/chats/{chat_id}"
MESSAGE_PATH = f"{CHAT_PATH}/messages/{{message_id}}"


class Location(Input):
    kind: Literal["location"]
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)


class Contact(Input):
    kind: Literal["contact"]
    first_name: str = Field(min_length=1, max_length=64)
    last_name: str = Field(default="", max_length=64)
    phone: str = Field(pattern=r"^\+[1-9][0-9]{4,14}$")


class Dice(Input):
    kind: Literal["dice"]
    emoji: Literal["🎲", "🎯", "🏀", "⚽", "🎳", "🎰"]


class Checklist(Input):
    kind: Literal["checklist"]
    title: str = Field(min_length=1, max_length=255)
    tasks: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(min_length=1, max_length=30)
    others_can_mark: bool = False


class SendContent(Input):
    content: Annotated[Location | Contact | Dice | Checklist, Field(discriminator="kind")]
    operation_id: uuid.UUID
    forum_topic: int | None = Field(default=None, gt=0, le=2**31 - 1)
    reply_id: int | None = Field(default=None, gt=0, le=2**53 - 1)


@router.post(f"{CHAT_PATH}/message-content")
async def send_content(request: Request, account: AccountId, chat_id: int, body: SendContent):
    data = body.content
    if isinstance(data, Location):
        content = td("inputMessageLocation", location=td("location", latitude=data.latitude, longitude=data.longitude))
    elif isinstance(data, Contact):
        if not data.first_name.strip():
            raise HTTPException(422, "请填写联系人姓名")
        content = td("inputMessageContact", contact=td("contact", first_name=data.first_name.strip(),
                                                       last_name=data.last_name.strip(), phone_number=data.phone))
    elif isinstance(data, Dice):
        content = td("inputMessageDice", emoji=data.emoji, clear_draft=False)
    else:
        if not data.title.strip() or "\n" in data.title or any(not task.strip() or "\n" in task for task in data.tasks):
            raise HTTPException(422, "请填写清单标题和每行一项的任务")
        content = td("inputMessageChecklist", checklist=td(
            "inputChecklist", title=formatted(data.title.strip()), others_can_add_tasks=False,
            others_can_mark_tasks_as_done=data.others_can_mark,
            tasks=[td("inputChecklistTask", id=index, text=formatted(task.strip())) for index, task in enumerate(data.tasks, 1)],
        ))
    reply = td("inputMessageReplyToMessage", message_id=body.reply_id) if body.reply_id else None
    return await deduplicate_message(request.app.state.panel, account, chat_id, str(body.operation_id), td(
        "sendMessage", chat_id=chat_id, topic_id=topic(body.forum_topic), reply_to=reply, input_message_content=content,
    ))


@router.get(f"{MESSAGE_PATH}/reaction-options")
async def reaction_options(request: Request, account: AccountId, chat_id: int, message_id: int):
    data = await request.app.state.panel.pool.call(account, td(
        "getMessageAvailableReactions", chat_id=chat_id, message_id=message_id, row_size=8,
    ))
    options = dict.fromkeys(
        item["type"]["emoji"]
        for key in ("top_reactions", "recent_reactions", "popular_reactions")
        for item in data.get(key, [])
        if item["type"]["@type"] == "reactionTypeEmoji" and not item.get("needs_premium")
    )
    return {"emojis": list(options), "unavailable": bool(data.get("unavailability_reason"))}


class ChecklistMark(Input):
    task_id: int = Field(gt=0, le=2**31 - 1)
    done: bool


@router.post(f"{MESSAGE_PATH}/checklist-task")
async def checklist_mark(request: Request, account: AccountId, chat_id: int, message_id: int, body: ChecklistMark):
    return await request.app.state.panel.pool.call(account, td(
        "markChecklistTasksAsDone", chat_id=chat_id, message_id=message_id,
        marked_as_done_task_ids=[body.task_id] if body.done else [], marked_as_not_done_task_ids=[] if body.done else [body.task_id],
    ))
