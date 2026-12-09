import asyncio
import math
import os
import uuid
from pathlib import Path
from typing import Literal

from fastapi import HTTPException
from pydantic import Field, model_validator

from panel.http import Input


class MediaEdit(Input):
    mode: Literal["voice", "audio", "video"]
    start: float = Field(default=0, ge=0, le=86400)
    end: float | None = Field(default=None, gt=0, le=86400)

    @model_validator(mode="after")
    def valid_duration(self):
        if self.end is not None and self.end <= self.start:
            raise ValueError("结束时间必须大于开始时间")
        return self


def conda_binary(name: str) -> Path:
    prefix = os.environ.get("CONDA_PREFIX")
    if prefix:
        executable = Path(prefix) / ("Library/bin" if os.name == "nt" else "bin") / (f"{name}.exe" if os.name == "nt" else name)
        if executable.is_file():
            return executable
    raise HTTPException(503, "当前 Conda 环境缺少媒体工具")


async def media_command(name: str, args: list[str], timeout: int) -> bytes:
    environment = {key: value for key, value in os.environ.items() if key.upper() in
                   {"PATH", "SYSTEMROOT", "TEMP", "TMP", "LANG", "LC_ALL", "LD_LIBRARY_PATH"}}
    process = await asyncio.create_subprocess_exec(
        str(conda_binary(name)), *args, env=environment, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout)
    except (TimeoutError, asyncio.CancelledError) as error:
        if process.returncode is None:
            process.kill()
        await process.wait()
        if isinstance(error, asyncio.CancelledError):
            raise
        raise HTTPException(504, "媒体处理超时") from None
    if process.returncode:
        raise HTTPException(422, "媒体格式无法处理，或截取范围超出文件长度")
    return stdout


async def prepare_media(directory: Path, source: str, edit: MediaEdit) -> dict:
    original = Path(source).resolve()
    allowed = (directory / "uploads").resolve()
    if not original.is_file() or not original.is_relative_to(allowed):
        raise HTTPException(404, "找不到此账号的媒体文件")
    extra = {
        "voice": (".ogg", ["-vn", "-map", "0:a:0", "-ac", "1", "-c:a", "libopus", "-b:a", "32k"]),
        "audio": (".mp3", ["-vn", "-map", "0:a:0", "-c:a", "libmp3lame"]),
        "video": (".mp4", ["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "fast",
                         "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart"]),
    }
    suffix, codecs = extra[edit.mode]
    destination = original.parent / f"{uuid.uuid4().hex}{suffix}"
    duration = ["-t", str(edit.end - edit.start)] if edit.end is not None else []
    inputs = ["-protocol_whitelist", "file,pipe", "-format_whitelist",
              "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,ogg,mp3,wav,flac,aac,avi,mpegts"]
    try:
        await media_command("ffmpeg", [
            "-v", "error", "-nostdin", *inputs, "-ss", str(edit.start),
            "-i", str(original), *duration, "-map_metadata", "-1", "-map_chapters", "-1", "-threads", "2",
            *codecs, str(destination),
        ], timeout=115)
        length = await media_command("ffprobe", [
            "-v", "error", *inputs, "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", str(destination),
        ], timeout=10)
        seconds = float(length)
        if not math.isfinite(seconds) or seconds <= 0:
            raise ValueError
    except ValueError:
        destination.unlink(missing_ok=True)
        raise HTTPException(422, "截取后的媒体为空") from None
    except BaseException:
        destination.unlink(missing_ok=True)
        raise
    return {"path": str(destination), "duration": math.ceil(seconds), "size": destination.stat().st_size}
