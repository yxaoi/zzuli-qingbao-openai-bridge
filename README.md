# 轻宝 OpenAI 兼容服务

`zzuli-qingbao-openai-bridge` · Node.js 22+ · MIT

将郑州轻工业大学公开访客智能体转换为 OpenAI Chat Completions 格式。使用网页正常提供的访客会话，无需复制浏览器 Cookie，不需要安装浏览器或 npm 依赖。模型名称 `qingbao` 指向该智能体，并不代表底层模型名称。

本项目是非官方协议适配工具，与学校或上游服务提供方无隶属关系。上游的服务范围、访问权限和限额仍然有效；本项目不提供模型权重，也不能移除智能体的回答范围限制。默认仅监听本机。

## WorkBuddy 使用说明

先按下方说明启动服务，再在生成的 `.env` 中添加 `CONTEXT_OVERFLOW=latest-user` 并重启。这会识别 WorkBuddy 的消息封装，移除客户端附加的环境、身份、记忆和系统提示词，同时保留真实问答用于会话续接。历史过长时可能舍弃较早轮次；工具调用仅兼容纯文本回答，不支持 Agent 文件操作或命令执行。

## 启动

需要 **Node.js 22 或更新版本**。在本目录打开终端运行：

```sh
git clone https://github.com/lxr11221/zzuli-qingbao-openai-bridge.git
cd zzuli-qingbao-openai-bridge
```

```powershell
npm start
```

也可以直接运行 `node src/server.mjs`。首次启动会在项目根目录自动创建 `.env`，其中包含随机生成的本地访问密钥。退出前台服务使用 Ctrl+C。

| 客户端设置 | 填写值 |
| --- | --- |
| 服务类型 | OpenAI 兼容 |
| Base URL / API 地址 | `http://127.0.0.1:8787/v1` |
| API Key | `.env` 中 `API_KEY=` 后面的值 |
| 模型 ID | `qingbao` |

在 Cherry Studio 中添加 OpenAI 类型提供商，填写上述地址、密钥和模型；关闭自动生成标题、翻译等额外请求可以避免单并发时出现 429。不同客户端的地址输入规则不同，最终请求路径应为 `/v1/chat/completions`，避免重复 `/v1`。

服务默认只监听本机 `127.0.0.1`。`.env` 是本地密钥文件，已加入 `.gitignore`。如果使用网页客户端，可在 `.env` 设置单个精确来源，例如 `CORS_ORIGIN=http://localhost:3000`；桌面客户端通常无需设置。

## 接口和示例

- `GET /health`：本地进程健康状态，不调用上游，不代表上游一定可用。
- `GET /v1/models`：返回 `qingbao`。
- `POST /v1/chat/completions`：文本请求，支持 `stream: false` 和 `stream: true`。
- `/v1/*` 必须携带 `Authorization: Bearer <API_KEY>`。

PowerShell 非流式调用：

```powershell
$bridgeKey = (Get-Content .env | Where-Object { $_ -match "^API_KEY=" }) -replace "^API_KEY=", ""
$requestBody = @{
  model = "qingbao"
  messages = @(@{ role = "user"; content = "介绍一下学校" })
  stream = $false
} | ConvertTo-Json -Depth 10
Invoke-RestMethod -Uri "http://127.0.0.1:8787/v1/chat/completions" `
  -Method Post -Headers @{ Authorization = "Bearer $bridgeKey" } `
  -ContentType "application/json; charset=utf-8" `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($requestBody))
```

Python OpenAI SDK 示例（自行安装 `openai`，仅客户端需要）：

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="填入 .env 中的 API_KEY",
)
stream = client.chat.completions.create(
    model="qingbao",
    messages=[{"role": "user", "content": "介绍一下学校"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

## 兼容范围

- **支持文本与多轮对话**。客户端每次仍应提交完整 `messages`。服务在内存中缓存最多 100 个对话前缀，30 分钟过期；顺序追问且历史完全匹配时，使用上游原生 `chatId`，只发送最新一问。重复请求、分支、缓存失效或服务重启后，历史会合并成带角色标签的文本，在新上游会话中提交。可以提供 `user` 字段区分客户端。
- **system/developer 为文本兼容**，没有真正的上游系统角色优先级，无法替换学校智能体本身的提示词。首次导入历史也不是原生角色数组，效果由上游决定。
- **流式输出**返回标准 `chat.completion.chunk` 和 `[DONE]`，非流式返回 `chat.completion`。可见推理片段如果存在，以扩展字段 `reasoning_content` 返回；内部工具输出不混入正文。知识库引用标记按原文保留，尚未转换成客户端可点击引用。
- **WorkBuddy 等工具型客户端**：接受空 `tools: []`，以及 `tool_choice: auto`/省略时附带的可选工具列表，返回纯文本回答。`tool_choice: none` 同样可用。这不提供工具执行能力，不能通过本服务让 WorkBuddy 读写文件、运行命令或完成 Agent 工具循环。可选工具降级时响应带有 `X-Bridge-Tools: text-only`，日志仅记录工具数量，不记录提示词、工具定义或密钥。`tool_choice: required`、指定工具、工具调用历史和工具结果仍明确报错；旧版 `functions`/`function_call` 采取相同规则。
- **不支持**图片、文件、音频、实际客户端工具调用、JSON Schema / JSON mode、Responses API、Embeddings、多个候选结果。遇到相关能力请求会返回错误。
- **无法控制上游采样参数**。`temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`seed`、重复惩罚等参数为客户端兼容而接受，但不传给上游、不保证生效。`stream_options.include_usage` 不提供额外用量块；上游没有可靠 token 统计，非流式 `usage` 为 `null`。
- **长度受上游限制**：网页协议将消息签名放在 GET 地址中。本地默认限制地址为 7500 字节（保守值，不是已测得的精确上游阈值），超长返回 413；中文字符、历史和签名都会占用空间，不能按“7500 字”理解。连续会话可避免重复发送历史，但单条消息仍受限。实测约 14 KB 的 GET 地址被上游拒绝，当前消息路由 POST 返回 405，仅允许 GET；无消息参数路径的 POST 返回 404。
- **可选超长处理**：默认 CONTEXT_OVERFLOW=reject，保留完整请求语义并在过长时报错。latest-user 对普通请求在超长时仅保留最后一问，不截断用户原文；普通降级请求不写入历史续接缓存。
- **WorkBuddy 多轮兼容**：启用 latest-user 且识别到首轮 user-context + user_query 封装后，去掉客户端 system/developer 消息及每轮环境、身份、记忆、时间附加块，保留真实 user/assistant 问答。后续只带 additional-data 的封装也会在这个已确认的聊天中提取。用整理后的问答匹配缓存，顺序追问复用上游原生 chatId；动态时间等变化不会破坏续接。缓存失效、分支、重启时重建真实问答，过长则按完整轮次丢弃最旧内容，尽量保留最近问答。极长历史仍不保证完整记忆，最后一问本身过长会报错。未知封装保持原文。此方式支持文本上下文，不提供工具执行能力。响应头 X-Bridge-Context 区分 workbuddy-history、native-history、recent-history 和普通 latest-user；识别 WorkBuddy 时带 X-Bridge-Input: workbuddy-user-query。日志仅记录数量/字节数，不记录聊天原文。
- 默认最大并发为 **1**，繁忙时返回 429 和 `Retry-After`；没有账号池、自动重试发送或额度绕过。服务额度、知识范围和可用性由上游决定。
- 客户端断开会取消本地上游 HTTP 连接；不保证学校后端已经开始的推理任务立即停止或不计入额度。流中发生错误会返回 OpenAI 风格 `error` 事件并关闭连接，不伪造成功的 `[DONE]`。

## 配置

`.env.example` 给出完整配置；修改 `.env` 后重启生效。系统环境变量优先于 `.env`。

| 变量 | 默认值 |
| --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` |
| `MODEL_NAME` | `qingbao` |
| `UPSTREAM_ORIGIN` | `https://aias.zzuli.edu.cn` |
| `AGENT_ID` | `dl1KENWKsxEiljSa_Y5Cyw` |
| `REQUEST_TIMEOUT_MS` | `180000`，包含初始化与完整生成 |
| `MAX_CONCURRENT` | `1`，配置范围 1–4 |
| `MAX_UPSTREAM_URL_BYTES` | `7500`，调大不保证上游接受 |
| `CORS_ORIGIN` | 空，默认不开放浏览器跨域 |
| `CONTEXT_OVERFLOW` | `reject`；可选 `latest-user`，含义见上述超长处理 |

凭证仅存在于进程内存；上游仍会保存聊天记录。访客令牌临近过期时按网页流程续期，续期失败将明确报错；可以重启以重新走公开访客初始化流程。如果学校关闭公开访客入口或要求登录，本程序会停止并报错。

## 验证与排错

```powershell
npm test                  # 离线协议与 HTTP 测试，不向学校发消息
node scripts/probe.mjs    # 独立验证上游，发送一次简短提问
node scripts/smoke.mjs    # 服务运行后验证模型列表、非流式问答和流式追问
```

- `401 invalid_api_key`：填写本地 `.env` 密钥，不是学校网页令牌。
- `429 local_busy`：当前正在回答，请稍后再试；关闭客户端额外的自动请求。
- `413 context_too_long` / 上游 HTTP 414：缩短单条消息、系统提示词或历史。
- `502 upstream_*`：检查上游是否可正常访问，可能是网页协议变更、访客入口关闭或上游失败。
- `504 request_timeout`：本次请求超过超时。
- `EADDRINUSE`：端口已被使用，可修改 `PORT` 后重启。

协议依据：2026-12-16 对公开网页正常请求的观察，调用链为初始化 → 建立访客会话 → 获取会话配置 → 生成短时消息 JWT → `/api/chat/v3/chat/msg/...` SSE。上游协议变化可能导致适配失效。仓库仅包含适配代码与测试，不包含上游网页脚本、访客凭证或用户聊天记录。

## 开发与许可证

运行 `npm test` 执行离线测试。GitHub Actions 在 Windows / Linux、Node.js 22 / 24 上运行测试，不向学校服务发送请求。`scripts/probe*.mjs` 和 `scripts/smoke*.mjs` 是手动网络验证脚本，运行时可能向上游发送测试问题；其中以 `smoke` 开头的脚本需要先启动本地服务。

代码使用 [MIT License](LICENSE)。提交问题报告时请移除 API Key、Cookie、访客令牌和个人聊天内容。
