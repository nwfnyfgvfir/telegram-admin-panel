import asyncio
import json
import mimetypes
import os
import re
import time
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
        self.source = directory.absolute()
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

    async def resume(self, upload_id: str) -> dict:
        async with self.lock:
            state = self.state(upload_id)
            if state.get("filename"):
                # A resumed file, even if already complete, is in use again.
                self._mark_used(self.entry(upload_id))
            return state

    def _mark_used(self, entry: Path) -> None:
        manifest = entry / "manifest.json"
        if entry.parent != self.directory or manifest.resolve() != manifest or not manifest.is_file():
            raise HTTPException(404, "找不到此账号的上传文件")
        os.utime(manifest, None)

    async def begin_edit(self, source: str) -> None:
        # Protect the entire upload (including derivatives) before starting the encoder.
        async with self.lock:
            self._mark_used(Path(source).resolve().parent.parent)

    async def stale_files(self, clear: bool, protected: set[Path] | None = None) -> dict:
        if self.lock.locked():
            raise HTTPException(409, "文件上传或清理中，请稍后重试")
        async with self.lock:
            return await asyncio.to_thread(self._scan_stale, clear, protected or set())

    def _scan_stale(self, clear: bool, protected: set[Path]) -> dict:
        result = {"size": 0, "count": 0, "failed": 0, "removed": []}
        cutoff = time.time() - 7 * 86400
        if not self.directory.is_dir():
            return result
        if self.source.parent.resolve() / self.source.name != self.directory or self.source.resolve() != self.directory:
            raise HTTPException(409, "上传目录位置发生变化，已跳过清理")
        for entry in self.directory.iterdir():
            # Only the UUID/manifest/data layout owned by Uploads is eligible.
            if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", entry.name):
                continue
            try:
                if not entry.is_dir() or entry.resolve() != entry:
                    continue
                if any(child.name not in {"manifest.json", "data", "data.part"} for child in entry.iterdir()):
                    continue
                manifest = entry / "manifest.json"
                if not manifest.is_file() or manifest.resolve() != manifest:
                    continue
                if manifest.stat().st_mtime > cutoff or manifest.stat().st_size > 4096:
                    continue
                metadata = json.loads(manifest.read_text(encoding="utf-8"))
                if not isinstance(metadata, list) or len(metadata) != 2:
                    continue
                name, length = metadata
                if (not isinstance(name, str) or not name or Path(name).name != name
                        or not isinstance(length, int) or length < 0):
                    continue
                data = entry / "data"
                if data.exists() and (not data.is_dir() or data.resolve() != data):
                    continue
                files = list(data.iterdir()) if data.exists() else []
                if any(p.name != name and not re.fullmatch(r"[0-9a-f]{32}\.(ogg|mp3|mp4)", p.name) for p in files):
                    continue
                partial = entry / "data.part"
                if partial.exists():
                    files.append(partial)
                if not files or any(p in protected or not p.is_file() or p.resolve() != p
                                    or p.stat().st_mtime > cutoff for p in files):
                    continue
                for file in files:
                    size = file.stat().st_size
                    if clear:
                        file.unlink()
                    result["size"] += size
                    result["count"] += 1
                if clear:
                    if data.exists():
                        data.rmdir()
                    manifest.unlink()
                    entry.rmdir()
                    result["removed"].append(entry.name)
            except (OSError, ValueError, TypeError, RuntimeError):
                result["failed"] += 1
        return result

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
                self._mark_used(entry)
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
