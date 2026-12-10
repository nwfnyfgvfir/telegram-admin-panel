import asyncio
import contextlib
import json
import secrets
import shutil
import socket
import tempfile
from dataclasses import dataclass
from pathlib import Path


class NodeUnavailable(Exception):
    pass


@dataclass
class RunningNode:
    process: asyncio.subprocess.Process
    port: int
    password: str
    users: int = 1


def core_config(outbound: dict, port: int, password: str) -> dict:
    node = {**outbound, "tag": "node"}
    return {
        "log": {"disabled": True},
        "dns": {"servers": [{"type": "local", "tag": "system"}], "final": "system"},
        "inbounds": [{
            "type": "socks", "tag": "account-socks", "listen": "127.0.0.1", "listen_port": port,
            "users": [{"username": "account", "password": password}],
        }],
        ("endpoints" if node["type"] == "wireguard" else "outbounds"): [node],
        "route": {"final": "node", "default_domain_resolver": "system"},
    }


def xray_config(node: dict, port: int, password: str) -> dict:
    config = {
        "log": {"loglevel": "none", "access": "none"},
        "inbounds": [{
            "listen": "127.0.0.1", "port": port, "protocol": "socks",
            "settings": {"auth": "password", "users": [{"user": "account", "pass": password}]},
        }],
    }
    if "outbound" in node:
        config["outbounds"] = [node["outbound"]]
        return config
    security = node.get("security", "none")
    stream = {"network": "xhttp", "security": security, "xhttpSettings": node["xhttp"]}
    if security != "none":
        stream[f"{security}Settings"] = node["security_settings"]
    if "finalmask" in node:
        stream["finalmask"] = node["finalmask"]
    config["outbounds"] = [{
        "protocol": "vless", "streamSettings": stream,
        "settings": {"address": node["server"], "port": node["server_port"], "id": node["uuid"],
                     "flow": node.get("flow", ""), "encryption": node.get("encryption", "none")},
    }]
    return config


async def stop_process(process: asyncio.subprocess.Process) -> None:
    if process.returncode is not None:
        return
    with contextlib.suppress(ProcessLookupError):
        process.terminate()
    try:
        await asyncio.wait_for(process.wait(), 3)
    except TimeoutError:
        with contextlib.suppress(ProcessLookupError):
            process.kill()
        await process.wait()


class NodeProcesses:
    def __init__(self) -> None:
        self.running: dict[tuple[str, str], RunningNode] = {}
        self.lock = asyncio.Lock()
        self.stopping = False

    async def acquire(self, node: dict) -> tuple[tuple[str, str], RunningNode]:
        identity = (node["id"], node["revision"])
        async with self.lock:
            if self.stopping:
                raise NodeUnavailable("节点内核正在关闭")
            current = self.running.get(identity)
            if current and current.process.returncode is None:
                current.users += 1
                return identity, current
            running = await self.start(node["config"])
            self.running[identity] = running
            return identity, running

    async def release(self, identity: tuple[str, str], running: RunningNode) -> None:
        async with self.lock:
            running.users -= 1
            if running.users == 0:
                if self.running.get(identity) is running:
                    self.running.pop(identity)
                await stop_process(running.process)

    async def stop(self) -> None:
        async with self.lock:
            self.stopping = True
            processes = [running.process for running in self.running.values()]
            self.running.clear()
        await asyncio.gather(*(stop_process(process) for process in processes))

    async def start(self, config: dict) -> RunningNode:
        uses_xray = config["type"] == "vless-xhttp" or "outbound" in config
        core = "xray" if uses_xray else "sing-box"
        executable = shutil.which(core)
        if executable is None:
            raise NodeUnavailable(f"服务器缺少 {core} 节点内核，请使用包含内核的镜像")
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        password = secrets.token_urlsafe(24)
        process = None
        ready = False
        try:
            with tempfile.TemporaryDirectory(prefix="workspace-proxy-") as directory:
                path = Path(directory) / "node.json"
                build_config = xray_config if uses_xray else core_config
                path.write_text(json.dumps(build_config(config, port, password)), encoding="utf-8")
                process = await asyncio.create_subprocess_exec(
                    executable, "run", "-c", str(path), stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL, stdin=asyncio.subprocess.DEVNULL,
                )
                encoded_password = password.encode()
                authentication = b"\x01\x07account" + bytes([len(encoded_password)]) + encoded_password
                async with asyncio.timeout(4):
                    while process.returncode is None:
                        try:
                            reader, writer = await asyncio.open_connection("127.0.0.1", port)
                            try:
                                writer.write(b"\x05\x01\x02")
                                await writer.drain()
                                if await reader.readexactly(2) != b"\x05\x02":
                                    break
                                writer.write(authentication)
                                await writer.drain()
                                authenticated = await reader.readexactly(2) == b"\x01\x00"
                            finally:
                                writer.close()
                                with contextlib.suppress(OSError):
                                    await writer.wait_closed()
                            if authenticated:
                                ready = True
                                return RunningNode(process, port, password)
                            break
                        except (ConnectionRefusedError, asyncio.IncompleteReadError):
                            await asyncio.sleep(0.05)
            raise NodeUnavailable("节点内核拒绝了此配置，请核对协议和传输参数")
        except TimeoutError:
            raise NodeUnavailable("节点内核启动超时") from None
        except OSError:
            raise NodeUnavailable("无法启动节点内核") from None
        finally:
            if process and not ready:
                await stop_process(process)
