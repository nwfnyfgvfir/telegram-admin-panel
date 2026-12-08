import asyncio
import hmac
import ipaddress
import logging
import struct
import time
import uuid
from dataclasses import dataclass
from urllib.parse import quote

import httpx

from panel.store import Store


log = logging.getLogger(__name__)
SUCCEEDED = b"\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00"
FAILED = b"\x05\x01\x00\x01\x00\x00\x00\x00\x00\x00"


class RouteUnavailable(Exception):
    pass


class InvalidDestination(Exception):
    pass


def encode_address(host: str, port: int) -> bytes:
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        label = host.encode("idna")
        if not 1 <= len(label) <= 253:
            raise InvalidDestination
        address = b"\x03" + bytes([len(label)]) + label
    else:
        address = (b"\x01" if ip.version == 4 else b"\x04") + ip.packed
    return address + struct.pack("!H", port)


async def read_address(reader: asyncio.StreamReader, kind: int) -> tuple[str, int]:
    if kind == 1:
        host = str(ipaddress.IPv4Address(await reader.readexactly(4)))
    elif kind == 4:
        host = str(ipaddress.IPv6Address(await reader.readexactly(16)))
    elif kind == 3:
        length = (await reader.readexactly(1))[0]
        host = (await reader.readexactly(length)).decode("ascii")
    else:
        raise InvalidDestination
    port = struct.unpack("!H", await reader.readexactly(2))[0]
    return host, port


async def socks_connect(
    proxy_host: str, proxy_port: int, username: str, password: str, host: str, port: int,
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    encoded_user = username.encode()
    encoded_pass = password.encode()
    if not (1 <= len(encoded_user) <= 255 and 1 <= len(encoded_pass) <= 255):
        raise RouteUnavailable("代理凭据长度无效")
    reader, writer = await asyncio.open_connection(proxy_host, proxy_port)
    try:
        writer.write(b"\x05\x01\x02")
        await writer.drain()
        if await reader.readexactly(2) != b"\x05\x02":
            raise RouteUnavailable("代理未接受 SOCKS5 凭据认证")
        writer.write(bytes([1, len(encoded_user)]) + encoded_user + bytes([len(encoded_pass)]) + encoded_pass)
        await writer.drain()
        if await reader.readexactly(2) != b"\x01\x00":
            raise RouteUnavailable("代理认证失败")
        writer.write(b"\x05\x01\x00" + encode_address(host, port))
        await writer.drain()
        version, status, reserved, kind = await reader.readexactly(4)
        if (version, status, reserved) != (5, 0, 0):
            raise RouteUnavailable("代理未能建立目标连接")
        await read_address(reader, kind)
        return reader, writer
    except BaseException:
        writer.close()
        raise


async def receive_connect(reader: asyncio.StreamReader) -> tuple[str, int]:
    version, command, reserved, kind = await reader.readexactly(4)
    if (version, command, reserved) != (5, 1, 0):
        raise InvalidDestination
    return await read_address(reader, kind)


async def copy_streams(
    left_reader: asyncio.StreamReader,
    left_writer: asyncio.StreamWriter,
    right_reader: asyncio.StreamReader,
    right_writer: asyncio.StreamWriter,
    ready: asyncio.Event | None = None,
) -> None:
    async def copy(source: asyncio.StreamReader, target: asyncio.StreamWriter) -> None:
        while data := await source.read(65536):
            if ready:
                await ready.wait()
            if target.is_closing():
                return
            target.write(data)
            await target.drain()

    tasks = [asyncio.create_task(copy(left_reader, right_writer)), asyncio.create_task(copy(right_reader, left_writer))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def public_address(address: str) -> bool:
    ip = ipaddress.ip_address(address)
    return ip.is_global and not ip.is_multicast


class ResinClient:
    def __init__(self, gateway: dict, http: httpx.AsyncClient) -> None:
        self.gateway = gateway
        self.http = http
        self.platform_id: str | None = None

    async def get(self, path: str, params: dict | None = None) -> dict | list:
        url = f"{self.gateway['admin_url']}/api/v1/{path}"
        try:
            response = await self.http.get(
                url, params=params, headers={"Authorization": f"Bearer {self.gateway['admin_token']}"},
            )
            response.raise_for_status()
            return response.json()
        except (httpx.HTTPError, ValueError):
            raise RouteUnavailable("Resin 管理接口不可用或凭据无效") from None

    async def platform(self) -> str:
        if self.platform_id is None:
            name = self.gateway["platform"]
            payload = await self.get("platforms", {"keyword": name, "limit": 100})
            items = payload if isinstance(payload, list) else payload.get("items", [])
            for item in items:
                if item.get("name") == name:
                    try:
                        self.platform_id = str(uuid.UUID(item["id"]))
                        break
                    except (ValueError, KeyError, TypeError):
                        raise RouteUnavailable("Resin 返回的平台标识无效") from None
            else:
                raise RouteUnavailable("Resin 平台不存在")
        return self.platform_id

    async def lease(self, account_id: str) -> str:
        platform_id = await self.platform()
        payload = await self.get(f"platforms/{platform_id}/leases/{quote(account_id, safe='')}")
        try:
            if payload["account"] != account_id or payload["platform_id"] != platform_id:
                raise ValueError
            address = ipaddress.ip_address(payload["egress_ip"])
            if not public_address(str(address)):
                raise ValueError
            return str(address)
        except (KeyError, TypeError, ValueError):
            raise RouteUnavailable("Resin 出口租约无法核对") from None

    def username(self, account_id: str) -> str:
        return f"{self.gateway['platform']}.{account_id}"

    async def dial(self, account_id: str, host: str, port: int):
        return await socks_connect(
            self.gateway["host"], self.gateway["port"], self.username(account_id),
            self.gateway["proxy_token"], host, port,
        )

    async def resolve(self, account_id: str, host: str) -> tuple[str, int]:
        literal = self.gateway["host"]
        if ":" in literal:
            literal = f"[{literal}]"
        proxy = httpx.Proxy(
            f"socks5://{literal}:{self.gateway['port']}",
            auth=(self.username(account_id), self.gateway["proxy_token"]),
        )
        try:
            async with httpx.AsyncClient(proxy=proxy, timeout=6, trust_env=False) as client:
                for query_type, record_type in (("A", 1), ("AAAA", 28)):
                    response = await client.get(
                        "https://1.1.1.1/dns-query",
                        params={"name": host, "type": query_type}, headers={"accept": "application/dns-json"},
                    )
                    response.raise_for_status()
                    data = response.json()
                    if data.get("Status") != 0:
                        break
                    for answer in data.get("Answer", []):
                        if answer.get("type") != record_type:
                            continue
                        ip = str(ipaddress.ip_address(answer["data"]))
                        if public_address(ip):
                            return ip, min(90, max(0, int(answer.get("TTL", 0))))
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            raise RouteUnavailable("代理出口的 DNS 查询失败") from None
        raise InvalidDestination


@dataclass
class Tunnel:
    incoming: asyncio.StreamWriter | None
    outgoing: asyncio.StreamWriter

    def abort(self) -> None:
        self.outgoing.transport.abort()
        if self.incoming:
            self.incoming.transport.abort()


class AccountRoute:
    def __init__(self, account_id: str, resin: ResinClient) -> None:
        self.account_id = account_id
        self.resin = resin
        self.lock = asyncio.Lock()
        self.ready = asyncio.Event()
        self.tunnels: dict[asyncio.StreamWriter, Tunnel] = {}
        self.cache: dict[str, tuple[str, float]] = {}
        self.exit_ip: str | None = None
        self.changed_at: float | None = None
        self.status = "pending"
        self.reason: str | None = None
        self.closed = False

    def snapshot(self) -> dict:
        return {"status": self.status, "ip": self.exit_ip, "checked_at": self.changed_at, "reason": self.reason}

    async def destination(self, host: str, port: int) -> str:
        if not 1 <= port <= 65535:
            raise InvalidDestination
        try:
            ip = str(ipaddress.ip_address(host))
        except ValueError:
            host = host.rstrip(".").lower()
            if "." not in host or host.endswith((".localhost", ".local", ".internal", ".test", ".invalid", ".onion")):
                raise InvalidDestination from None
            cached = self.cache.get(host)
            if cached and cached[1] > time.monotonic():
                return cached[0]
            ip, ttl = await self.resin.resolve(self.account_id, host)
            if len(self.cache) >= 512:
                self.cache.clear()
            self.cache[host] = (ip, time.monotonic() + ttl)
        if not public_address(ip):
            raise InvalidDestination
        return ip

    def _abort_tunnels(self) -> None:
        for tunnel in self.tunnels.values():
            tunnel.abort()
        self.tunnels.clear()

    async def open(self, host: str, port: int, downstream: asyncio.StreamWriter | None = None):
        async with self.lock:
            if self.closed:
                raise RouteUnavailable("账号代理已关闭")
            self.ready.clear()
            writer = None
            try:
                async with asyncio.timeout(15):
                    target = await self.destination(host, port)
                    await self.resin.platform()
                    reader, writer = await self.resin.dial(self.account_id, target, port)
                    exit_ip = await self.resin.lease(self.account_id)
                    if self.exit_ip != exit_ip:
                        self._abort_tunnels()
                    self.exit_ip = exit_ip
                    self.changed_at = time.time()
                    self.status = "verified"
                    self.reason = None
                    self.tunnels[writer] = Tunnel(downstream, writer)
                    return reader, writer
            except InvalidDestination:
                raise
            except (RouteUnavailable, OSError, asyncio.IncompleteReadError) as error:
                if writer:
                    writer.close()
                self._abort_tunnels()
                self.status = "blocked"
                self.reason = str(error) if isinstance(error, RouteUnavailable) else "Resin 连接中断"
                raise RouteUnavailable(self.reason) from None
            except asyncio.CancelledError:
                if writer:
                    writer.close()
                self._abort_tunnels()
                raise
            finally:
                self.ready.set()

    async def monitor(self) -> None:
        async with self.lock:
            if not self.tunnels or self.closed:
                return
            try:
                lease = await self.resin.lease(self.account_id)
                if lease != self.exit_ip:
                    raise RouteUnavailable("Resin 已更换出口，正在等待连接恢复")
                self.changed_at = time.time()
            except RouteUnavailable as error:
                self._abort_tunnels()
                self.status = "blocked"
                self.reason = str(error)

    def release(self, writer: asyncio.StreamWriter) -> None:
        self.tunnels.pop(writer, None)
        writer.close()

    async def probe(self) -> dict:
        _, writer = await self.open("1.1.1.1", 443)
        self.release(writer)
        return self.snapshot()

    async def close(self) -> None:
        async with self.lock:
            self.closed = True
            self._abort_tunnels()
            self.ready.set()


class Broker:
    def __init__(self, store: Store) -> None:
        self.store = store
        self.routes: dict[str, AccountRoute] = {}
        self.http = httpx.AsyncClient(timeout=5, trust_env=False)
        self.server: asyncio.Server | None = None
        self.monitor_task: asyncio.Task | None = None
        self.clients: set[asyncio.Task] = set()

    async def start(self, host: str, port: int) -> None:
        self.server = await asyncio.start_server(self.handle, host, port)
        self.monitor_task = asyncio.create_task(self.watch())

    def bind(self, account_id: str, gateway: dict) -> AccountRoute:
        if account_id not in self.routes:
            self.routes[account_id] = AccountRoute(account_id, ResinClient(gateway, self.http))
        return self.routes[account_id]

    async def remove(self, account_id: str) -> None:
        if route := self.routes.pop(account_id, None):
            await route.close()

    async def stop(self) -> None:
        if self.server:
            self.server.close()
            await self.server.wait_closed()
        if self.monitor_task:
            self.monitor_task.cancel()
            await asyncio.gather(self.monitor_task, return_exceptions=True)
        await asyncio.gather(*(self.remove(account_id) for account_id in list(self.routes)))
        active = list(self.clients)
        for task in active:
            task.cancel()
        await asyncio.gather(*active, return_exceptions=True)
        await self.http.aclose()

    async def watch(self) -> None:
        while True:
            await asyncio.sleep(5)
            await asyncio.gather(*(route.monitor() for route in list(self.routes.values())))

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        self.clients.add(task)
        try:
            await self._handle(reader, writer)
        finally:
            self.clients.discard(task)

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        route = None
        upstream_writer = None
        authenticating = True
        try:
            async with asyncio.timeout(20):
                version, count = await reader.readexactly(2)
                if version != 5 or 2 not in await reader.readexactly(count):
                    writer.write(b"\x05\xff")
                    await writer.drain()
                    return
                writer.write(b"\x05\x02")
                await writer.drain()
                version, length = await reader.readexactly(2)
                account_id = (await reader.readexactly(length)).decode("ascii")
                password_size = (await reader.readexactly(1))[0]
                password = await reader.readexactly(password_size)
                route = self.routes.get(account_id)
                expected = self.store.account_key(account_id, "socks").encode()
                if version != 1 or route is None or not hmac.compare_digest(password, expected):
                    writer.write(b"\x01\x01")
                    await writer.drain()
                    return
                writer.write(b"\x01\x00")
                await writer.drain()
                authenticating = False
                host, port = await receive_connect(reader)
                upstream_reader, upstream_writer = await route.open(host, port, writer)
                writer.write(SUCCEEDED)
                await writer.drain()
            await copy_streams(reader, writer, upstream_reader, upstream_writer, route.ready)
        except (OSError, RouteUnavailable, InvalidDestination, asyncio.IncompleteReadError, UnicodeError):
            if not authenticating and upstream_writer is None and not writer.is_closing():
                writer.write(FAILED)
                try:
                    await writer.drain()
                except OSError:
                    pass
        finally:
            if route and upstream_writer:
                route.release(upstream_writer)
            writer.close()


async def chromium_bridge(host: str, port: int, account_id: str, token: str) -> asyncio.Server:
    async def on_connect(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        upstream = None
        try:
            async with asyncio.timeout(22):
                version, count = await reader.readexactly(2)
                if version != 5 or 0 not in await reader.readexactly(count):
                    writer.write(b"\x05\xff")
                    await writer.drain()
                    return
                writer.write(b"\x05\x00")
                await writer.drain()
                target, target_port = await receive_connect(reader)
                remote_reader, upstream = await socks_connect(host, port, account_id, token, target, target_port)
                writer.write(SUCCEEDED)
                await writer.drain()
            await copy_streams(reader, writer, remote_reader, upstream)
        except (OSError, RouteUnavailable, InvalidDestination, asyncio.IncompleteReadError, UnicodeError):
            if upstream is None and not writer.is_closing():
                writer.write(FAILED)
                try:
                    await writer.drain()
                except OSError:
                    pass
        finally:
            if upstream:
                upstream.close()
            writer.close()

    return await asyncio.start_server(on_connect, "127.0.0.1", 0)
