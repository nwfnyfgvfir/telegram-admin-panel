import asyncio
import re
import time
from collections import deque

from fastapi import HTTPException


AUTH_STATES = {
    "authorizationStateWaitPhoneNumber": "等待手机号或扫码登录",
    "authorizationStateWaitOtherDeviceConfirmation": "等待在 Telegram 中扫码确认",
    "authorizationStateWaitCode": "等待验证码",
    "authorizationStateWaitPassword": "等待两步验证密码",
    "authorizationStateWaitEmailAddress": "等待登录邮箱",
    "authorizationStateWaitEmailCode": "等待邮箱验证码",
    "authorizationStateWaitRegistration": "账号需要完成注册",
    "authorizationStateWaitPremiumPurchase": "账号需要完成 Telegram 验证",
    "authorizationStateReady": "授权完成",
    "authorizationStateClosed": "TDLib 会话已关闭",
}

AUTH_ERRORS = {
    "PHONE_NUMBER_INVALID": "手机号格式无效",
    "PHONE_NUMBER_BANNED": "该手机号被 Telegram 限制",
    "PHONE_CODE_INVALID": "验证码无效",
    "PHONE_CODE_EXPIRED": "验证码已过期",
    "PASSWORD_HASH_INVALID": "两步验证密码有误",
    "EMAIL_INVALID": "邮箱地址无效",
    "EMAIL_CODE_INVALID": "邮箱验证码无效",
    "EMAIL_VERIFY_EXPIRED": "邮箱验证码已过期",
    "API_ID_INVALID": "Telegram API 凭据无效",
    "AUTH_RESTART": "Telegram 要求重新发起授权",
}


def diagnostic_error(error: HTTPException) -> str:
    detail = error.detail
    message = detail.get("message") if isinstance(detail, dict) else detail
    if isinstance(message, str):
        if message in AUTH_ERRORS:
            return AUTH_ERRORS[message]
        if re.fullmatch(r"FLOOD_WAIT_[0-9]{1,8}", message):
            return f"Telegram 限流（{message}）"
        if message in {
            "请填写授权信息", "请设置恢复后的两步验证密码",
            "请在部署配置中设置 TG_API_ID 和 TG_API_HASH", "Telegram 在线容量已满",
            "Telegram 工作进程已退出", "Telegram 工作进程已断开", "Telegram 操作结果尚未确认",
            "无法连接Telegram 工作进程，请在服务恢复后重试",
            "Telegram 工作进程响应超时，请核对操作状态", "内部服务鉴权失败",
            "登录状态已变化，请按当前步骤继续", "正在结束扫码请求，请稍后重试", "扫码会话退出异常，请重新连接",
        }:
            return message
    return f"请求失败（HTTP {error.status_code}）"


class AccountDiagnostics:
    def __init__(self) -> None:
        self.entries: deque[dict] = deque(maxlen=80)
        self.sequence = 0
        self.changed = asyncio.Event()
        self.closed = False

    def add(self, level: str, message: str) -> None:
        self.sequence += 1
        self.entries.append({"id": self.sequence, "at": time.time(), "level": level, "message": message})
        self.changed.set()
        self.changed = asyncio.Event()

    def close(self) -> None:
        self.closed = True
        self.entries.clear()
        self.changed.set()
