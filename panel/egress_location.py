import asyncio
import ipaddress
import time
from collections import OrderedDict

import httpx
from fastapi import APIRouter, HTTPException, Request

from panel.resin import public_address


router = APIRouter()
Location = dict[str, str | None]
UNKNOWN: Location = {"location": None, "country_code": None}
locations: OrderedDict[str, tuple[float, Location]] = OrderedDict()
pending: dict[str, asyncio.Task] = {}


async def lookup(address: str) -> Location:
    try:
        async with asyncio.timeout(3), httpx.AsyncClient(timeout=2, trust_env=False) as http:
            response = await http.get(
                f"https://ipwho.is/{address}",
                params={"lang": "zh-CN", "fields": "success,country,country_code,region,city"},
            )
            response.raise_for_status()
            data = response.json()
            if data.get("success") is True:
                names = (data.get(field) for field in ("country", "region", "city"))
                region = " · ".join(dict.fromkeys(name.strip() for name in names if isinstance(name, str) and name.strip()))
                code = data.get("country_code")
                if not isinstance(code, str) or len(code) != 2 or not code.isascii() or not code.isalpha():
                    code = None
                return {"location": region[:140] or None, "country_code": code.upper() if code else None}
    except (TimeoutError, httpx.HTTPError, ValueError, AttributeError):
        return UNKNOWN
    return UNKNOWN


async def cache_location(address: str) -> Location:
    try:
        region = await lookup(address)
        locations[address] = (time.monotonic() + (86400 if region != UNKNOWN else 600), region)
        locations.move_to_end(address)
        if len(locations) > 2048:
            locations.popitem(last=False)
        return region
    finally:
        pending.pop(address, None)


@router.get("/egress-location")
async def egress_location(request: Request, ip: str):
    if request.app.state.panel.settings.mode == "demo":
        return {"location": "演示地区 · 新加坡", "country_code": "SG"}
    try:
        address = str(ipaddress.ip_address(ip))
        if not public_address(address):
            raise ValueError
    except ValueError:
        raise HTTPException(422, "出口 IP 无效") from None
    cached = locations.get(address)
    if cached and cached[0] > time.monotonic():
        locations.move_to_end(address)
        return cached[1]
    task = pending.get(address)
    if task is None:
        if len(pending) >= 16:
            return UNKNOWN
        task = pending[address] = asyncio.create_task(cache_location(address))
    return await asyncio.shield(task)
