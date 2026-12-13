"""Account-scoped media and stale upload management."""
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from panel.http import AccountId, Input

router = APIRouter()
MEDIA = {
    "photos": ("fileTypePhoto", "fileTypePhotoStory"),
    "videos": ("fileTypeVideo", "fileTypeVideoNote", "fileTypeVideoStory"),
    "documents": ("fileTypeDocument",),
    "audio": ("fileTypeAudio", "fileTypeVoiceNote"),
    "stickers": ("fileTypeAnimation", "fileTypeSticker"),
    "previews": ("fileTypeThumbnail", "fileTypeProfilePhoto"),
}


class Cleanup(Input):
    categories: set[str] = Field(min_length=1, max_length=len(MEDIA) + 1)
    confirmed: Literal[True]


def media_usage(stats: dict) -> dict:
    groups = {name: {"size": 0, "count": 0} for name in MEDIA}
    types = {kind: name for name, kinds in MEDIA.items() for kind in kinds}
    for chat in stats.get("by_chat", []):
        for row in chat.get("by_file_type", []):
            name = types.get(row["file_type"]["@type"])
            if name:
                groups[name]["size"] += int(row["size"])
                groups[name]["count"] += int(row["count"])
    return groups


async def temporary(panel, account: str, clear: bool) -> dict:
    await panel.pool.require(account)
    panel.pool.busy[account] = panel.pool.busy.get(account, 0) + 1
    try:
        result = await panel.runtime.stale_uploads(account, clear)
        for identity in result.pop("removed", []):
            panel.uploads.pop((account, identity), None)
        return result
    finally:
        panel.pool.busy[account] -= 1


@router.get("/accounts/{account_id}/storage")
async def storage(request: Request, account: AccountId):
    panel = request.app.state.panel
    stats = await panel.pool.call(account, {"@type": "getStorageStatistics", "chat_limit": 0})
    return {**media_usage(stats), "uploads": await temporary(panel, account, False)}


@router.post("/accounts/{account_id}/storage/clear")
async def clear_storage(request: Request, account: AccountId, body: Cleanup):
    panel = request.app.state.panel
    if body.categories - MEDIA.keys() - {"uploads"}:
        raise HTTPException(422, "未知的文件类型")
    if account in panel.storage_cleaning:
        raise HTTPException(409, "该账号正在清理，请稍后刷新")
    panel.storage_cleaning.add(account)
    try:
        types = [{"@type": kind} for name in sorted(body.categories) for kind in MEDIA.get(name, ())]
        size = count = failed = 0
        # An empty file_types list would apply TDLib's default set, not an empty selection.
        if types:
            deleted = await panel.pool.call(account, {
                "@type": "optimizeStorage", "size": 0, "ttl": 0, "count": 0, "immunity_delay": 0,
                "file_types": types, "chat_ids": [], "exclude_chat_ids": [],
                "return_deleted_file_statistics": True, "chat_limit": 0,
            })
            size, count = int(deleted["size"]), int(deleted["count"])
        if "uploads" in body.categories:
            removed = await temporary(panel, account, True)
            size += removed["size"]
            count += removed["count"]
            failed = removed["failed"]
        return {"size": size, "count": count, "failed": failed}
    finally:
        panel.storage_cleaning.discard(account)
