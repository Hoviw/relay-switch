# Relay Switch

Relay Switch 是一套自托管的 AI API 中转管理工具。Codex、Claude Code 和 OpenAI 兼容客户端接入固定网关后，可在网页中切换上游。服务面向单实例部署，可使用 Node.js 22+ 直接运行，也可使用 Docker Compose。

## 在服务器上启动

在解压后的 `relay-switch` 目录中运行以下命令。应用无第三方运行依赖。

```bash
npm run init
npm start
```

如果服务器只有 Docker Compose 和 OpenSSL，用下面的命令初始化配置并启动。已有 `.env` 时会保留现有文件。

```bash
if [ ! -e .env ]; then
  (umask 077
    printf 'ADMIN_TOKEN=%s\nRELAY_TOKEN=%s\nSTORE_KEY=%s\n' \
      "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
  )
fi
docker compose up -d --build
```

两种方式默认均可从服务器的 `127.0.0.1:8787` 访问。先在服务器验证服务，再从电脑用 SSH 本地转发访问控制台。将 `user@server` 替换为登录服务器的用户名和地址。

```bash
curl --fail http://127.0.0.1:8787/healthz
```

```bash
ssh -N -L 8787:127.0.0.1:8787 user@server
```

保持 SSH 连接打开，在电脑浏览器访问 `http://127.0.0.1:8787`。在服务器的 `relay-switch` 项目目录中运行以下命令，查看网页登录所需的管理令牌。

```bash
grep '^ADMIN_TOKEN=' .env
```

复制 `ADMIN_TOKEN=` 后面的值，填入登录页的「管理令牌」。客户端使用同文件中的 `RELAY_TOKEN`。如果客户端运行在服务器上，也可直接使用服务器的回环地址。

### 更新现有安装

Linux 上用 `git clone` 和 `npm start` 部署时，在项目目录用原启动用户执行以下命令。

```bash
git pull --ff-only && npm restart
```

以后只重启服务时执行 `npm restart`。命令会接管该目录下的旧进程，等待它退出，再后台启动服务。日志写入 `relay-switch.log`。

如果 8787 由 `docker-proxy` 监听，先用 `docker ps` 确认对应容器。使用 Docker Compose 部署时，在原 Compose 目录拉取更新后运行 `docker compose up -d --build`。项目的镜像会在构建时复制源码，构建后新容器才会加载更新。

## 切换服务器上 Codex 的额度来源

适用于 Codex CLI 和 Relay Switch 在同一台服务器上运行的安装。顶部选择「Codex」，在「供应商」视图中点卡片上的「启用」，即可选择下一次启动采用的额度来源。

- **OpenAI Official 卡片**使用当前 Linux 用户登录的 ChatGPT 账号额度。首次登录时，在服务器的 Relay Switch 目录运行 `npm run codex -- login`，按 Codex 提示完成设备授权。可在卡片上点「编辑」设置官方模型，也可启动后用 Codex 的 `/model` 选择。
- **中转卡片**通过本机网关使用所选上游的 API Key 和额度。首次启用时，如供应商还没有默认模型，页面会提示填写。网关的自动故障切换会按配置尝试备用线路。

每次切换后启动一个新的 Codex 会话。若要在任何项目目录直接输入 `codex`，先用运行 Codex 的同一个服务器用户，在 Relay Switch 目录执行一次终端接入。下面以 Bash 为例。

```bash
npm run codex:install -- bash
source ~/.bashrc
codex --relay-status
codex
```

安装命令在 Bash 配置中加入调用项目启动器的 `codex` 函数。Zsh 使用 `npm run codex:install -- zsh`，再按提示加载配置。原来通过 `npm run codex` 的方式也可使用。

`codex --relay-status` 向正在运行的 Relay Switch 查询网页保存的额度来源，并显示它连接的服务地址。如果终端提示服务版本旧或配置不匹配，从对应的部署目录重启服务，并用 `type codex` 检查终端函数指向的项目目录。在中转模式下发一条新消息，可以在网页的「请求记录」确认实际收到该请求的线路。

网页保存的是启动选项。启动器用当前 Linux 用户的 Codex 原生登录，并通过单次启动参数选择连接方式。 [Codex 登录说明](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)

## 添加中转站

1. 在顶部选择 Codex 或 Claude Code，点右侧加号。在预设页选择自定义配置或 OpenAI API、Anthropic API、DeepSeek、Kimi Code 等适用的预设。也可以点「导入 CC Switch 链接」，粘贴中转站网站提供的 `ccswitch://` 供应商链接。
2. 核对名称、上游 Base URL、鉴权方式和上游 API Key。手动添加时默认自动补齐 `/v1`。如果上游文档给出的 Base URL 需要直接拼接 `/responses` 或 `/chat/completions`，关闭「自动补齐上游 /v1 前缀」。
3. 对 OpenAI 线路勾选它实际支持的接口。Codex 使用 Responses。只提供 Chat Completions 的上游可用于对应的 OpenAI 兼容客户端。
4. 点「保存并启用」或在卡片上点「启用」。Codex 的额度来源会在下次通过启动器运行时生效。「网关路由」视图可以单独管理网关的主线路和自动故障切换，备用优先级数字越小越先尝试。
5. 点击「测试」检查上游的模型列表接口。部分中转站只提供推理接口，模型列表测试与实际推理可用性需分别验证。

链接导入可读取 Claude Code 的内嵌环境配置，以及 Codex 常用的内嵌 TOML 供应商表。网关只提取供应商连接、接口和模型字段。多个候选地址可以单独添加为备用线路。客户端继续使用网关的固定 Base URL，只有经过网关的请求才会随控制台切换。 [CC Switch 官方链接生成器](https://ccswitch.io/deplink)

如果线路使用不同的模型 ID，可在每条线路填自己的映射。例如主线路填 `my-model=vendor-a-model`，备用线路填 `my-model=vendor-b-model`。客户端始终请求 `my-model`。映射对推理请求体中的 `model` 字段生效，模型列表继续由上游提供。

## 接入客户端

控制台的「客户端接入」页可生成可复制的配置。如果通过 SSH 打开控制台，而客户端通过域名访问，先在该页把地址改成客户端实际使用的地址。

也可在该页的「发布 CC Switch 配置」选择 Codex 或 Claude Code 并生成链接，然后点击「在 CC Switch 打开」或「复制链接」。接收人安装 CC Switch 后可以用链接导入该网关，默认勾选导入后切换。生成的链接包含客户端网关令牌，只分享给获准使用网关的人。 [CC Switch 站长接入指南](https://github.com/farion1231/cc-switch/blob/main/docs/guides/deeplink-site-integration-guide-zh.md)

| 客户端 | Base URL | 对应上游 |
| --- | --- | --- |
| Codex CLI | `https://relay.example.com/openai/v1` | OpenAI Responses |
| Claude Code | `https://relay.example.com/anthropic` | Anthropic Messages |
| OpenAI 兼容客户端 | `https://relay.example.com/openai/v1` | OpenAI Responses 或 Chat Completions |

将下方 Codex 配置合并进现有的 `~/.codex/config.toml`。用上游接受的模型名或自己的映射名替换 `REPLACE_WITH_MODEL`，在运行 Codex 的环境中设置 `RELAY_TOKEN`。

```toml
model_provider = "relay_switch"
model = "REPLACE_WITH_MODEL"

[model_providers.relay_switch]
name = "Relay Switch"
base_url = "https://relay.example.com/openai/v1"
env_key = "RELAY_TOKEN"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
```

Claude Code 在启动前设置这两个环境变量。如果原环境还设置了其他 Anthropic API 鉴权变量或覆盖了模型名，检查其取值是否与你的接入配置一致。

```bash
export ANTHROPIC_BASE_URL="https://relay.example.com/anthropic"
export ANTHROPIC_AUTH_TOKEN="REPLACE_WITH_RELAY_TOKEN"
claude
```

## 使用域名与 HTTPS

如果客户端从公网访问，使用 HTTPS 反代服务器回环端口。以下是 Nginx 示例，域名和证书路径应替换为实际值。反代需允许 SSE 长连接并关闭响应缓冲。

```nginx
server {
    listen 443 ssl;
    server_name relay.example.com;
    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    client_max_body_size 32m;
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 600s;
    }
}
```

通过 HTTPS 使用控制台时，可在 `.env` 中设 `SECURE_COOKIE=1` 并重启服务。设为 1 后，管理会话 Cookie 只通过 HTTPS 发送。Docker 下更改 `.env` 后运行 `docker compose up -d` 来重新创建使用旧环境变量的容器。

## 路由与运维

- **自动切换**默认关闭。开启后，连接错误、等待上游响应头超时、HTTP 408、429 和 5xx 会尝试下一个已启用且支持该接口的线路。下一次请求仍从主线路开始。一个请求被多个上游接收时可能产生多次计费。
- **流式与会话**使用 HTTP/SSE 原样转发。网关发出响应头后停止尝试备用线路。带 `previous_response_id` 或 `conversation` 的 Responses 请求只尝试本次选出的第一条线路，会话状态依赖原上游。跨上游切换时，如客户端依赖它们，可开启新会话。
- **协议范围**包括模型列表、Responses 创建及压缩、Chat Completions、Messages 和 token 计数。上游需实现同一协议，网关按原协议转发。OpenAI 和 Anthropic 的请求格式分别配置。
- **凭据与数据**。使用 `ADMIN_TOKEN` 管理中转站，使用 `RELAY_TOKEN` 调用网关。上游密钥使用 AES-256-GCM 存储。备份时一起保留 `.env` 和数据目录，Docker 的数据位于 `relay-data` 命名卷。升级应用时复用原有的 `STORE_KEY`。
- **请求记录**。控制台显示进程启动后完成的转发次数和最近 100 条结果，包含线路、状态码和耗时。记录保存在内存中，内容限于请求元数据。
- **超时**。直接运行时可设置 `APP_HOST`、`APP_PORT` 和 `DATA_DIR`。两种方式均可通过 `UPSTREAM_HEADER_TIMEOUT_SECONDS` 设置每次等待上游响应头的秒数，默认 90 秒。已连接的上游在 120 秒无数据后会断开。若开启多条备用线路，反代的等待时间应覆盖预计的切换耗时。

在 Node.js 22+ 上运行 `npm test` 可执行本地模拟上游的集成测试。

功能参考自 [CC Switch](https://github.com/farion1231/cc-switch)。客户端配置可查阅 [Codex 配置参考](https://developers.openai.com/codex/config-reference) 和 [Claude Code 网关文档](https://code.claude.com/docs/en/llm-gateway)。
