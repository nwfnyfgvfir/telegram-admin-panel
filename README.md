# 会话工作台

面向单管理员的自托管 Telegram 网页客户端。面板管理账号、分组和 Resin 绑定。每个 Telegram 工作进程使用独立且加密的 TDLib 数据库。面板内的第三方网页由各账号的隔离 Chromium 实例打开。

## Windows 本地演示

在项目目录创建 Conda 环境。已经创建同名环境时，使用 `conda env update -f environment.yml` 安装当前项目依赖。

```powershell
conda env create -f environment.yml
conda run -n telegram-admin-panel npm ci --prefix frontend
conda run -n telegram-admin-panel npm --prefix frontend run build
$env:PANEL_MODE = 'demo'
conda run --no-capture-output -n telegram-admin-panel python -m uvicorn panel.main:app --host 127.0.0.1 --port 8000
```

打开 [本地面板](http://127.0.0.1:8000)，使用演示用户名 `admin` 和密码 `demo-workspace`。演示模式使用本地会话和示例消息，适合检查账号、搜索、聊天与网关界面。实时 Telegram、上传、网页和付款需要下面的 Linux 部署。

当前工作区的 Conda 可执行文件位于 `D:\soft\miniconda3\Scripts\conda.exe`。若终端的 `PATH` 中没有 Conda，可用 `& 'D:\soft\miniconda3\Scripts\conda.exe'` 替换命令开头的 `conda`。

## Linux 自托管

准备 Docker Engine 和 Compose、一条指向服务器的域名、已经配置好节点与 Platform 的 Resin，以及从 [Telegram 开发者控制台](https://my.telegram.org/apps) 申请的 `TG_API_ID` 和 `TG_API_HASH`。运行浏览器工作进程的 Linux 主机必须支持 Chromium 使用非特权用户命名空间。容器采用 Playwright 发布的 [Chromium seccomp 配置](https://github.com/microsoft/playwright/blob/v1.64.1/utils/docker/seccomp_profile.json)。

在 Linux 的项目根目录运行 `conda env create -f environment.yml`，供下列本地部署命令使用。

1. 把 `.env.example` 复制为 `.env`，填写域名、管理员密码、Telegram 应用凭据、32 字节的 Base64 主密钥及至少 32 字符的内部服务令牌。主密钥需要与数据卷一起安全备份。可用下列命令生成两个相互独立的值。

   ```bash
   conda run -n telegram-admin-panel python -c 'import base64, secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()); print(secrets.token_urlsafe(32))'
   ```

2. 在项目根目录构建并启动服务。项目的容器构建及运行入口也使用同名 Conda 环境。

   ```bash
   conda run -n telegram-admin-panel docker compose up -d --build
   conda run -n telegram-admin-panel docker compose ps
   ```

3. 通过配置的 HTTPS 域名登录，在「Resin 网关」填写 SOCKS5 主机、端口、管理地址、Platform 和各自的令牌。添加账号或批量绑定网关，打开账号后可扫码登录，也可按 Telegram 提示完成手机号验证码、邮箱或两步验证。

## 出口与容量

- 账号首次发起 Telegram 连接前，面板已持久化 UUID，并用 `Platform.<UUID>` 建立 Resin 租约。TDLib 和 Chromium 的外部连接只允许访问账号 SOCKS5 中继。中继在放行业务数据前核对 Resin 管理接口的租约。出口变化时先关闭该账号的旧隧道，再允许新的连接。
- 核对结果显示最近验证的出口与时间。租约丢失或无法核对时，该账号的流量暂停。浏览器域名解析经同一 Resin 身份查询，随后使用经验证的公网地址建立连接。请使用 Resin 的 SOCKS5 正向代理和管理 API。管理员令牌只交给面板控制端。 [Resin 代理和租约文档](https://github.com/Resinat/Resin/blob/master/DESIGN.md)
- 用于账号资料的设备型号、系统版本和应用版本来自实际工作进程。Telegram 的 `FLOOD_WAIT` 会暂停当前会话的写入操作，等待时间以服务端返回为准。 [Telegram 设备字段](https://core.telegram.org/method/initConnection) · [Telegram 限流](https://core.telegram.org/api/errors)
- 默认配置保存最多 1,000 个账号，同时运行 32 个 Telegram 会话和 4 个浏览器。普通账号按需启动，常驻账号保持在线。两种资源用满时都会显示排队状态。实际可用并发取决于服务器规格、账号活跃度和文件大小。
- 密聊的 Telegram 加密端点在自托管服务中。面板通过 HTTPS 读取该端点的数据。外部支付由用户确认，状态未知时可查账单。第三方提供方会决定所需的资料、权限和验证方式。

## 验收

具体基准版本、覆盖范围和仍需完成的场景见 [功能验收清单](FEATURES.md)。当前工作区的 `tests/` 和测试产物按项目规则保留在本地。

```powershell
conda run -n telegram-admin-panel python -m playwright install chromium
conda run -n telegram-admin-panel python -m unittest discover -s tests -v
conda run -n telegram-admin-panel npm --prefix frontend run build
```

真实联调使用两个有授权的测试账号，在 Linux 上分别核对登录、消息、文件、小程序和测试账单的 Resin 请求日志。测试应包含原出口失效、仍有旧长连接以及新连接等待租约的情形。抓包检查两个工作容器只有到中继的外部连接，再核对恢复后的会话、出口和付款结果。
