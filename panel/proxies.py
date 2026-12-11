import asyncio
import time
import uuid

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, field_validator

from panel.http import Input
from panel.proxy_config import InvalidNode, address, import_nodes, node_endpoint, replace_node_endpoint
from panel.resin import RouteUnavailable
from panel.store import LimitReached


router = APIRouter()


class NodeImport(Input):
    content: str = Field(min_length=1, max_length=196608)


class NodeRemoval(Input):
    node_ids: list[uuid.UUID] = Field(min_length=1, max_length=1000)


class NodeEdit(Input):
    name: str = Field(min_length=1, max_length=90)
    host: str | None = Field(default=None, max_length=253)
    port: int | None = Field(default=None, ge=1, le=65535)
    replacement: str | None = Field(default=None, max_length=32768)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        name = " ".join(value.split())
        if not name:
            raise ValueError("请填写节点名称")
        return name


def node_record(name: str, config: dict) -> dict:
    host, port = node_endpoint(config)
    return {"name": name, "host": host, "port": port, "config": config}


@router.post("/proxy-nodes/import", status_code=201)
async def add_nodes(request: Request, body: NodeImport):
    try:
        parsed, errors = import_nodes(body.content)
        nodes, duplicates = request.app.state.panel.store.save_proxy_nodes([node_record(name, config) for name, config in parsed])
    except InvalidNode as error:
        raise HTTPException(422, str(error)) from None
    except LimitReached:
        raise HTTPException(409, "节点池最多保存 1,000 个节点") from None
    return {"items": nodes, "duplicates": duplicates, "errors": errors}


async def reconnect_node_accounts(panel, node_id: str) -> list[str]:
    async def reconnect(account_id: str) -> str | None:
        async with panel.pool.lock(account_id):
            account = panel.store.account(account_id)
            if not account or account["proxy_node_id"] != node_id:
                return None
            active = account_id in panel.pool.active
            if not (active or account["pinned"] or account_id in panel.broker.routes):
                return None
            # The old connection is closed even if its worker cannot be reached.
            await panel.broker.remove(account_id)
            try:
                await panel.close_page(account_id)
                await panel.pool.stop_locked(account_id)
                if active or account["pinned"]:
                    await panel.pool.enqueue(account)
            except HTTPException:
                return account["name"]
        return None

    affected = [account["id"] for account in panel.store.accounts() if account["proxy_node_id"] == node_id]
    return [name for name in await asyncio.gather(*(reconnect(account) for account in affected)) if name]


@router.put("/proxy-nodes/{node_id}")
async def edit_node(request: Request, node_id: uuid.UUID, body: NodeEdit):
    panel = request.app.state.panel
    identity = str(node_id)
    async with panel.proxy_edit_lock:
        node = panel.store.proxy_node(identity, secrets=True)
        if node is None:
            raise HTTPException(404, "代理节点不存在")
        config = node["config"]
        try:
            if body.replacement and body.replacement.strip():
                parsed, failures = import_nodes(body.replacement)
                if failures or len(parsed) != 1:
                    raise InvalidNode(failures[0]["message"] if failures else "请选择一个节点替换")
                config = parsed[0][1]
            elif body.host is not None or body.port is not None:
                host = address(body.host) if body.host is not None else node["host"]
                port = body.port if body.port is not None else node["port"]
                config = replace_node_endpoint(config, host, port)
        except (ValueError, UnicodeError) as error:
            raise HTTPException(422, str(error) if isinstance(error, InvalidNode) else "节点参数格式有误") from None
        replacement = node_record(body.name, config) if config != node["config"] else None
        if not panel.store.update_proxy_node(identity, body.name, replacement):
            raise HTTPException(404, "代理节点不存在")
        unavailable = []
        if replacement:
            reconnecting = asyncio.create_task(reconnect_node_accounts(panel, identity))
            try:
                unavailable = await asyncio.shield(reconnecting)
            except asyncio.CancelledError:
                await reconnecting
                raise
        return {"node": panel.store.proxy_node(identity), "unavailable": unavailable}


@router.post("/proxy-nodes/{node_id}/check")
async def check_node(request: Request, node_id: uuid.UUID):
    panel = request.app.state.panel
    identity = str(node_id)
    async with panel.proxy_check_limit:
        node = panel.store.proxy_node(identity, secrets=True)
        if node is None:
            raise HTTPException(404, "代理节点不存在")
        if panel.settings.mode == "demo":
            return {"status": "demo", "ip": None, "latency_ms": None, "checked_at": time.time(),
                    "reason": "请在正式部署中执行出口检测"}
        client = None
        try:
            client = await panel.broker.node_client(node)
            start = time.perf_counter()
            ip = await client.egress_ip()
            result = {"status": "verified", "ip": ip, "latency_ms": round((time.perf_counter() - start) * 1000),
                      "checked_at": time.time(), "reason": None}
        except RouteUnavailable as error:
            result = {"status": "blocked", "ip": None, "latency_ms": None, "checked_at": time.time(), "reason": str(error)}
        finally:
            if client:
                await asyncio.shield(client.close())
        if not panel.store.record_proxy_check(identity, node["revision"], result):
            raise HTTPException(409, "检测期间节点配置已变更，请重新检测")
        return result


@router.delete("/proxy-nodes/{node_id}")
async def remove_node(request: Request, node_id: uuid.UUID):
    panel = request.app.state.panel
    async with panel.proxy_edit_lock:
        result = panel.store.delete_proxy_nodes([str(node_id)])
    if result["bound"]:
        raise HTTPException(409, "此节点仍绑定账号，请先为账号更换出口")
    if result["missing"]:
        raise HTTPException(404, "代理节点不存在")
    return {"deleted": True}


@router.delete("/proxy-nodes")
async def remove_nodes(request: Request, body: NodeRemoval):
    panel = request.app.state.panel
    async with panel.proxy_edit_lock:
        return panel.store.delete_proxy_nodes([str(node_id) for node_id in body.node_ids])
