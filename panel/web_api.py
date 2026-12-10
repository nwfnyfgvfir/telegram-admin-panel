import asyncio
import contextlib
import hashlib
import json
import time
import uuid
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import Field
from websockets.asyncio.client import connect as websocket_connect
from websockets.exceptions import WebSocketException

from panel.device import browser_device
from panel.http import COOKIE, AccountId, Input, safe_json, stream_response, unexpired, valid_origin
from panel.telegram_api import deduplicate_message, td, text_message


router = APIRouter()
sockets = APIRouter()


def checked_url(value, secure: bool = True) -> str:
    if isinstance(value, dict):
        value = value.get("url")
    if isinstance(value, str):
        try:
            url = urlsplit(value)
            schemes = {"https"} if secure else {"http", "https"}
            if url.scheme in schemes and url.hostname and url.username is None and url.password is None:
                return value
        except ValueError:
            pass
    raise HTTPException(422, "网页地址无效或未使用所需的 HTTPS 协议")


async def require_browser(panel, account: str) -> None:
    await panel.pool.require(account)
    if panel.settings.mode == "demo":
        raise HTTPException(409, "需要真实账号和 Resin 出口才能打开网页")


async def launch(panel, account: str, url: str, kind: str, **metadata) -> dict:
    await require_browser(panel, account)
    checked_url(url, secure=kind != "page")
    mini_spec = {}
    if kind == "mini":
        profile = await panel.pool.call(account, td("getMe"))
        mini_spec = {"bot_user_id": metadata.get("bot_user_id"), "telegram_user_id": profile["id"],
                     "keyboard_launch": bool(metadata.get("keyboard_launch"))}
    previous = panel.pages.get(account)
    if previous:
        await release(panel, account, previous["id"])
    device = panel.store.account_device(account)
    if not device:
        raise HTTPException(404, "账号不存在")
    page_id = str(uuid.uuid4())
    async with panel.pool.lock(account), panel.page_lock:
        if panel.store.account(account) is None:
            raise HTTPException(404, "账号不存在")
        present = panel.pages.get(account)
        if present is not None:
            raise HTTPException(409, "此账号正在打开另一个网页")
        hostname = urlsplit(url).hostname
        page = {
            "id": page_id, "created": time.monotonic(), "kind": kind, "attached": False, "status": "queued",
            "spec": {"url": url, "kind": kind, "socks_token": panel.store.account_key(account, "socks"),
                     "storage_key": panel.store.account_key(account, "browser"), **browser_device(device), **mini_spec},
            **metadata,
        }
        panel.pages[account] = page
        panel.pool.browser_accounts.add(account)
        await panel.start_queued_pages()
    if page["status"] == "blocked":
        await panel.close_page(account, page_id)
        raise HTTPException(503, page["reason"])
    return {"id": page_id, "account_id": account, "kind": kind, "hostname": hostname, "status": page["status"]}


class OpenExternal(Input):
    url: str = Field(min_length=1, max_length=8192)


@router.post("/accounts/{account_id}/web")
async def open_external(request: Request, account: AccountId, body: OpenExternal):
    return await launch(request.app.state.panel, account, body.url, "page")


class OpenMiniApp(Input):
    bot_user_id: int | None = None
    chat_id: int = 0
    start_parameter: str = Field(default="", max_length=512)
    short_name: str = Field(default="", max_length=200)
    write_access: bool = False


def web_parameters() -> dict:
    return td("webAppOpenParameters", application_name="web", mode=td("webAppOpenModeFullSize"))


@router.post("/accounts/{account_id}/mini-app")
async def mini_app(request: Request, account: AccountId, body: OpenMiniApp):
    panel = request.app.state.panel
    await require_browser(panel, account)
    if not body.bot_user_id:
        raise HTTPException(422, "请指定机器人的 Telegram 用户 ID")
    if body.short_name:
        method = td("getWebAppLinkUrl", chat_id=body.chat_id, bot_user_id=body.bot_user_id,
                    web_app_short_name=body.short_name, start_parameter=body.start_parameter,
                    allow_write_access=body.write_access, parameters=web_parameters())
    else:
        method = td("getMainWebApp", chat_id=body.chat_id, bot_user_id=body.bot_user_id,
                    start_parameter=body.start_parameter, parameters=web_parameters())
    application = await panel.pool.call(account, method)
    return await launch(panel, account, checked_url(application.get("url")), "mini", bot_user_id=body.bot_user_id)


class BotButton(Input):
    row: int = Field(ge=0, le=100)
    column: int = Field(ge=0, le=100)
    operation_id: uuid.UUID = Field(default_factory=uuid.uuid4)
    authorize_login: bool = False
    write_access: bool = False


@router.post("/accounts/{account_id}/chats/{chat_id}/messages/{message_id}/button")
async def bot_button(request: Request, account: AccountId, chat_id: int, message_id: int, body: BotButton):
    panel = request.app.state.panel
    message = await panel.pool.call(account, td("getMessage", chat_id=chat_id, message_id=message_id))
    try:
        markup = message["reply_markup"]
        button = markup["rows"][body.row][body.column]
        action = button["type"]
    except (KeyError, TypeError, IndexError):
        raise HTTPException(404, "该机器人按钮已不可用") from None
    kind = action["@type"]
    if kind == "keyboardButtonTypeText" and markup.get("@type") == "replyMarkupShowKeyboard":
        return await deduplicate_message(
            panel, account, chat_id, str(body.operation_id),
            td("sendMessage", chat_id=chat_id, topic_id=message.get("topic_id"),
               input_message_content=text_message(button["text"], clear_draft=False)),
        )
    if kind == "keyboardButtonTypeWebApp":
        await require_browser(panel, account)
        bot_user_id = message.get("sender_id", {}).get("user_id")
        if not bot_user_id:
            raise HTTPException(422, "无法确认小程序所属机器人")
        result = await panel.pool.call(account, td(
            "getWebAppUrl", bot_user_id=bot_user_id, url=action["url"], parameters=web_parameters(),
        ))
        return {"web": await launch(
            panel, account, checked_url(result["url"]), "mini", bot_user_id=bot_user_id,
            keyboard_launch=True, button_text=button["text"],
        )}
    if kind == "inlineKeyboardButtonTypeCallback":
        result = await panel.pool.call(account, td(
            "getCallbackQueryAnswer", chat_id=chat_id, message_id=message_id,
            payload=td("callbackQueryPayloadData", data=action["data"]),
        ))
        return {"answer": safe_json(result)}
    if kind == "inlineKeyboardButtonTypeWebApp":
        await require_browser(panel, account)
        sender = message.get("sender_id", {})
        bot_user_id = message.get("via_bot_user_id") or sender.get("user_id")
        if not bot_user_id:
            raise HTTPException(422, "无法确认小程序所属机器人")
        result = await panel.pool.call(account, td(
            "openWebApp", chat_id=chat_id, bot_user_id=bot_user_id, url=action["url"],
            parameters=web_parameters(),
        ))
        return {"web": await launch(
            panel, account, checked_url(result["url"]), "mini", bot_user_id=bot_user_id,
            launch_id=result.get("launch_id"),
        )}
    if kind == "inlineKeyboardButtonTypeUrl":
        return {"web": await launch(panel, account, action["url"], "page")}
    if kind == "inlineKeyboardButtonTypeLoginUrl":
        params = {"chat_id": chat_id, "message_id": message_id, "button_id": action["id"]}
        if body.authorize_login:
            grant = await panel.pool.call(account, td("getLoginUrl", **params, allow_write_access=body.write_access))
            return {"web": await launch(panel, account, checked_url(grant["url"]), "page")}
        info = await panel.pool.call(account, td("getLoginUrlInfo", **params))
        if info["@type"] == "loginUrlInfoOpen":
            return {"web": await launch(panel, account, checked_url(info["url"]), "page")}
        return {"login": {"domain": info.get("domain"), "request_write_access": info.get("request_write_access", False)}}
    if kind == "inlineKeyboardButtonTypeBuy":
        return {"invoice": {"chat_id": chat_id, "message_id": message_id}}
    raise HTTPException(422, "这个机器人按钮需要其他的 Telegram 操作入口")


class MiniAppData(Input):
    data: str = Field(min_length=1, max_length=4096)


@router.post("/accounts/{account_id}/web/{page_id}/data")
async def mini_data(request: Request, account: AccountId, page_id: uuid.UUID, body: MiniAppData):
    panel = request.app.state.panel
    page = panel.pages.get(account)
    if not page or page["id"] != str(page_id) or page["kind"] != "mini" or not page.get("keyboard_launch"):
        raise HTTPException(409, "此小程序入口无法发送键盘按钮数据")
    if len(body.data.encode()) > 4096:
        raise HTTPException(422, "键盘按钮数据超过 4096 字节")
    return await panel.pool.call(account, td(
        "sendWebAppData", bot_user_id=page["bot_user_id"], button_text=page["button_text"], data=body.data,
    ))


async def contact_delivery(panel, account: str, chat: int, temporary_id: int, cursor: int) -> str:
    try:
        async with asyncio.timeout(12):
            while True:
                updates = await panel.runtime.events(account, cursor)
                cursor = updates["cursor"]
                for item in updates["items"]:
                    event = item["data"]
                    if event.get("old_message_id") != temporary_id or event.get("message", {}).get("chat_id") != chat:
                        continue
                    if event["@type"] == "updateMessageSendSucceeded":
                        return "sent"
                    if event["@type"] == "updateMessageSendFailed":
                        return "cancelled"
    except (TimeoutError, HTTPException):
        return "cancelled"


async def mini_app_rpc(panel, account: str, page: dict, command: dict) -> dict:
    kind = command.get("kind")
    bot = page.get("bot_user_id")
    if (panel.pages.get(account) is not page or page["kind"] != "mini" or not isinstance(bot, int)
            or kind not in {"check_write_access", "write_access", "phone", "custom"}):
        return {"status": "cancelled", "error": "UNAVAILABLE"}
    pool = panel.pool
    try:
        if kind == "check_write_access":
            await pool.call(account, td("canBotSendMessages", bot_user_id=bot))
            return {"status": "allowed"}
        if kind == "write_access":
            await pool.call(account, td("allowBotToSendMessages", bot_user_id=bot))
            return {"status": "allowed"}
        if kind == "phone":
            profile = await pool.call(account, td("getMe"))
            if not profile.get("phone_number") or panel.pages.get(account) is not page:
                return {"status": "cancelled"}
            chat = await pool.call(account, td("createPrivateChat", user_id=bot, force=False))
            contact = td("contact", **{field: profile.get(field, "") for field in ("phone_number", "first_name", "last_name")}, user_id=profile["id"])
            if panel.pages.get(account) is not page:
                return {"status": "cancelled"}
            state = panel.pool.active.get(account, {}).get("state") or {}
            result = await deduplicate_message(panel, account, chat["id"], command["id"], td(
                "sendMessage", chat_id=chat["id"], input_message_content=td("inputMessageContact", contact=contact),
            ))
            message = result["message"]
            if (message.get("sending_state") or {}).get("@type") == "messageSendingStatePending":
                return {"status": await contact_delivery(panel, account, chat["id"], message["id"], state.get("cursor", 0))}
            return {"status": "cancelled" if message.get("sending_state") else "sent"}
        method, params = command.get("method"), command.get("params")
        if isinstance(params, str):
            params = json.loads(params)
        if not isinstance(method, str) or not 1 <= len(method) <= 128 or not isinstance(params, dict):
            return {"error": "PARAMS_INVALID"}
        data = json.dumps(params, separators=(",", ":"))
        if len(data.encode()) > 8192:
            return {"error": "PARAMS_INVALID"}
        result = await pool.call(account, td("sendWebAppCustomRequest", bot_user_id=bot, method=method, parameters=data))
        return {"result": json.loads(result["result"])}
    except HTTPException as error:
        details = error.detail if isinstance(error.detail, dict) else {}
        if kind == "check_write_access" and (error.status_code == 404 or details.get("code") == 404):
            return {"status": "prompt"}
        return {"status": "cancelled", "error": str(details.get("message", "UNAVAILABLE"))[:200]}
    except (ValueError, KeyError):
        return {"status": "cancelled", "error": "RESPONSE_INVALID"}


async def release(panel, account: str, page_id: str) -> None:
    page = panel.pages.get(account)
    if page and page["id"] == page_id:
        await panel.close_page(account, page_id)
        if page.get("launch_id"):
            with contextlib.suppress(HTTPException):
                await panel.pool.call(account, td("closeWebApp", web_app_launch_id=page["launch_id"]))


@router.delete("/accounts/{account_id}/web/{page_id}")
async def close_page(request: Request, account: AccountId, page_id: uuid.UUID):
    await release(request.app.state.panel, account, str(page_id))
    return {"closed": True}


@router.get("/accounts/{account_id}/web/{page_id}")
async def page_status(request: Request, account: AccountId, page_id: uuid.UUID):
    panel = request.app.state.panel
    page = panel.pages.get(account)
    if not page or page["id"] != str(page_id):
        raise HTTPException(404, "网页会话已过期")
    queue = [identity for identity, item in panel.pages.items() if item["status"] == "queued"]
    return {"status": page["status"], "reason": page.get("reason"), "position": queue.index(account) + 1 if account in queue else None}

@router.get("/accounts/{account_id}/web/{page_id}/files/{download_id}")
async def web_download(request: Request, account: AccountId, page_id: uuid.UUID, download_id: uuid.UUID):
    panel = request.app.state.panel
    page = panel.pages.get(account)
    if not page or page["id"] != str(page_id):
        raise HTTPException(404, "网页下载已过期")
    return stream_response(await panel.remote.stream_file(f"{panel.remote.browser(account, str(page_id))}/files/{download_id.hex}"))


@sockets.websocket("/accounts/{account_id}/web/{page_id}/stream")
async def browser_socket(socket: WebSocket, account_id: uuid.UUID, page_id: uuid.UUID):
    panel = socket.app.state.panel
    token = socket.cookies.get(COOKIE, "")
    if not panel.store.session_valid(token) or not valid_origin(socket, panel.settings.public_origin):
        await socket.close(4401)
        return
    account = str(account_id)
    page = panel.pages.get(account)
    if not page or page["id"] != str(page_id) or page["attached"] or page["status"] != "ready":
        await socket.close(4404)
        return
    page["attached"] = True
    await socket.accept()
    endpoint = panel.remote.browser(account, str(page_id)).replace("http", "ws", 1) + "/stream"
    try:
        async with websocket_connect(
            endpoint, additional_headers={"Authorization": f"Bearer {panel.settings.internal_token}"},
            proxy=None, max_size=4 * 1024 * 1024, open_timeout=8,
        ) as upstream:
            rpc_jobs: set[asyncio.Task] = set()

            async def report_mini_rpc(command: dict) -> None:
                try:
                    async with asyncio.timeout(18):
                        result = await mini_app_rpc(panel, account, page, command)
                except TimeoutError:
                    result = {"status": "cancelled", "error": "TIMEOUT"}
                if panel.store.session_valid(token) and panel.pages.get(account) is page:
                    with contextlib.suppress(WebSocketException):
                        await upstream.send(json.dumps({"type": "mini_rpc_result", "id": command["id"], **result}))

            async def copy_to_browser():
                while True:
                    value = await socket.receive_text()
                    if panel.pages.get(account) is not page or not panel.store.session_valid(token):
                        return
                    if len(value.encode()) > 16384:
                        continue
                    try:
                        command = json.loads(value)
                    except ValueError:
                        continue
                    if isinstance(command, dict) and command.get("type") != "mini_rpc_result":
                        await upstream.send(value)

            async def copy_to_panel():
                async for value in upstream:
                    if panel.pages.get(account) is not page:
                        return
                    if isinstance(value, str):
                        obj = json.loads(value)
                        if obj.get("type") == "mini_rpc" and isinstance(obj.get("id"), str):
                            if len(rpc_jobs) >= 8:
                                await upstream.send(json.dumps({"type": "mini_rpc_result", "id": obj["id"], "error": "BUSY"}))
                            else:
                                job = asyncio.create_task(report_mini_rpc(obj))
                                rpc_jobs.add(job)
                                job.add_done_callback(rpc_jobs.discard)
                            continue
                        if obj.get("type") == "payment_credentials" and page.get("payment_id"):
                            payment = panel.payments.get(page["payment_id"])
                            if payment:
                                payment["credentials"] = obj["data"]
                            obj = {"type": "payment_ready", "payment_id": page["payment_id"]}
                        await socket.send_json(obj)

            async def lifetime():
                while panel.pages.get(account) is page and panel.store.session_valid(token):
                    await asyncio.sleep(10)

            tasks = [asyncio.create_task(copy_to_browser()), asyncio.create_task(copy_to_panel()), asyncio.create_task(lifetime())]
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                jobs = [*tasks, *rpc_jobs]
                for task in jobs:
                    task.cancel()
                await asyncio.gather(*jobs, return_exceptions=True)
    except (OSError, WebSocketException, WebSocketDisconnect, TimeoutError):
        with contextlib.suppress(RuntimeError):
            await socket.send_json({"type": "error", "message": "隔离浏览器连接已断开"})
    finally:
        with contextlib.suppress(HTTPException):
            await release(panel, account, str(page_id))
        with contextlib.suppress(RuntimeError):
            await socket.close()


PurchaseKind = Literal["stars", "stars_gift", "premium_gift"]


class Purchase(Input):
    kind: PurchaseKind
    recipient: int | None = Field(default=None, gt=0, lt=2**53)
    quantity: int = Field(gt=0, lt=2**31)
    amount: int = Field(gt=0, lt=2**53)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    text: str = Field(default="", max_length=512)


class Invoice(Input):
    chat_id: int | None = None
    message_id: int | None = None
    slug: str | None = Field(default=None, max_length=200)
    purchase: Purchase | None = None


async def purchase_options(pool, account: str, kind: PurchaseKind, recipient: int | None) -> list[dict]:
    if kind != "stars" and (recipient is None or not 0 < recipient < 2**53):
        raise HTTPException(422, "请填写收礼人的 Telegram 用户 ID")
    method = {"stars": td("getStarPaymentOptions"), "stars_gift": td("getStarGiftPaymentOptions", user_id=recipient),
              "premium_gift": td("getPremiumGiftPaymentOptions")}[kind]
    result = await pool.call(account, method)
    quantity = "month_count" if kind == "premium_gift" else "star_count"
    return [{"quantity": item[quantity], "amount": item["amount"], "currency": item["currency"]}
            for item in result.get("options", []) if item["amount"] > 0 and item["currency"] != "XTR"]


@router.get("/accounts/{account_id}/purchase-options")
async def available_purchases(request: Request, account: AccountId, kind: PurchaseKind, recipient: int | None = None):
    panel = request.app.state.panel
    options = await purchase_options(panel.pool, account, kind, recipient)
    return {"items": options, "demo": panel.settings.mode == "demo"}


async def purchased_invoice(pool, account: str, purchase: Purchase) -> dict:
    available = await purchase_options(pool, account, purchase.kind, purchase.recipient)
    expected = purchase.model_dump(include={"amount", "currency", "quantity"})
    if expected not in available:
        raise HTTPException(409, "Telegram 的可用价格已变化，请重新选择购买选项")
    price = {"currency": purchase.currency, "amount": purchase.amount}
    if purchase.kind == "premium_gift":
        purpose = td("telegramPaymentPurposePremiumGift", **price, user_id=purchase.recipient, month_count=purchase.quantity,
                     text=td("formattedText", text=purchase.text, entities=[]))
    elif purchase.kind == "stars_gift":
        purpose = td("telegramPaymentPurposeGiftedStars", **price, user_id=purchase.recipient, star_count=purchase.quantity)
    else:
        purpose = td("telegramPaymentPurposeStars", **price, star_count=purchase.quantity, chat_id=0)
    return td("inputInvoiceTelegram", purpose=purpose)


@router.post("/accounts/{account_id}/invoices")
async def invoice(request: Request, account: AccountId, body: Invoice):
    panel = request.app.state.panel
    if panel.settings.mode == "demo":
        raise HTTPException(409, "测试付款需要真实 Telegram 测试账单")
    if body.purchase:
        source = await purchased_invoice(panel.pool, account, body.purchase)
    elif body.slug:
        source = td("inputInvoiceName", name=body.slug)
    elif body.chat_id and body.message_id:
        source = td("inputInvoiceMessage", chat_id=body.chat_id, message_id=body.message_id)
    else:
        raise HTTPException(422, "请从账单消息打开付款")
    form = await panel.pool.call(account, td("getPaymentForm", input_invoice=source))
    identity_hash = hashlib.sha256(json.dumps(source, sort_keys=True).encode()).hexdigest()
    identity = str(uuid.uuid4())
    for old, entry in list(panel.payments.items()):
        if not unexpired(entry, 900):
            panel.payments.pop(old)
    panel.payments[identity] = {
        "created": time.monotonic(), "account": account, "source": source, "form": form,
        "credentials": None, "verification_url": None, "busy": False, "reference": identity_hash,
    }
    return {"id": identity, "form": safe_json(form), "pending": panel.store.pending_payment(account, identity_hash)}


def payment_entry(panel, account: str, payment_id: uuid.UUID) -> dict:
    payment = panel.payments.get(str(payment_id))
    if not unexpired(payment, 900) or payment["account"] != account:
        raise HTTPException(404, "付款表单已过期")
    return payment


@router.post("/accounts/{account_id}/invoices/{payment_id}/provider")
async def open_provider(request: Request, account: AccountId, payment_id: uuid.UUID):
    panel = request.app.state.panel
    payment = payment_entry(panel, account, payment_id)
    provider = payment["form"]["type"].get("payment_provider", {})
    if provider.get("@type") != "paymentProviderOther" or not provider.get("url"):
        raise HTTPException(422, "该支付提供方没有可由面板打开的付款页")
    return await launch(panel, account, provider["url"], "payment", payment_id=str(payment_id))


class ShippingAddress(Input):
    country_code: str = Field(min_length=2, max_length=2)
    state: str = Field(default="", max_length=80)
    city: str = Field(min_length=1, max_length=80)
    street_line1: str = Field(min_length=1, max_length=120)
    street_line2: str = Field(default="", max_length=120)
    postal_code: str = Field(min_length=1, max_length=32)


class OrderInfo(Input):
    name: str = Field(default="", max_length=100)
    email_address: str = Field(default="", max_length=180)
    phone_number: str = Field(default="", max_length=40)
    shipping_address: ShippingAddress | None = None


@router.post("/accounts/{account_id}/invoices/{payment_id}/order")
async def validate_order(request: Request, account: AccountId, payment_id: uuid.UUID, body: OrderInfo):
    panel = request.app.state.panel
    payment = payment_entry(panel, account, payment_id)
    order = body.model_dump()
    if order["shipping_address"]:
        order["shipping_address"] = td("address", **order["shipping_address"])
    result = await panel.pool.call(account, td(
        "validateOrderInfo", input_invoice=payment["source"], order_info=td("orderInfo", **order), allow_save=False,
    ))
    payment["order"] = result
    return safe_json(result)


class SubmitPayment(Input):
    operation_id: uuid.UUID
    confirmed: Literal[True]
    saved_credentials_id: str | None = Field(default=None, max_length=200)
    shipping_option_id: str = Field(default="", max_length=200)


@router.post("/accounts/{account_id}/invoices/{payment_id}/submit")
async def submit_invoice(request: Request, account: AccountId, payment_id: uuid.UUID, body: SubmitPayment):
    panel = request.app.state.panel
    payment = payment_entry(panel, account, payment_id)
    if payment["busy"]:
        raise HTTPException(409, "请先核对上一次付款的结果")
    form = payment["form"]
    form_type = form["type"]
    invoice_details = form_type.get("invoice", {})
    order = payment.get("order", {})
    if any(invoice_details.get(field) for field in ("need_name", "need_phone_number", "need_email_address", "need_shipping_address")):
        if not order:
            raise HTTPException(422, "请先填写并验证订单资料")
    if order.get("shipping_options") and body.shipping_option_id not in {item["id"] for item in order["shipping_options"]}:
        raise HTTPException(422, "请选择已验证的配送方式")
    credentials = None
    if form_type["@type"] == "paymentFormTypeRegular":
        if body.saved_credentials_id in {item["id"] for item in form_type.get("saved_credentials", [])}:
            credentials = td("inputCredentialsSaved", saved_credentials_id=body.saved_credentials_id)
        elif payment["credentials"]:
            data = payment["credentials"].get("credentials", payment["credentials"])
            if not isinstance(data, str):
                data = json.dumps(data, separators=(",", ":"))
            credentials = td("inputCredentialsNew", data=data, allow_save=False)
        else:
            raise HTTPException(422, "请先打开支付提供方页面或选择已保存的方式")
    await panel.pool.require(account)
    reference = payment["reference"]
    if not panel.store.begin_payment(account, str(body.operation_id), reference):
        raise HTTPException(409, "该付款提交已记录，请先核对账单或 Stars 流水")
    payment["busy"] = True
    try:
        result = await panel.pool.call(account, td(
            "sendPaymentForm", input_invoice=payment["source"], payment_form_id=form["id"],
            order_info_id=order.get("order_info_id", ""), shipping_option_id=body.shipping_option_id,
            credentials=credentials, tip_amount=0,
        ))
    except HTTPException as error:
        if error.status_code < 500:
            payment["busy"] = False
        panel.store.finish_operation(
            account, str(body.operation_id), "unknown" if error.status_code >= 500 else "rejected", reference,
        )
        raise
    finally:
        payment["credentials"] = None
    payment["verification_url"] = result.get("verification_url")
    payment["confirmed"] = bool(result.get("success"))
    panel.store.finish_operation(account, str(body.operation_id), "sent" if result.get("success") else "verification", reference)
    return {"success": bool(result.get("success")), "verification_required": bool(payment["verification_url"])}


@router.post("/accounts/{account_id}/invoices/{payment_id}/verify")
async def verify_payment(request: Request, account: AccountId, payment_id: uuid.UUID):
    panel = request.app.state.panel
    payment = payment_entry(panel, account, payment_id)
    if not payment["verification_url"]:
        raise HTTPException(404, "没有待处理的付款验证页面")
    return await launch(panel, account, checked_url(payment["verification_url"]), "page")


@router.get("/accounts/{account_id}/invoices/{payment_id}/status")
async def payment_status(request: Request, account: AccountId, payment_id: uuid.UUID):
    panel = request.app.state.panel
    payment = payment_entry(panel, account, payment_id)
    source = payment["source"]
    if source["@type"] == "inputInvoiceMessage":
        message = await panel.pool.call(account, td("getMessage", chat_id=source["chat_id"], message_id=source["message_id"]))
        if receipt := message.get("content", {}).get("receipt_message_id"):
            result = await panel.pool.call(account, td("getPaymentReceipt", chat_id=source["chat_id"], message_id=receipt))
            panel.store.reconcile_payment(account, payment["reference"])
            return {"confirmed": True, "receipt": safe_json(result)}
    if payment.get("confirmed"):
        return {"confirmed": True}
    return {"confirmed": False, "submitted": payment["busy"] or panel.store.pending_payment(account, payment["reference"])}
