"""Typed, explicit Telegram operations exposed by the account and chat tools."""

from dataclasses import dataclass
from typing import Callable

from fastapi import HTTPException


@dataclass(frozen=True)
class Field:
    name: str
    label: str
    kind: str = "text"
    default: str | bool | int | None = None
    choices: tuple[str, ...] = ()
    optional: bool = False


@dataclass(frozen=True)
class Action:
    method: str
    label: str
    scope: str
    fields: tuple[Field, ...] = ()
    confirm: bool = False
    build: Callable[[dict], dict] | None = None

    def request(self, input_data: dict, chat_id: int | None) -> dict:
        if self.scope == "chat" and chat_id is None:
            raise HTTPException(422, "请先选择一个对话")
        fields = {}
        for field in self.fields:
            value = input_data.get(field.name, field.default)
            if field.optional and (value is None or value == ""):
                continue
            if field.kind in {"integer", "integers", "int64"}:
                try:
                    numbers = ([int(value)] if field.kind != "integers" else
                               [int(part.strip()) for part in str(value).split(",") if part.strip()])
                except (TypeError, ValueError):
                    raise HTTPException(422, f"{field.label}格式有误") from None
                limit = 2**63 if field.kind == "int64" else 2**53
                if not numbers or len(numbers) > 100 or any(not -limit < n < limit for n in numbers):
                    raise HTTPException(422, f"{field.label}超出范围")
                value = numbers if field.kind == "integers" else str(numbers[0]) if field.kind == "int64" else numbers[0]
            elif field.kind == "boolean":
                if not isinstance(value, bool):
                    raise HTTPException(422, f"{field.label}格式有误")
            elif not isinstance(value, str) or len(value) > 4096 or (field.choices and value not in field.choices):
                raise HTTPException(422, f"{field.label}格式有误")
            fields[field.name] = value
        if self.scope == "chat":
            fields["chat_id"] = chat_id
        return {"@type": self.method, **(self.build(fields) if self.build else fields)}


def privacy(fields: dict) -> dict:
    fields["setting"] = {"@type": fields["setting"]}
    if level := fields.pop("level", None):
        rules = {
            "所有人": [{"@type": "userPrivacySettingRuleAllowAll"}],
            "联系人": [{"@type": "userPrivacySettingRuleAllowContacts"}, {"@type": "userPrivacySettingRuleRestrictAll"}],
            "无人": [{"@type": "userPrivacySettingRuleRestrictAll"}],
        }
        overrides = [
            {"@type": rule, key: fields.pop(name)}
            for name, rule, key in (
                ("restricted_users", "userPrivacySettingRuleRestrictUsers", "user_ids"),
                ("restricted_groups", "userPrivacySettingRuleRestrictChatMembers", "chat_ids"),
                ("allowed_users", "userPrivacySettingRuleAllowUsers", "user_ids"),
                ("allowed_groups", "userPrivacySettingRuleAllowChatMembers", "chat_ids"),
            )
            if name in fields
        ]
        fields["rules"] = {"@type": "userPrivacySettingRules", "rules": [*overrides, *rules[level]]}
    return fields


PRIVACY_SETTING = Field("setting", "隐私项目", "select", "userPrivacySettingShowPhoneNumber", (
    "userPrivacySettingShowPhoneNumber", "userPrivacySettingShowStatus", "userPrivacySettingShowProfilePhoto",
    "userPrivacySettingShowLinkInForwardedMessages", "userPrivacySettingAllowChatInvites",
    "userPrivacySettingAllowCalls", "userPrivacySettingAllowFindingByPhoneNumber",
    "userPrivacySettingShowBio", "userPrivacySettingShowBirthdate",
))
USER = Field("user_id", "Telegram 用户 ID", "integer")
MESSAGE = Field("message_id", "消息 ID", "integer")
SESSION_ID = Field("session_id", "设备会话 ID", "int64")
TOPIC_ID = Field("forum_topic_id", "话题 ID", "integer")
STORY_ID = Field("story_id", "故事 ID", "integer")
STORY_IDS = Field("story_ids", "故事 ID（逗号分隔）", "integers")
ALBUM_ID = Field("story_album_id", "故事相册 ID", "integer")


ADMIN_RIGHTS = (
    ("can_change_info", "修改对话资料"), ("can_post_messages", "发布频道消息"),
    ("can_edit_messages", "编辑频道消息"), ("can_delete_messages", "删除消息"),
    ("can_invite_users", "邀请或审批成员"), ("can_restrict_members", "限制成员"),
    ("can_pin_messages", "置顶消息"), ("can_manage_topics", "管理话题"),
    ("can_promote_members", "添加管理员"), ("can_post_stories", "发布故事"),
    ("can_edit_stories", "编辑故事"), ("can_delete_stories", "删除故事"),
    ("can_manage_direct_messages", "管理频道私信"), ("can_manage_tags", "管理成员标签"),
    ("can_send_welcome_messages", "发送欢迎消息"), ("is_anonymous", "匿名管理"),
)


def member_status(fields: dict, status: dict) -> dict:
    return {"chat_id": fields["chat_id"], "member_id": {"@type": "messageSenderUser", "user_id": fields["user_id"]},
            "status": status}


def administrator(fields: dict) -> dict:
    return member_status(fields, {"@type": "chatMemberStatusAdministrator",
                                  "rights": {"@type": "chatAdministratorRights", "can_manage_chat": True,
                                             **{key: fields[key] for key, _ in ADMIN_RIGHTS}}})


def import_contacts(fields: dict) -> dict:
    contacts = []
    for line in fields["entries"].splitlines():
        if not line.strip():
            continue
        phone, delimiter, name = line.strip().partition(" ")
        if not delimiter or not name.strip() or not phone.startswith("+") or not phone[1:].isascii() or not phone[1:].isdecimal():
            raise HTTPException(422, "每行请填写国际格式手机号和姓名，用空格分隔")
        contacts.append({"@type": "importedContact", "phone_number": phone, "first_name": name.strip()})
    if not 1 <= len(contacts) <= 100:
        raise HTTPException(422, "一次可导入 1 至 100 个联系人")
    return {"contacts": contacts}


def chat_folder(fields: dict) -> dict:
    folder = {"@type": "chatFolder", "name": {"@type": "chatFolderName",
              "text": {"@type": "formattedText", "text": fields["name"], "entities": []}}}
    folder.update({key: fields[key] for key in ("included_chat_ids", "include_groups", "include_channels") if key in fields})
    result = {"folder": folder}
    if "chat_folder_id" in fields:
        result["chat_folder_id"] = fields["chat_folder_id"]
    return result


FOLDER_FIELDS = (
    Field("name", "文件夹名称"), Field("included_chat_ids", "指定对话 ID（逗号分隔）", "integers", optional=True),
    Field("include_groups", "包含所有群组", "boolean", False), Field("include_channels", "包含所有频道", "boolean", False),
)

ACTIONS = {
    "profile": Action("getMe", "查看个人资料", "account"),
    "rename": Action("setName", "修改姓名", "account", (Field("first_name", "名字"), Field("last_name", "姓氏", default=""))),
    "username": Action("setUsername", "修改用户名", "account", (Field("username", "用户名"),)),
    "bio": Action("setBio", "修改简介", "account", (Field("bio", "简介", "textarea"),)),
    "contacts": Action("getContacts", "查看联系人", "account"),
    "contact_import": Action("importContacts", "导入已选联系人", "account",
                             (Field("entries", "每行填写 +国家区号手机号 和姓名", "textarea"),), True, import_contacts),
    "add_contact": Action("addContact", "添加联系人", "account", (
        USER, Field("phone_number", "手机号", default=""), Field("first_name", "名字"),
        Field("last_name", "姓氏", default=""), Field("share_phone_number", "向联系人分享手机号", "boolean", False),
    ), build=lambda d: {
        "user_id": d["user_id"], "share_phone_number": d["share_phone_number"],
        "contact": {"@type": "importedContact", "phone_number": d["phone_number"], "first_name": d["first_name"],
                    "last_name": d["last_name"]},
    }),
    "delete_contact": Action("removeContacts", "删除联系人", "account", (USER,), True,
                             lambda d: {"user_ids": [d["user_id"]]}),
    "sessions": Action("getActiveSessions", "查看登录设备", "account"),
    "confirm_session": Action("confirmSession", "确认新登录设备", "account", (SESSION_ID,), True),
    "terminate": Action("terminateSession", "结束指定设备会话", "account", (Field("session_id", "设备会话 ID", "int64"),), True),
    "terminate_others": Action("terminateAllOtherSessions", "结束其他设备会话", "account", confirm=True),
    "password_state": Action("getPasswordState", "查看两步验证", "account"),
    "recovery_read": Action("getRecoveryEmailAddress", "查看恢复邮箱", "account", (Field("password", "两步验证密码", "password"),)),
    "recovery_email": Action("setRecoveryEmailAddress", "更改恢复邮箱", "account", (
        Field("password", "两步验证密码", "password"), Field("new_recovery_email_address", "新的恢复邮箱"),
    ), True),
    "recovery_confirm": Action("checkRecoveryEmailAddressCode", "验证恢复邮箱", "account", (Field("code", "邮箱验证码"),)),
    "recovery_resend": Action("resendRecoveryEmailAddressCode", "重发恢复邮箱验证码", "account"),
    "recover_request": Action("requestPasswordRecovery", "申请两步验证恢复验证码", "account", confirm=True),
    "recover_verify": Action("checkPasswordRecoveryCode", "核对恢复验证码", "account", (Field("recovery_code", "恢复验证码"),)),
    "recover_password": Action("recoverPassword", "使用验证码恢复两步验证", "account", (
        Field("recovery_code", "恢复验证码"), Field("new_password", "新密码", "password"), Field("new_hint", "提示", default=""),
    ), True),
    "connected_websites": Action("getConnectedWebsites", "查看已授权网站", "account"),
    "disconnect_website": Action("disconnectWebsite", "解除网站授权", "account",
                                 (Field("website_id", "网站授权 ID", "int64"),), True),
    "password": Action("setPassword", "设置两步验证密码", "account", (
        Field("old_password", "旧密码", "password", ""), Field("new_password", "新密码", "password"),
        Field("new_hint", "提示", default=""), Field("new_recovery_email_address", "恢复邮箱", default=""),
    ), True, lambda d: {**d, "set_recovery_email_address": bool(d["new_recovery_email_address"])}),
    "privacy": Action("getUserPrivacySettingRules", "查看隐私权限", "account", (PRIVACY_SETTING,), build=privacy),
    "set_privacy": Action("setUserPrivacySettingRules", "修改隐私权限", "account", (
        PRIVACY_SETTING, Field("level", "可见范围", "select", "联系人", ("所有人", "联系人", "无人")),
        Field("restricted_users", "限制用户 ID（逗号分隔）", "integers", optional=True),
        Field("restricted_groups", "限制群组成员的群组 ID（逗号分隔）", "integers", optional=True),
        Field("allowed_users", "允许用户 ID（逗号分隔）", "integers", optional=True),
        Field("allowed_groups", "允许群组成员的群组 ID（逗号分隔）", "integers", optional=True),
    ), True, privacy),
    "block": Action("setMessageSenderBlockList", "屏蔽用户", "account", (USER,), True, lambda d: {
        "sender_id": {"@type": "messageSenderUser", "user_id": d["user_id"]}, "block_list": {"@type": "blockListMain"},
    }),
    "unblock": Action("setMessageSenderBlockList", "解除屏蔽", "account", (USER,), build=lambda d: {
        "sender_id": {"@type": "messageSenderUser", "user_id": d["user_id"]}, "block_list": None,
    }),
    "blocked": Action("getBlockedMessageSenders", "查看黑名单", "account", build=lambda _: {
        "block_list": {"@type": "blockListMain"}, "offset": 0, "limit": 100,
    }),
    "premium": Action("getPremiumState", "查看 Premium", "account"),
    "premium_features": Action("getPremiumFeatures", "查看 Premium 功能", "account", build=lambda _: {
        "source": {"@type": "premiumSourceSettings"},
    }),
    "premium_gifts": Action("getPremiumGiftPaymentOptions", "查看 Premium 赠礼选项", "account"),
    "star_options": Action("getStarPaymentOptions", "查看 Stars 购买选项", "account"),
    "gift_catalog": Action("getAvailableGifts", "查看礼物目录", "account"),
    "stars": Action("getStarTransactions", "查看 Stars 流水", "account", (
        USER, Field("offset", "分页游标", default=""),
    ), build=lambda d: {
        "owner_id": {"@type": "messageSenderUser", "user_id": d["user_id"]},
        "subscription_id": "", "offset": d["offset"], "limit": 50,
    }),
    "new_direct": Action("createPrivateChat", "发起私聊", "account", (USER,), build=lambda d: {**d, "force": False}),
    "new_secret": Action("createNewSecretChat", "发起秘密聊天", "account", (USER,)),
    "new_group": Action("createNewBasicGroupChat", "创建群组", "account", (
        Field("title", "群组名称"), Field("user_ids", "成员 ID（逗号分隔）", "integers"),
    ), build=lambda d: {**d, "message_auto_delete_time": 0}),
    "new_channel": Action("createNewSupergroupChat", "创建频道或超级群组", "account", (
        Field("title", "名称"), Field("description", "说明", "textarea", ""),
        Field("is_channel", "创建为频道", "boolean", True),
    ), build=lambda d: {**d, "is_forum": False, "message_auto_delete_time": 0, "for_import": False}),
    "chat_info": Action("getChat", "查看对话详情", "chat"),
    "chat_admins": Action("getChatAdministrators", "查看管理员", "chat"),
    "public_chat": Action("searchPublicChat", "查找公开群组、频道或用户", "account", (Field("username", "用户名"),)),
    "check_invite": Action("checkChatInviteLink", "查看邀请链接", "account", (Field("invite_link", "邀请链接"),)),
    "join_invite": Action("joinChatByInviteLink", "通过邀请链接加入", "account", (Field("invite_link", "邀请链接"),), True),
    "folder_create": Action("createChatFolder", "新建聊天文件夹", "account", FOLDER_FIELDS, build=chat_folder),
    "folder_info": Action("getChatFolder", "查看聊天文件夹", "account",
                          (Field("chat_folder_id", "文件夹 ID", "integer"),)),
    "folder_edit": Action("editChatFolder", "编辑聊天文件夹", "account",
                          (Field("chat_folder_id", "文件夹 ID", "integer"), *FOLDER_FIELDS), True, chat_folder),
    "folder_delete": Action("deleteChatFolder", "移除聊天文件夹", "account", (Field("chat_folder_id", "文件夹 ID", "integer"),),
                            True, lambda d: {**d, "leave_chat_ids": []}),
    "join": Action("joinChat", "加入群组或频道", "chat"),
    "leave": Action("leaveChat", "退出群组或频道", "chat", confirm=True),
    "chat_title": Action("setChatTitle", "修改对话名称", "chat", (Field("title", "名称"),)),
    "create_invite": Action("createChatInviteLink", "生成邀请链接", "chat", (
        Field("name", "名称", default=""), Field("creates_join_request", "需要管理员批准", "boolean", True),
    ), build=lambda d: {**d, "expiration_date": 0, "member_limit": 0}),
    "get_member": Action("getChatMember", "查看群成员", "chat", (USER,), build=lambda d: {
        "chat_id": d["chat_id"], "member_id": {"@type": "messageSenderUser", "user_id": d["user_id"]},
    }),
    "add_member": Action("addChatMember", "添加群成员", "chat", (USER,), True, lambda d: {**d, "forward_limit": 0}),
    "promote": Action("setChatMemberStatus", "授予管理员权限", "chat", (
        USER, *(Field(key, title, "boolean", False) for key, title in ADMIN_RIGHTS),
    ), True, administrator),
    "demote": Action("setChatMemberStatus", "撤销管理员权限", "chat", (USER,), True,
                    lambda d: member_status(d, {"@type": "chatMemberStatusMember", "member_until_date": 0})),
    "join_requests": Action("getChatJoinRequests", "查看入群申请", "chat", (
        Field("invite_link", "邀请链接", default=""), Field("query", "搜索申请人", default=""),
    ), build=lambda d: {**d, "limit": 50}),
    "review_request": Action("processChatJoinRequest", "审批入群申请", "chat",
                             (USER, Field("approve", "批准加入", "boolean", True)), True),
    "ban_member": Action("setChatMemberStatus", "封禁群成员", "chat", (USER,), True, lambda d: {
        "chat_id": d["chat_id"], "member_id": {"@type": "messageSenderUser", "user_id": d["user_id"]},
        "status": {"@type": "chatMemberStatusBanned", "banned_until_date": 0},
    }),
    "chat_description": Action("setChatDescription", "修改群组或频道介绍", "chat", (Field("description", "介绍", "textarea"),)),
    "archive": Action("addChatToList", "归档对话", "chat", build=lambda d: {**d, "chat_list": {"@type": "chatListArchive"}}),
    "unarchive": Action("addChatToList", "移出归档", "chat", build=lambda d: {**d, "chat_list": {"@type": "chatListMain"}}),
    "pin_chat": Action("toggleChatIsPinned", "置顶或取消置顶", "chat", (Field("is_pinned", "置顶", "boolean", True),),
                       build=lambda d: {**d, "chat_list": {"@type": "chatListMain"}}),
    "mark_unread": Action("toggleChatIsMarkedAsUnread", "标记未读", "chat", build=lambda d: {**d, "is_marked_as_unread": True}),
    "pin_message": Action("pinChatMessage", "置顶消息", "chat", (MESSAGE,), build=lambda d: {
        **d, "disable_notification": True, "only_for_self": False,
    }),
    "scheduled": Action("getChatScheduledMessages", "查看定时消息", "chat"),
    "auto_delete": Action("setChatMessageAutoDeleteTime", "设置消息自动删除", "chat",
                          (Field("message_auto_delete_time", "保留时间（秒，0 为关闭）", "integer", 0),), True),
    "forums": Action("getForumTopics", "查看群组话题", "chat", (Field("query", "话题名称", default=""),), build=lambda d: {
        **d, "offset_date": 0, "offset_message_id": 0, "offset_forum_topic_id": 0, "limit": 50,
    }),
    "create_topic": Action("createForumTopic", "创建话题", "chat", (Field("name", "话题名称"),),
                           build=lambda d: {**d, "icon": {"@type": "forumTopicIcon", "color": 0x6FB9F0}}),
    "rename_topic": Action("editForumTopic", "重命名话题", "chat", (TOPIC_ID, Field("name", "话题名称"))),
    "close_topic": Action("toggleForumTopicIsClosed", "关闭或重开话题", "chat", (
        TOPIC_ID, Field("is_closed", "关闭话题", "boolean", True),
    ), True),
    "pin_topic": Action("toggleForumTopicIsPinned", "置顶或取消置顶话题", "chat", (
        TOPIC_ID, Field("is_pinned", "置顶话题", "boolean", True),
    )),
    "delete_topic": Action("deleteForumTopic", "删除话题", "chat", (TOPIC_ID,), True),
    "channel_statistics": Action("getChatStatistics", "查看频道或群组统计", "chat", build=lambda d: {**d, "is_dark": False}),
    "message_statistics": Action("getMessageStatistics", "查看消息统计", "chat", (MESSAGE,), build=lambda d: {**d, "is_dark": False}),
    "story_statistics": Action("getStoryStatistics", "查看故事统计", "chat",
                              (Field("story_id", "故事 ID", "integer"),), build=lambda d: {**d, "is_dark": False}),
    "story_interactions": Action("getStoryInteractions", "查看自己的故事互动", "account", (
        STORY_ID, Field("query", "搜索观看者", default=""), Field("offset", "分页游标", default=""),
    ), build=lambda d: {**d, "limit": 50}),
    "story_archive": Action("setChatActiveStoriesList", "归档或恢复对话的故事", "chat", (
        Field("archive", "归档故事", "boolean", True),
    ), build=lambda d: {"chat_id": d["chat_id"], "story_list": {"@type": "storyListArchive" if d["archive"] else "storyListMain"}}),
    "story_albums": Action("getChatStoryAlbums", "查看故事相册", "chat"),
    "story_album_create": Action("createStoryAlbum", "创建故事相册", "chat", (Field("name", "名称"), STORY_IDS),
                                 build=lambda d: {"story_poster_chat_id": d["chat_id"], "name": d["name"], "story_ids": d["story_ids"]}),
    "story_album_order": Action("reorderStoryAlbums", "调整故事相册顺序", "chat", (Field("story_album_ids", "按顺序输入相册 ID", "integers"),)),
    "album_story_order": Action("reorderStoryAlbumStories", "调整相册内的故事顺序", "chat", (ALBUM_ID, STORY_IDS)),
    "stories": Action("getChatActiveStories", "查看对话方的故事", "chat"),
    "open_story": Action("getStory", "查看指定故事", "chat", (Field("story_id", "故事 ID", "integer"),),
                         build=lambda d: {"story_poster_chat_id": d["chat_id"], "story_id": d["story_id"], "only_local": False}),
    "reaction_story": Action("setStoryReaction", "回应故事", "chat", (
        Field("story_id", "故事 ID", "integer"), Field("emoji", "表情", default="❤"),
    ), build=lambda d: {
        "story_poster_chat_id": d["chat_id"], "story_id": d["story_id"],
        "reaction_type": {"@type": "reactionTypeEmoji", "emoji": d["emoji"]}, "update_recent_reactions": True,
    }),
    "delete_story": Action("deleteStory", "删除故事", "chat", (Field("story_id", "故事 ID", "integer"),), True,
                           lambda d: {"story_poster_chat_id": d["chat_id"], "story_id": d["story_id"]}),
    "inline_query": Action("getInlineQueryResults", "查询内联机器人", "chat", (
        Field("bot_user_id", "机器人 ID", "integer"), Field("query", "查询"),
        Field("offset", "分页游标", default=""),
    )),
    "send_inline": Action("sendInlineQueryResultMessage", "发送内联结果", "chat", (
        Field("query_id", "查询 ID", "int64"), Field("result_id", "结果 ID"),
    )),
}
