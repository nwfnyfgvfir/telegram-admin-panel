import asyncio
import json
import mimetypes
import os
import re
import uuid
from pathlib import Path
from urllib.parse import unquote

from fastapi import HTTPException
from fastapi.responses import FileResponse


def safe_filename(filename: str) -> str:
    basename = unquote(filename).replace("\\", "/").rsplit("/", 1)[-1]
    name = re.sub(r'[^\w .()-]', '_', basename).strip(" .")[:170]
    return name if name and name.split(".")[0].upper() not in {
        "CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10)),
    } else f"upload-{name}" if name else "upload"


class Uploads:
    def __init__(self, directory: Path, limit: int) -> None:
        self.directory = directory.resolve()
        self.limit = limit
        self.lock = asyncio.Lock()

    def entry(self, upload_id: str) -> Path:
        return self.directory / str(uuid.UUID(upload_id))

    def state(self, upload_id: str) -> dict:
        entry = self.entry(upload_id)
        try:
            filename, total = json.loads((entry / "manifest.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {"size": 0, "complete": False}
        final = entry / "data" / filename
        partial = entry / "data.part"
        if final.is_file():
            return {"filename": filename, "size": final.stat().st_size, "path": str(final), "complete": True, "total": total}
        return {"filename": filename, "size": partial.stat().st_size if partial.exists() else 0,
                "complete": False, "total": total}

    async def write(self, upload_id: str, filename: str, stream, offset: int | None, total: int | None) -> dict:
        filename = safe_filename(filename)
        entry = self.entry(upload_id)
        async with self.lock:
            if offset is None and total is None:
                return await self.write_full(entry, filename, stream)
            if offset is None or total is None or not 0 <= offset <= total or not 1 <= total <= self.limit:
                raise HTTPException(422, "上传分段信息无效")
            state = self.state(upload_id)
            if state.get("filename") and (state["filename"], state["total"]) != (filename, total):
                raise HTTPException(409, "当前上传编号已用于其他文件")
            if state["complete"]:
                return state
            if state["size"] != offset:
                raise HTTPException(409, {"message": "分段起点已变化，请重新读取上传状态", "offset": state["size"]})
            entry.mkdir(parents=True, exist_ok=True, mode=0o700)
            manifest = entry / "manifest.json"
            if not manifest.exists():
                manifest.write_text(json.dumps([filename, total]), encoding="utf-8")
            partial = entry / "data.part"
            received = offset
            with partial.open("ab") as destination:
                async for chunk in stream:
                    received += len(chunk)
                    if received > total:
                        raise HTTPException(413, "分段数据超过文件长度")
                    destination.write(chunk)
            if received == total:
                output = entry / "data" / filename
                output.parent.mkdir(exist_ok=True)
                partial.replace(output)
            return self.state(upload_id)

    async def write_full(self, entry: Path, filename: str, stream) -> dict:
        output = entry / "data" / filename
        output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        manifest = entry / "manifest.json"
        if manifest.exists():
            raise HTTPException(409, "上传编号已使用")
        size = 0
        try:
            with output.open("xb") as destination:
                async for chunk in stream:
                    size += len(chunk)
                    if size > self.limit:
                        raise HTTPException(413, "文件超出上传上限")
                    destination.write(chunk)
        except FileExistsError:
            raise HTTPException(409, "上传编号已使用") from None
        except BaseException:
            output.unlink(missing_ok=True)
            raise
        manifest.write_text(json.dumps([filename, size]), encoding="utf-8")
        return {"path": str(output), "size": size, "filename": filename, "complete": True, "total": size}


def file_response(path: Path, inline: bool = False) -> FileResponse:
    mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    media = mime.startswith(("image/", "audio/", "video/")) and mime not in {"image/svg+xml", "image/x-icon"}
    return FileResponse(
        path, filename=path.name, media_type=mime if media else "application/octet-stream",
        content_disposition_type="inline" if inline and media else "attachment",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )
