import asyncio
import hmac
import ipaddress
import logging
import struct
import time
from dataclasses import dataclass

import httpx
from socksio.exceptions import ProtocolError

from panel.node_runtime import NodeProcesses, NodeUnavailable, RunningNode
from panel.store import Store


log = logging.getLogger(__name__)
SUCCEEDED = b"\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00"
FAILED = b"\x05\x01\x00\x01\x00\x00\x00\x00\x00\x00"
EGRESS_PROBE_URL = "https://api.ipify.org"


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


async def proxy_get(client: httpx.AsyncClient, url: str, **kwargs) -> httpx.Response:
    opening_stream = None

    async def track_connection(event, info):
        nonlocal opening_stream
        if event.endswith(".connect_tcp.complete"):
            opening_stream = info["return_value"]
        elif event.endswith(".start_tls.complete"):
            opening_stream = None

    try:
        return await client.get(url, extensions={"trace": track_connection}, **kwargs)
    except ProtocolError:
        raise RouteUnavailable("代理返回了无效的 SOCKS5 握手响应") from None
    finally:
        # A failed SOCKS handshake can leave the stream outside the HTTP connection pool.
        if opening_stream is not None:
            await opening_stream.aclose()


class ResinClient:
    def __init__(self, gateway: dict) -> None:
        self.gateway = gateway

    def username(self, account_id: str | None) -> str:
        platform = self.gateway["platform"]
        return f"{platform}.{account_id}" if account_id is not None else platform

    async def dial(self, account_id: str, host: str, port: int):
        return await socks_connect(
            self.gateway["host"], self.gateway["port"], self.username(account_id),
            self.gateway["proxy_token"], host, port,
        )

    def _client(self, account_id: str | None) -> httpx.AsyncClient:
        host = self.gateway["host"]
        if ":" in host:
            host = f"[{host}]"
        proxy = httpx.Proxy(
            f"socks5h://{host}:{self.gateway['port']}",
            auth=(self.username(account_id), self.gateway["proxy_token"]),
        )
        return httpx.AsyncClient(proxy=proxy, timeout=6, trust_env=False)

    async def egress_ip(self, account_id: str | None = None) -> str:
        try:
            async with asyncio.timeout(8), self._client(account_id) as client:
                response = await proxy_get(client, EGRESS_PROBE_URL)
                response.raise_for_status()
                address = str(ipaddress.ip_address(response.text.strip()))
                if not public_address(address):
                    raise ValueError
                return address
        except (TimeoutError, httpx.TimeoutException):
            raise RouteUnavailable("SOCKS5 代理检测超时") from None
        except httpx.ProxyError:
            raise RouteUnavailable("SOCKS5 认证失败或代理无法建立目标连接") from None
        except (httpx.HTTPError, ValueError):
            raise RouteUnavailable("无法通过 SOCKS5 代理确认出口 IP") from None

    async def resolve(self, account_id: str, host: str) -> tuple[str, int]:
        try:
            async with self._client(account_id) as client:
                for query_type, record_type in (("A", 1), ("AAAA", 28)):
                    response = await proxy_get(
                        client, "https://1.1.1.1/dns-query",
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


class NodeClient(ResinClient):
    def __init__(self, processes: NodeProcesses, node: dict, identity: tuple[str, str], running: RunningNode) -> None:
        super().__init__({"id": node["id"], "host": "127.0.0.1", "port": running.port, "proxy_token": running.password})
        self.processes = processes
        self.node = node
        self.identity = identity
        self.running = running
        self.process_lock = asyncio.Lock()
        self.closed = False

    def username(self, account_id: str | None) -> str:
        return "account"

    async def ensure_process(self) -> None:
        async with self.process_lock:
            if self.closed:
                raise RouteUnavailable("代理连接已关闭")
            if self.running.process.returncode is None:
                return
            try:
                identity, running = await self.processes.acquire(self.node)
            except NodeUnavailable as error:
                raise RouteUnavailable(str(error)) from None
            old_identity, old = self.identity, self.running
            self.identity, self.running = identity, running
            self.gateway.update(port=running.port, proxy_token=running.password)
            await self.processes.release(old_identity, old)

    async def dial(self, account_id: str, host: str, port: int):
        await self.ensure_process()
        return await super().dial(account_id, host, port)

    async def egress_ip(self, account_id: str | None = None) -> str:
        await self.ensure_process()
        return await super().egress_ip(account_id)

    async def resolve(self, account_id: str, host: str) -> tuple[str, int]:
        await self.ensure_process()
        return await super().resolve(account_id, host)

    async def close(self) -> None:
        async with self.process_lock:
            if not self.closed:
                self.closed = True
                await self.processes.release(self.identity, self.running)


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

    def _verify(self, exit_ip: str) -> None:
        if self.exit_ip != exit_ip:
            self._abort_tunnels()
        self.exit_ip = exit_ip
        self.changed_at = time.time()
        self.status = "verified"
        self.reason = None

    def _block(self, reason: str) -> None:
        self._abort_tunnels()
        self.status = "blocked"
        self.reason = reason

    async def open(self, host: str, port: int, downstream: asyncio.StreamWriter | None = None):
        async with self.lock:
            if self.closed:
                raise RouteUnavailable("账号代理已关闭")
            self.ready.clear()
            writer = None
            try:
                async with asyncio.timeout(15):
                    target = await self.destination(host, port)
                    reader, writer = await self.resin.dial(self.account_id, target, port)
                    self._verify(await self.resin.egress_ip(self.account_id))
                    self.tunnels[writer] = Tunnel(downstream, writer)
                    return reader, writer
            except InvalidDestination:
                raise
            except (RouteUnavailable, OSError, asyncio.IncompleteReadError) as error:
                if writer:
                    writer.close()
                reason = str(error) if isinstance(error, RouteUnavailable) else "Resin 连接中断"
                self._block(reason)
                raise RouteUnavailable(reason) from None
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
                if await self.resin.egress_ip(self.account_id) != self.exit_ip:
                    raise RouteUnavailable("代理已更换出口，正在等待连接恢复")
                self.changed_at = time.time()
            except RouteUnavailable as error:
                self._block(str(error))

    def release(self, writer: asyncio.StreamWriter) -> None:
        self.tunnels.pop(writer, None)
        writer.close()

    async def probe(self) -> dict:
        async with self.lock:
            if self.closed:
                raise RouteUnavailable("账号代理已关闭")
            self.ready.clear()
            try:
                self._verify(await self.resin.egress_ip(self.account_id))
            except RouteUnavailable as error:
                self._block(str(error))
                raise
            finally:
                self.ready.set()
            return self.snapshot()

    async def reconfigure(self, gateway: dict) -> None:
        async with self.lock:
            route_fields = ("host", "port", "platform", "proxy_token")
            if self.closed or all(self.resin.gateway[field] == gateway[field] for field in route_fields):
                return
            self._abort_tunnels()
            self.cache.clear()
            self.resin = ResinClient(gateway)
            self.exit_ip = self.changed_at = self.reason = None
            self.status = "pending"

    async def close(self) -> None:
        async with self.lock:
            if self.closed:
                return
            self.closed = True
            self._abort_tunnels()
            self.ready.set()
            if isinstance(self.resin, NodeClient):
                await self.resin.close()


class Broker:
    def __init__(self, store: Store) -> None:
        self.store = store
        self.routes: dict[str, AccountRoute] = {}
        self.server: asyncio.Server | None = None
        self.monitor_task: asyncio.Task | None = None
        self.clients: set[asyncio.Task] = set()
        self.node_processes = NodeProcesses()

    async def start(self, host: str, port: int) -> None:
        self.server = await asyncio.start_server(self.handle, host, port)
        self.monitor_task = asyncio.create_task(self.watch())

    def bind(self, account_id: str, gateway: dict) -> AccountRoute:
        if account_id not in self.routes:
            self.routes[account_id] = AccountRoute(account_id, ResinClient(gateway))
        return self.routes[account_id]

    async def node_client(self, node: dict) -> NodeClient:
        try:
            identity, running = await self.node_processes.acquire(node)
        except NodeUnavailable as error:
            raise RouteUnavailable(str(error)) from None
        return NodeClient(self.node_processes, node, identity, running)

    async def account_route(self, account: dict) -> AccountRoute:
        identity = account["id"]
        if current := self.routes.get(identity):
            return current
        if node_id := account.get("proxy_node_id"):
            node = self.store.proxy_node(node_id, secrets=True)
            if node is None:
                raise RouteUnavailable("绑定的代理节点不存在")
            route = AccountRoute(identity, await self.node_client(node))
            self.routes[identity] = route
            return route
        gateway = self.store.gateway(account["gateway_id"], secrets=True) if account.get("gateway_id") else None
        if gateway is None:
            raise RouteUnavailable("请先绑定一个代理出口")
        return self.bind(identity, gateway)

    async def reconfigure_gateway(self, gateway_id: str) -> None:
        routes = [route for route in self.routes.values()
                  if not isinstance(route.resin, NodeClient) and route.resin.gateway["id"] == gateway_id]
        if routes and (gateway := self.store.gateway(gateway_id, secrets=True)):
            await asyncio.gather(*(route.reconfigure(gateway) for route in routes))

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
        await self.node_processes.stop()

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
