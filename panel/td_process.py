"""One TDLib JSON client and its private database per process."""

import asyncio
import base64
import json
import os
import sys
from pathlib import Path

import tdjson

from panel.device import validate_tdlib_device


def emit(message: dict) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def receive_command() -> dict | None:
    line = sys.stdin.buffer.readline()
    return json.loads(line) if line else None


async def main() -> None:
    settings = receive_command()
    if not settings:
        return
    root = Path(settings["directory"])
    database = root / "tdlib"
    files = root / "files"
    for directory in (database, files):
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)

    tdjson.td_execute(b'{"@type":"setLogVerbosityLevel","new_verbosity_level":0}')
    client = tdjson.td_create_client_id()

    def send(request: dict) -> None:
        tdjson.td_send(client, json.dumps(request, ensure_ascii=True).encode())

    proxy = settings["proxy"]
    try:
        device = validate_tdlib_device(settings["device"])
    except (KeyError, ValueError) as error:
        emit({"@type": "runtimeError", "message": "TDLib 设备指纹无效", "reason": str(error)})
        return
    send({"@type": "setNetworkType", "type": {"@type": "networkTypeNone"}, "@extra": "network-off"})
    send({
        "@type": "addProxy",
        "proxy": {
            "@type": "proxy", "server": proxy["host"], "port": proxy["port"],
            "type": {"@type": "proxyTypeSocks5", "username": proxy["username"], "password": proxy["password"]},
        },
        "enable": True, "comment": "", "@extra": "proxy",
    })
    send({
        "@type": "setTdlibParameters",
        "use_test_dc": settings["test_dc"],
        "database_directory": str(database),
        "files_directory": str(files),
        "database_encryption_key": base64.b64encode(base64.urlsafe_b64decode(settings["database_key"])).decode(),
        "use_file_database": True,
        "use_chat_info_database": True,
        "use_message_database": True,
        "use_secret_chats": True,
        "api_id": settings["api_id"], "api_hash": settings["api_hash"],
        **device,
        "@extra": "parameters",
    })

    configured = asyncio.Event()
    failed = asyncio.Event()

    async def receive_updates() -> None:
        initialized: set[str] = set()
        while True:
            raw = await asyncio.to_thread(tdjson.td_receive, 0.25)
            if raw is None:
                continue
            obj = json.loads(raw)
            extra = obj.get("@extra")
            if extra in {"network-off", "proxy", "parameters"}:
                if obj["@type"] == "error":
                    emit({"@type": "runtimeError", "message": "TDLib 初始化失败", "reason": obj["message"]})
                    configured.set()
                    failed.set()
                    send({"@type": "close"})
                else:
                    initialized.add(extra)
                    if initialized == {"network-off", "proxy", "parameters"} and not configured.is_set():
                        emit({"@type": "runtimeDevice", "device": device})
                        send({"@type": "setNetworkType", "type": {"@type": "networkTypeOther"}})
                        configured.set()
                continue
            if obj.get("@type") == "updateAuthorizationState":
                state = obj["authorization_state"]["@type"]
                if state == "authorizationStateReady":
                    send({"@type": "getMe", "@extra": "current-user"})
                    send({"@type": "setOption", "name": "notification_group_count_max",
                          "value": {"@type": "optionValueInteger", "value": "25"}})
                elif state == "authorizationStateClosed":
                    emit(obj)
                    return
            if extra == "current-user" and obj["@type"] == "user":
                emit({"@type": "runtimeUser", "user": obj})
            elif extra:
                emit(obj)
            elif obj["@type"] != "error":
                emit(obj)

    async def read_commands() -> None:
        await configured.wait()
        if failed.is_set():
            return
        while request := await asyncio.to_thread(receive_command):
            send(request)
            if request["@type"] == "close":
                return
        send({"@type": "close"})

    receive = asyncio.create_task(receive_updates())
    commands = asyncio.create_task(read_commands())
    try:
        await receive
    finally:
        # The parent closes stdin when it receives authorizationStateClosed.
        await commands


if __name__ == "__main__":
    os.umask(0o077)
    asyncio.run(main())
