# 会话工作台（Telegram Admin Panel）

面向单管理员的自托管 Telegram 多账号网页工作台。

- **多账号管理**：集中管理最多 1,000 个账号、分组、常驻在线、排队调度和独立持久化设备指纹。
- **出口强隔离**：账号可绑定代理节点池中的节点或 [Resin](https://github.com/Resinat/Resin/blob/master/DESIGN.md) 网关。Resin 使用固定账号 UUID 形成粘性代理身份（`Platform.<UUID>`）。TDLib 和隔离 Chromium 的出站访问经过账号专属 SOCKS5 中继。
- **数据加密隔离**：每个 Telegram 账号拥有独立的加密 TDLib 数据库；第三方网页、小程序与测试支付页在按账号隔离的 Chromium 中打开并加密持久化状态。

---

## 界面预览

以下截图均来自本地演示环境，账号、消息和存储统计使用示例数据。点击图片可查看原图。

### 电脑端

**深色模式 · Telegram 对话**

在同一屏查看会话列表、聊天记录和群组资料，直接管理成员与邀请链接。

[![电脑端深色模式下的 Telegram 群聊和资料栏](docs/screenshots/desktop-dark.png)](docs/screenshots/desktop-dark.png)

**浅色模式 · 账号管理**

按分组查看账号的在线状态、代理出口和最近检测到的 IP。

[![电脑端浅色模式下的账号分组与出口 IP](docs/screenshots/desktop-light.png)](docs/screenshots/desktop-light.png)

**深色模式 · 存储空间**

按账号查看各类媒体缓存的占用，勾选要清理的类型，预览可释放的空间。

[![电脑端深色模式下的存储空间、缓存分类和预计清理大小](docs/screenshots/desktop-storage.png)](docs/screenshots/desktop-storage.png)

### 手机端

<p align="center">
  <a href="docs/screenshots/mobile-dark.png"><img src="docs/screenshots/mobile-dark.png" width="31%" alt="手机端深色模式的会话列表、未读消息和账号切换"></a>
  <a href="docs/screenshots/mobile-light.png"><img src="docs/screenshots/mobile-light.png" width="31%" alt="手机端浅色模式的群聊、置顶消息和输入栏"></a>
  <a href="docs/screenshots/mobile-storage.png"><img src="docs/screenshots/mobile-storage.png" width="31%" alt="手机端深色模式的媒体缓存分类和清理选项"></a>
</p>
<p align="center">会话列表　｜　群聊　｜　存储空间</p>

---

## 目录

- [一、服务架构一览](#一服务架构一览)
- [二、正式部署（推荐：使用 GHCR 预构建镜像 + 外部 Nginx）](#二正式部署推荐使用-ghcr-预构建镜像--外部-nginx)
  - [1. 部署前准备](#1-部署前准备)
  - [2. 准备 `deploy/` 目录与 `.env`](#2-准备-deploy-目录与-env)
  - [3. 拉取镜像并启动容器](#3-拉取镜像并启动容器)
  - [4. 配置外部 Nginx HTTPS 反向代理](#4-配置外部-nginx-https-反向代理)
  - [5. 首次登录、配置 Resin 与接入 Telegram 账号](#5-首次登录配置-resin-与接入-telegram-账号)
- [三、从源码本地构建部署（可选）](#三从源码本地构建部署可选)
- [四、`.env` 环境变量完整说明](#四env-环境变量完整说明)
- [五、自动构建并推送镜像到 GHCR](#五自动构建并推送镜像到-ghcr)
- [六、日常运维、备份与常见排查](#六日常运维备份与常见排查)
- [七、本地演示模式（Windows / 免配置试用）](#七本地演示模式windows--免配置试用)
- [八、安全设计、设备指纹与验收](#八安全设计设备指纹与验收)

---

## 一、服务架构一览

正式部署时，Compose 运行 3 个常驻服务。宿主机或外部 **Nginx** 将 HTTPS 请求转发到 `panel` 的本地监听端口（默认 `127.0.0.1:8000`）。

```mermaid
flowchart TB
    client["电脑 / 手机浏览器"] -->|HTTPS| nginx["外部 Nginx"]
    subgraph panel["panel 容器"]
        api["Web 面板与 API"] <--> db[("SQLite 状态库")]
        relay["账号专属 SOCKS5 中继"]
    end
    nginx -->|127.0.0.1:8000| api
    subgraph workers["workers 内部网络 · 禁止直连外网"]
        tg["telegram 容器 · TDLib 进程"]
        web["browser 容器 · 隔离 Chromium"]
    end
    api -.->|会话管理| tg
    api -.->|浏览器控制| web
    tg --> relay
    web --> relay
    relay -->|按账号选择出口| proxy["代理节点或 Resin 网关"]
    proxy --> dest["Telegram / 第三方网站"]
```

虚线表示面板下发的控制请求。两个工作容器的外网流量都经过 `panel` 内的中继，使用各自账号绑定的出口。

| 组件 | 职责 | 网络位置 |
| --- | --- | --- |
| 外部 Nginx（自行维护） | 终止 HTTPS、转发常规 API / SSE 事件流 / 隔离浏览器 WebSocket / 大文件分片上传 | 外部入口 → `127.0.0.1:8000` |
| `panel` 容器 | Web 面板与 API、SQLite 状态库、Web Push 推送，以及账号专属的内部 SOCKS5 中继（`172.31.149.2:1080`） | 仅绑定 `127.0.0.1:8000` + `control` + `workers` |
| `telegram` 容器 | 按账号独立拉起原生 TDLib 工作进程，保存加密会话库 | 仅 `workers`（`nftables` 禁直连外网） |
| `browser` 容器 | 按账号拉起隔离 Playwright Chromium，承载第三方网页、小程序与支付页 | 仅 `workers`（`nftables` 禁直连外网） |

---

## 二、正式部署（推荐：使用 GHCR 预构建镜像 + 外部 Nginx）

预构建镜像部署使用独立的 [`deploy/compose.yaml`](deploy/compose.yaml)（不含 `build:`，与根目录源码构建配置完全分离）。**服务器无需克隆或拷贝项目其他任何源码文件，也无需安装本机 Conda、Python 或 Node.js**，只需保留 `deploy/` 中的必要部署文件并安装 Docker Compose 与 Nginx 即可。

### 1. 部署前准备

1. **Linux 服务器（`linux/amd64`）**：
   - 已安装 **Docker Engine** 与 **Docker Compose v2**（`docker compose`）。
   - 已安装 **Nginx** 并准备好域名的 HTTPS 证书（正式模式会话 Cookie 启用 `Secure`，Web Push 与 Origin 校验也要求 HTTPS）。
   - 内核支持非特权用户命名空间（Chromium 沙箱需要；目录内已附带 Playwright [Chromium seccomp 配置](https://github.com/microsoft/playwright/blob/v1.64.1/utils/docker/seccomp_profile.json)）。
2. **域名**：准备一个已解析到服务器公网 IP 的域名（例如 `panel.example.com`）。
3. **Telegram 应用凭据**：前往 [Telegram 开发者控制台](https://my.telegram.org/apps) 创建应用，记录 `App api_id`（纯数字）和 `App api_hash`（字符串）。
4. **代理出口**：准备节点池可导入的分享链接或 sing-box 节点配置。如果使用 Resin，准备 SOCKS5 主机、端口、Platform 名称和代理令牌（`Proxy Token`）。

### 2. 准备 `deploy/` 目录与 `.env`

只需将仓库 `deploy/` 中的以下 **3 个文件**放到服务器同一目录（项目其余源码文件均不需要；`deploy/start.sh` 已在构建时打包进镜像，运行时不挂载，直接拷贝整个 `deploy/` 目录也无影响）：

- `deploy/compose.yaml`（预构建镜像编排文件）
- `deploy/chromium-seccomp.json`（`browser` 容器使用的沙箱配置）
- `deploy/.env.example`（配置模板，复制为 `.env` 使用）

进入该目录并创建 `.env`：

```bash
cd deploy
cp .env.example .env
chmod 600 .env
```

编辑 `deploy/.env`，填入以下必要项（`PANEL_MASTER_KEY` 和 `PANEL_INTERNAL_TOKEN` 留空即可在首次启动时自动生成并持久化）：

```dotenv
# 预构建 GHCR 镜像地址与版本标签
PANEL_IMAGE=ghcr.io/<你的GitHub用户名或组织>/<仓库名>:v0.1.20

# 对外访问的 HTTPS 域名（不要加 https://，也不要带路径；如使用非 443 端口写 panel.example.com:8443）
# 必须与 Nginx 的对外访问地址一致，否则登录和 WebSocket 会因 Origin 校验被拒
PANEL_DOMAIN=panel.example.com

# 容器映射到宿主机的地址（默认仅监听本机回环，避免明文暴露到公网）
PANEL_BIND=127.0.0.1:8000

# 管理员登录凭据（密码至少 12 个字符）
PANEL_ADMIN_USERNAME=admin
PANEL_ADMIN_PASSWORD=请替换为至少12位的强密码

# 留空即可。首次启动自动生成并保存到 ./data，也可以手工填写
PANEL_MASTER_KEY=
PANEL_INTERNAL_TOKEN=

# 从 https://my.telegram.org/apps 申请
TG_API_ID=12345678
TG_API_HASH=0123456789abcdef0123456789abcdef

# 容量与可选参数（一般保持默认）
PANEL_MAX_ONLINE=32
PANEL_MAX_BROWSERS=4
PANEL_UPLOAD_LIMIT_MIB=4096
PANEL_ACCESS_LOGS=0
TG_TEST_DC=0
```

> **自动生成密钥的保存位置**
>
> - `PANEL_MASTER_KEY` 留空时，首次启动会生成 32 字节密钥，保存在宿主机的 `data/panel-data/master.key`（容器内是 `/data/panel/master.key`，权限 `0600`），后续重启会复用。
> - `PANEL_INTERNAL_TOKEN` 留空时，首次启动会生成随机令牌，保存在宿主机的 `data/internal-auth/internal.token`。两个工作容器只读挂载这个目录。
> - 若希望将密钥和数据库分开保存，可以在有项目 Conda 环境的机器上运行下面的命令生成密钥，并填入 `.env`。环境变量优先于自动生成的文件。
>
> ```bash
> conda run -n telegram-admin-panel python -c "import base64, secrets; print('PANEL_MASTER_KEY=' + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()); print('PANEL_INTERNAL_TOKEN=' + secrets.token_urlsafe(32))"
> ```

### 3. 拉取镜像并启动容器

1. 若 GHCR 镜像为私有，先在服务器登录 GHCR（使用含 `read:packages` 权限的 PAT）：

```bash
echo "<YOUR_GITHUB_PAT>" | docker login ghcr.io -u <你的GitHub用户名> --password-stdin
```

2. 在 `deploy/` 目录拉取镜像并启动：

```bash
docker compose pull
docker compose up -d
docker compose ps
```

首次启动会在 `compose.yaml` 同级生成 `data/`。其中 `panel-data` 保存面板数据库和主密钥，`telegram-data` 保存 Telegram 会话库，`browser-data` 保存隔离浏览器数据，`internal-auth` 保存容器间鉴权令牌。源码构建也使用其 Compose 文件同级的 `data/`。

3. 确认 `panel`、`telegram`、`browser` 三个容器均为 `Up`，并在本机验证后端健康检查：

```bash
curl http://127.0.0.1:8000/api/health
# 正常返回：{"status":"ok"}
```

### 4. 配置外部 Nginx HTTPS 反向代理

下方配置与 [deploy/nginx.conf.template](deploy/nginx.conf.template) 一致。迁移时在 Nginx 的 `http` 块内引入一次，替换域名、两处证书路径和全部三处上游地址。示例使用同机 Nginx 直接接收访问，覆盖客户端传入的转发头。若另有 CDN，需先在 Nginx 中仅信任实际 CDN 的来源地址。登录按来源地址限制为每分钟 6 次，可额外突发 5 次。该站点关闭访问日志，避免记录搜索词。

创建站点配置（例如 `/etc/nginx/conf.d/telegram-admin-panel.conf`），按实际情况替换域名、证书路径与 `127.0.0.1:8000`（若修改了 `PANEL_BIND`）：

```nginx
map $http_upgrade $tgpanel_ws_connection {
    default upgrade;
    ''      '';
}
map $request_method $tgpanel_login_ip {
    default "";
    POST    $binary_remote_addr;
}
limit_req_zone $tgpanel_login_ip zone=tgpanel_login:10m rate=6r/m;

server {
    listen 80;
    server_name panel.example.com;
    return 301 https://panel.example.com$request_uri;
}

server {
    listen 443 ssl http2;
    server_name panel.example.com;
    ssl_certificate /etc/letsencrypt/live/panel.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/panel.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_timeout 1d;
    ssl_session_cache shared:MozSSL:10m;
    ssl_session_tickets off;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:DHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-GCM-SHA384;
    ssl_prefer_server_ciphers off;

    access_log off;
    client_max_body_size 8m;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $tgpanel_ws_connection;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;

    location = /api/session {
        client_max_body_size 16k;
        limit_req zone=tgpanel_login burst=5 nodelay;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:8000;
    }
    location = /api/accounts/restore-login {
        client_max_body_size 48m;
        proxy_pass http://127.0.0.1:8000;
    }
    location / {
        proxy_pass http://127.0.0.1:8000;
    }
}
```

检查配置并重载 Nginx：

```bash
nginx -t && systemctl reload nginx
curl https://panel.example.com/api/health
# 正常返回：{"status":"ok"}
```

> **Nginx 配置要点**：
> - 务必启用 **HTTPS**（正式模式下登录 Cookie 带有 `Secure` 标记，纯 HTTP 登录无法写入 Cookie）。
> - `PANEL_DOMAIN` 必须与浏览器实际访问的 `https://<host>` 完全一致（若 Nginx 使用非 443 端口，例如 `https://panel.example.com:8443`，则 `PANEL_DOMAIN=panel.example.com:8443`）。
> - 登录限制 16 KiB，普通请求 8 MiB（含 4 MiB 文件分片），还原备份 48 MiB。

### 5. 首次登录、配置 Resin 与接入 Telegram 账号

正式环境登录后，点击顶部盾牌「登录安全」，输入面板密码生成二维码，5 分钟内扫码并输入 6 位动态码。确认前请离线保存绑定密钥，确认后其他面板设备会退出。同一个验证码不能重复使用。此处也可以撤销单台或全部设备，查看最近 30 条记录（数据库保留最近 200 条，含 IP 和浏览器信息）。首次使用本版或更改管理员账号、密码后，需要重新登录管理面板，不会注销 Telegram。

Compose 按同机 Nginx 部署，面板仅信任默认网关转发的客户端地址。面板、Telegram、浏览器容器分别限制为 1、2、2 GiB 内存和 1.5、2、2 核 CPU。浏览器临时目录上限 512 MiB，网页下载每页最多 10 个、累计 128 MiB，单文件最多 64 MiB，超时 120 秒。这些限制不适用于 Telegram 消息附件。请按主机容量和并发量调整 Compose。

1. **登录管理面板**：浏览器打开 `https://<你的 PANEL_DOMAIN>`，使用 `.env` 中的 `PANEL_ADMIN_USERNAME` 与 `PANEL_ADMIN_PASSWORD` 登录。
2. **配置代理出口**：
   - 进入 **「代理节点池」→「导入节点」**，每行粘贴一条分享链接，也可粘贴 Base64 订阅正文、Xray 的 JSON、JSONC、YAML、TOML，或 sing-box JSON。Xray 配置可提供一个出站、出站列表，或含 `outbounds` 的配置文件。面板提取独立代理出站，使用自己的账号中继。
   - 导入时按连接配置跳过重复项，节点名称不同也会去重。连接配置不同的节点会分别保留。
   - 镜像中的 Xray-core 支持导入 VLESS、VMess、Shadowsocks、Trojan、SOCKS、HTTP、Hysteria 2、WireGuard 与 MASQUE 原生出站。节点池也支持 sing-box 的 Hysteria、TUIC、AnyTLS、SSH、NaiveProxy 和 Snell 等协议。配置需与所用内核版本匹配，文件引用、脚本以及依赖其他出站的代理链需在节点提供方侧处理。
   - 点击 **「检测出口」**，查看经该节点发出 HTTPS 请求后的公网出口 IP 和请求耗时。点击 **「编辑」** 可改名称、服务器或端口，也可粘贴新的连接配置。
   - 勾选节点或全选当前筛选结果，可批量检测出口。批量删除会要求确认，并保留仍绑定账号的节点。
   - VLESS + XHTTP 的独立下载端点由分享链接 `extra.downloadSettings` 或 Xray 配置声明。使用 `auto`、`packet-up` 或 `stream-up`。分享链接的 `fm` 对应出站 `streamSettings.finalmask`，下载端点也可配置自己的 `finalmask`。
   - 进入左侧 **「Resin 网关」**，填写 SOCKS5 主机、端口、Platform 和代理令牌。点击 **「检测代理」**，面板会经过代理发出 HTTPS 请求并显示出口 IP。
   - 点击网关卡片上的 **「编辑」** 可更新配置。编辑时令牌留空会继续使用已保存的值。代理连接参数变更后，绑定账号的旧代理连接会关闭，并在下次连接时使用新配置。
   - 若 Resin 运行在同一台宿主机上，主机地址可填 `host.docker.internal`（需确保 Resin 监听地址允许 Docker 网桥访问，而不仅是 `127.0.0.1`）。
3. **添加账号并绑定出口**：
   - 在 **「账号管理」** 中添加账号，在 **「代理出口」** 按名称选择一个节点或 Resin 网关。编辑账号和批量绑定也可更换出口。Telegram 会话和隔离浏览器共用该出口。
   - 确认移除账号后，账号会从列表中消失，代理连接随即关闭。面板在后台清理服务器上的授权库和网页数据，并在账号管理页显示待清理的账号数量。工作进程恢复后，面板会自动重试清理。
4. **登录 Telegram**：
   - 点击账号右侧 **「打开」**，连接后用官方客户端扫描二维码，或按提示完成手机号验证码、邮箱和两步验证。
   - 在 **「Telegram 对话」** 右上角点击 **「开启实时日志」**，可以查看代理连接、工作进程和授权结果。日志默认关闭，关闭时清空已采集的记录。
   - 需要持续在线接收消息的账号可勾选 **「常驻接收消息」**。
5. **开启闭页推送（可选）**：
   - 在正式 HTTPS 地址下，点击右上角铃铛图标开启 **「闭页推送」** 并授予浏览器通知权限。关闭页面后仍可接收常驻账号新消息提醒，点击通知可跳转对应账号；订阅随当前 8 小时管理员会话有效。

---

## 三、从源码本地构建部署（可选）

如果需要在 Linux 服务器本地直接从源码构建镜像，使用项目根目录的 [`compose.yaml`](compose.yaml) 与 [`.env.example`](.env.example)（不依赖 `PANEL_IMAGE`，同样通过外部 Nginx 反代 `PANEL_BIND`）：

```bash
conda env create -f environment.yml
cp .env.example .env
chmod 600 .env
# 编辑根目录 .env（填写 PANEL_DOMAIN、PANEL_ADMIN_PASSWORD、TG_API_ID、TG_API_HASH）
conda run -n telegram-admin-panel docker compose up -d --build
conda run -n telegram-admin-panel docker compose ps
```

---

## 四、`.env` 环境变量完整说明

| 变量名 | 必填 | 格式与校验要求 | 说明与注意事项 |
| --- | --- | --- | --- |
| `PANEL_IMAGE` | 仅 `deploy/compose.yaml` 必填 | 镜像名与标签，如 `ghcr.io/<owner>/<repo>:v0.1.20` | 预构建镜像部署专用；根目录源码构建 `compose.yaml` 不使用此变量 |
| `PANEL_DOMAIN` | 是 | 对外 HTTPS 主机名（如 `panel.example.com` 或 `panel.example.com:8443`） | 生成 `PANEL_PUBLIC_ORIGIN=https://<PANEL_DOMAIN>` 用于 Origin 校验与 Web Push。必须与外部 Nginx 对外地址一致，**不要**加 `https://` 或路径 |
| `PANEL_BIND` | 否 | `<IP>:<端口>`（默认 `127.0.0.1:8000`） | `panel` 容器映射到宿主机的监听地址。默认仅监听本机回环供本机 Nginx 反代；如端口冲突可改为 `127.0.0.1:8080` |
| `PANEL_ADMIN_USERNAME` | 否 | 字符串（默认 `admin`） | 面板管理员登录用户名 |
| `PANEL_ADMIN_PASSWORD` | 是 | 字符串，**至少 12 个字符** | 修改后执行 `docker compose up -d panel` 重新创建面板，所有旧面板会话失效 |
| `PANEL_MASTER_KEY` | 否（留空自动生成） | **32 字节** URL-safe Base64（44 字符，仅含字母、数字、`-`、`_`、`=`） | **全局加密主密钥**。加密库内 Resin 令牌、节点连接配置与推送订阅，并派生各账号 TDLib 数据库密钥、隔离浏览器密钥、SOCKS5 中继密码和 VAPID 密钥。留空时保存到宿主机的 `data/panel-data/master.key`。**启用后不可丢失或随意更改** |
| `PANEL_INTERNAL_TOKEN` | 否（留空自动生成） | 高强度随机字符串，**至少 32 个字符** | **容器间内部鉴权令牌**（`panel` 调用 `telegram`/`browser` 的 `Bearer` 密钥）。留空时保存到宿主机的 `data/internal-auth/internal.token`（两个工作容器只读挂载）。不参与磁盘加密，**可随时轮换** |
| `TG_API_ID` | 是 | 纯数字整数 | Telegram 开发者应用的 `api_id`，从 [my.telegram.org/apps](https://my.telegram.org/apps) 获取 |
| `TG_API_HASH` | 是 | 非空字符串 | Telegram 开发者应用的 `api_hash`，从 [my.telegram.org/apps](https://my.telegram.org/apps) 获取 |
| `PANEL_MAX_ONLINE` | 否 | 正整数（默认 `32`） | 同时在线的 TDLib 会话上限，超出进入排队 |
| `PANEL_MAX_BROWSERS` | 否 | 正整数（默认 `4`） | 同时运行的隔离 Chromium 实例上限，超出排队 |
| `PANEL_UPLOAD_LIMIT_MIB` | 否 | 正整数（默认 `4096`） | 单文件上传大小上限（MiB） |
| `PANEL_ACCESS_LOGS` | 否 | `0` 或 `1`（默认 `0`） | 控制三个容器的 HTTP 访问日志。默认保留 4xx、5xx 和服务启动、警告、异常日志。调试时设为 `1` 并重新创建服务容器，记录全部 HTTP 请求 |
| `TG_TEST_DC` | 否 | `0` 或 `1`（默认 `0`） | 设为 `1` 时连接 Telegram 测试数据中心；正式使用保持 `0` |

---

## 五、自动构建并推送镜像到 GHCR

仓库已配置 GitHub Actions 工作流 [.github/workflows/docker-publish.yml](.github/workflows/docker-publish.yml)，推送任意 Git tag 时会自动构建 `linux/amd64` Docker 镜像并推送到 `ghcr.io/<owner>/<repo>`（使用内置 `GITHUB_TOKEN`，无需额外配置 Secret）。

### 发布新版本镜像

```bash
git tag v0.1.20
git push origin v0.1.20
```

推送后工作流会自动生成并推送以下标签：
- 稳定语义化版本（如 `v0.1.20`）：同时推送 `v0.1.20`、`0.1.20`、`0.1` 与 `latest`；
- 预发布版本（如 `v0.1.0-rc.1`）：推送 `v0.1.0-rc.1` 与 `0.1.0-rc.1`（不覆盖 `latest`）；
- 也可在 GitHub 仓库的 **Actions → Publish Docker image to GHCR** 页面点击 **Run workflow** 手动触发构建（生成 `sha-<commit>` 标签）。

> 如需公开拉取镜像而免登录服务器，可在 GitHub 仓库右侧 **Packages** 中进入该镜像的 **Package settings** 将可见性改为 Public。

---

## 六、日常运维、备份与常见排查

### 更新升级

旧部署如果仍使用 Docker 命名卷，在更换 Compose 文件前先备份并迁移原卷数据，否则新版会从同级的空 `data/` 目录启动。

- **GHCR 镜像部署（在 `deploy/` 目录执行）**：更新 `deploy/.env` 中的 `PANEL_IMAGE` 标签（或使用 `:latest`），执行：
  ```bash
  docker compose pull && docker compose up -d
  ```
- **本地构建部署（在项目根目录执行）**：
  ```bash
  git pull && conda run -n telegram-admin-panel docker compose up -d --build
  ```

### 清理媒体缓存和过期上传

打开主导航中的 **「存储空间」**，选择在线账号，查看服务器上各类缓存的文件数量和占用空间。勾选要清理的类型，点击 **「清理所选」**，核对账号和预计释放空间后确认。面板不会自动清理，也不会为了统计空间自动连接离线账号。

清理只涉及所选账号的本地缓存，保留聊天记录、登录会话和云草稿。若原消息已删除或无法访问，媒体可能无法重新下载。**「过期上传与转码文件」** 仅包含至少 7 天未使用的临时文件，清理后相应的未完成上传需要重新开始。

### 备份与恢复要点

如果 `PANEL_IMAGE` 指向本地构建的加固镜像，迁移时一并保存镜像。在原机执行 `docker image save -o panel-image.tar <实际镜像名:标签>`，在目标机执行 `docker image load -i panel-image.tar`，保持镜像名和标签不变，跳过拉取远程镜像的步骤。单独迁移 HTTPS 证书和私钥，按上面的 Nginx 模板替换部署参数并验证。不要把包含密钥的备份上传到代码仓库。

在 **「账号设置 → 备份登录凭据」** 可下载单个账号的加密 `.tgbackup` 文件。面板会短暂断开该账号以读取 TDLib 登录库。备份需要管理员密码和单独的备份密码。

在 **「账号管理」** 勾选账号，或用 **「全选可备份账号」** 跨页选择当前筛选结果中的已授权账号，再点击 **「批量备份」**。下载的 ZIP 包含各账号独立加密的 `.tgbackup` 文件，以及记录成功和跳过情况的备份结果。还原时先解压 ZIP，再上传要恢复的单个文件。

在目标面板的 **「账号管理 → 还原登录凭据」** 上传备份并输入备份密码。还原会新增账号，保留目标面板上的已有账号。完成后为账号绑定目标面板的代理出口，再连接会话。迁移时先在源面板断开该账号的连接，避免两端同时使用同一会话。Telegram 已撤销或过期的会话需要重新登录。

完整备份应包含 Compose 文件同级的 `data/` 和 `.env`。复制到新机器时保留权限和数字所有者（数据子目录使用 UID/GID `10001:10001`），并一起复制 `compose.yaml` 和 `chromium-seccomp.json`。主密钥必须与原数据库配套。

备份前建议先暂停写入服务以保证 SQLite 一致性：

```bash
docker compose stop panel telegram browser
# 在此处归档 ./data 和 .env，并保留权限及所有者
docker compose start panel telegram browser
```

### 轮换 `PANEL_INTERNAL_TOKEN`

- **手动设置模式**：修改 `.env` 中的 `PANEL_INTERNAL_TOKEN`，执行 `docker compose up -d`。
- **自动生成模式**：停止服务后移除旧令牌文件，再启动服务生成新令牌：
  ```bash
  docker compose down
  sudo rm -- ./data/internal-auth/internal.token
  docker compose up -d
  ```

### 常见报错排查

- **登录后立即跳回登录页 / 报 403「请求来源无效」**：
  1. 检查是否通过 **HTTPS** 访问（正式模式 Cookie 带 `Secure`，HTTP 下浏览器不会保存）；
  2. 检查 `.env` 中的 `PANEL_DOMAIN` 是否与浏览器地址栏的域名（及非 443 端口）完全一致。
- **上传文件报 413 或隔离浏览器无法打开画面 / 实时消息不刷新**：
  对照上方 Nginx 示例检查分路径请求上限、`proxy_buffering off`、`proxy_request_buffering off`、`proxy_read_timeout 3600s` 以及 `Upgrade`/`Connection` 头。
- **启动报 `PANEL_MASTER_KEY must encode 32 bytes in URL-safe Base64`**：
  手动填写的密钥格式或长度不对（例如漏了末尾 `=`、包含 `+`/`/` 或多余空格）。请留空让容器自动生成，或使用上文命令重新生成。
- **启动报 `Set a 12+ character administrator password`**：
  `.env` 中的 `PANEL_ADMIN_PASSWORD` 少于 12 个字符。
- **提示「出口阻断」**：
  检查 Resin 网关配置与健康节点；若 Resin 在宿主机，确认填写了 `host.docker.internal` 且 Resin 监听地址允许来自 Docker 网桥的连接。
- **提示「会话服务异常」或无法连接工作进程**：
  用 `docker compose ps` 检查容器状态，并用 `docker compose logs --tail=80 telegram browser` 查看工作进程的启动日志。
- **隔离浏览器无法启动**：
  检查 Linux 宿主机是否允许容器使用非特权用户命名空间（部分 Ubuntu 24.04 默认启用 `kernel.apparmor_restrict_unprivileged_userns=1` 可能拦截 Chromium 沙箱），并查看 `docker compose logs browser`。

---

## 七、本地演示模式（Windows / 免配置试用）

本地演示模式无需填写 `.env`、无需 Resin 网关，也不需要真实 Telegram 凭据，可在本地预览账号管理、设备指纹、对话、富文本、云草稿、文件与语音、贴纸、故事、购买报价和标签页提醒。

```powershell
conda env create -f environment.yml
conda run -n telegram-admin-panel npm ci --prefix frontend
conda run -n telegram-admin-panel npm --prefix frontend run build
$env:PANEL_MODE = 'demo'
conda run --no-capture-output -n telegram-admin-panel python -m uvicorn panel.main:app --host 127.0.0.1 --port 8000
```

打开 [http://127.0.0.1:8000](http://127.0.0.1:8000)，使用默认演示账号 `admin` 和密码 `demo-workspace` 登录。

> 若当前终端 `PATH` 中没有 `conda`，可用 `& 'D:\soft\miniconda3\Scripts\conda.exe'` 替换上述命令开头的 `conda`（按本机实际安装路径调整）。

---

## 八、安全设计、设备指纹与验收

### 出口、指纹与容量

- **账号代理出口**：TDLib 和 Chromium 的连接经账号 SOCKS5 中继转发。绑定 Resin 时使用 `Platform.<UUID>` 代理身份。出口变化时，仍可用的连接继续转发，新连接使用所选代理当前提供的出口。
- **出口 IP 检测**：点击账号设置里的 **「检测当前出口」** 发起 HTTPS 请求，查看上次检测的公网 IP 和累计变化次数。首次成功检测建立基准，后续成功检测到不同的 IP 时加一。计数保存在账号数据中。
- **账号级设备指纹**：创建账号时，从 Windows、macOS、iOS 或 Android 中随机选择一套设备型号、系统版本、应用版本及同平台的浏览器 `User-Agent`，并保存系统语言 `zh-hans` 和浏览器语言 `zh-CN`。后续登录、重连和重启会复用账号已保存的资料。Telegram 官方登录设备列表的 `platform` 取自服务端返回的会话记录。Telegram 返回 `FLOOD_WAIT` 时按服务端要求暂停写入。 [Telegram 设备字段](https://core.telegram.org/method/initConnection) · [Telegram 会话字段](https://core.telegram.org/constructor/authorization) · [Telegram 限流](https://core.telegram.org/api/errors)
- **容量与隐私边界**：默认容量为 1,000 个账号、32 个并发在线会话和 4 个并发隔离浏览器，实际并发受服务器配置、活跃度和媒体体积影响。密聊加密端点位于自托管服务中；Web Push 使用从主密钥派生的稳定 VAPID 密钥且仅投递账号/对话标识与静音状态（[RFC 8291](https://www.rfc-editor.org/rfc/rfc8291.html)）；小程序设备与安全存储按面板账号、Telegram 用户、机器人与来源隔离加密保存（[Telegram Web 事件](https://core.telegram.org/api/web-events)）。

### 本地测试与验收

完整功能基准、已验收范围及真机联调项见 [功能验收清单](FEATURES.md)。本地测试文件与产物按仓库规则保留在本地（不入库）：

```powershell
conda run -n telegram-admin-panel python -m playwright install chromium
conda run -n telegram-admin-panel python -m unittest discover -s tests -v
conda run -n telegram-admin-panel npm --prefix frontend run build
```

可在独立演示服务上运行以下浏览器验收脚本（默认访问 `http://127.0.0.1:8765`，可通过 `PANEL_TEST_URL` 指定地址）：

- `tests/browser_account_details.py`：账号详情、持久化设备指纹、重连与退出重登复用、移动端布局
- `tests/browser_flow.py`：登录、账号绑定、搜索、消息发送、Resin 校验与移动端布局
- `tests/browser_features.py`：结构化消息、媒体编辑、故事等交互
- `tests/browser_push_mini.py`：闭页推送、扫码与小程序窗口

真实联调建议使用两个已授权测试账号，在 Linux 部署上分别核对登录、消息、文件、小程序与测试账单的 Resin 请求日志，并抓包确认工作容器仅向内部中继发起出站连接。
