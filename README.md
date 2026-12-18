# ZZULI Qingbao OpenAI Bridge

将郑州轻工业大学「轻宝」聊天服务接入 OpenAI 兼容客户端的轻量适配服务。

[![Tests](https://github.com/yxaoi/zzuli-qingbao-openai-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/yxaoi/zzuli-qingbao-openai-bridge/actions/workflows/test.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

通过统一的 `/v1/chat/completions` 接口发送文本消息，支持 SSE 流式输出、普通 JSON 响应和多轮会话。基于 Node.js 原生模块实现，无需安装运行时依赖、数据库或浏览器。

[快速开始](#快速开始) · [配置](#配置) · [API 使用](#api-使用) · [常见问题](#常见问题) · [兼容性说明](docs/compatibility.md)

> 本项目为非官方适配工具，与学校及上游服务提供方无隶属关系。`qingbao` 是接口中的模型别名，不代表底层模型名称。上游的服务范围、访问权限和使用限额仍然有效。

## 功能

- **OpenAI 格式接入**：提供模型列表与 Chat Completions 文本接口。
- **流式响应**：将上游 SSE 转换为标准增量响应，也可一次性返回完整回答。
- **多轮会话**：维护上游会话映射，支持顺序追问；缓存失效时通过文本历史重建上下文。
- **访客会话管理**：自动初始化公开访客会话，并在令牌临近过期时尝试续期。
- **本地访问密钥**：首次启动自动生成 API Key，默认仅监听本机。
- **轻量部署**：Node.js 22+，零运行时依赖。

兼容范围为文本聊天；图片、音频、文件、实际工具调用及 Responses API 暂不支持。详细行为见[兼容性说明](docs/compatibility.md)。

## 快速开始

安装 [Node.js 22 或更新版本](https://nodejs.org/)，然后执行：

```sh
git clone https://github.com/yxaoi/zzuli-qingbao-openai-bridge.git
cd zzuli-qingbao-openai-bridge
npm start
```

无需执行 `npm install`。也可以通过 `node src/server.mjs` 启动。

首次启动会在项目根目录创建 `.env`，并写入随机生成的 `API_KEY`。服务默认地址为 `http://127.0.0.1:8787`。在终端按 `Ctrl+C` 停止服务。

在支持 OpenAI 兼容接口的客户端中填写：

| 设置项 | 值 |
| --- | --- |
| 服务类型 | OpenAI 兼容 |
| Base URL | `http://127.0.0.1:8787/v1` |
| API Key | `.env` 中 `API_KEY=` 后面的值 |
| 模型名称 | `qingbao` |

不同客户端的地址拼接方式可能不同，最终请求路径应为 `/v1/chat/completions`，避免重复添加 `/v1`。

## 配置

编辑首次启动生成的 `.env`，保存后重启服务。完整示例见 [.env.example](.env.example)，系统环境变量优先于文件配置。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；仅本机可访问 |
| `PORT` | `8787` | 服务端口 |
| `API_KEY` | 首次启动生成 | 本地接口访问密钥 |
| `MODEL_NAME` | `qingbao` | 对外模型别名，不改变上游模型 |
| `UPSTREAM_ORIGIN` | `https://aias.zzuli.edu.cn` | 上游服务地址 |
| `AGENT_ID` | `dl1KENWKsxEiljSa_Y5Cyw` | 上游智能体标识 |
| `REQUEST_TIMEOUT_MS` | `180000` | 整次请求的超时时间，毫秒 |
| `MAX_CONCURRENT` | `1` | 最大并发数，可配置为 1–4 |
| `MAX_UPSTREAM_URL_BYTES` | `7500` | 上游请求地址的本地长度上限，字节 |
| `CORS_ORIGIN` | 空 | 允许的单个浏览器来源，例如 `http://localhost:3000` |
| `CONTEXT_OVERFLOW` | `reject` | 超长策略；可选 `latest-user`，见[上下文处理](docs/compatibility.md#上下文处理) |

如果需要从其他设备访问，可将 `HOST` 改为 `0.0.0.0`，并在客户端使用服务所在机器的地址。公网部署应配置 HTTPS 和访问控制，妥善保管 API Key。`.env` 已加入 Git 忽略规则。

## API 使用

| 方法 | 路径 | 功能 | 鉴权 |
| --- | --- | --- | --- |
| `GET` | `/health` | 本地进程状态 | 无 |
| `GET` | `/v1/models` | 可用模型列表 | Bearer Token |
| `POST` | `/v1/chat/completions` | 文本对话 | Bearer Token |

### cURL

将 `YOUR_API_KEY` 替换为 `.env` 中的实际密钥：

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qingbao",
    "messages": [{"role": "user", "content": "介绍一下学校"}],
    "stream": false
  }'
```

将 `stream` 设为 `true` 可启用流式输出；使用 cURL 时可加 `-N` 关闭输出缓冲。上述命令适用于 Bash 等 Shell。

### Python

客户端需安装 `openai` 包：`pip install openai`。

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="YOUR_API_KEY",
)

stream = client.chat.completions.create(
    model="qingbao",
    messages=[{"role": "user", "content": "介绍一下学校"}],
    stream=True,
)

for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

多轮对话时，请在每次请求的 `messages` 中提交之前的用户消息、助手回答和最新问题。

## 常见问题

### 是否需要学校账号或 Cookie？

当前实现使用指定智能体的公开访客流程，无需手动复制 Cookie。若上游关闭公开入口或改为要求登录，服务会报错，不会绕过登录限制。

### 为什么某些问题无法回答？

回答范围由上游智能体决定。适配服务只转换协议，无法覆盖其系统提示词、知识范围或服务限制，也不保证提供通用模型的能力。

### 为什么出现 413 或上下文丢失？

上游将消息放入 GET 地址。会话缓存命中时只发送最新一问；未命中时会重建历史，此时长提示词和历史可能超过地址限制。请原样保留之前的问答；响应头 `X-Bridge-Context: native-history` 可用于确认是否续接。默认超长返回 413，本地长度检查失败不会消耗原会话缓存，可以缩短最后一问后重试。可选降级策略可能舍弃部分上下文；调大本地上限并不保证上游接受更长请求。详见[上下文处理](docs/compatibility.md#上下文处理)。

### 为什么出现 429？

默认只允许一个请求同时生成回答。请等待当前请求完成，或关闭客户端自动生成标题、翻译等额外请求。上游也可能返回自己的限流错误。

### 常见错误码

| 状态码 | 含义与处理 |
| --- | --- |
| `400` | 参数不支持或格式错误，检查错误信息和兼容范围 |
| `401` | 本地 API Key 不匹配 |
| `413` | 消息或上下文过长 |
| `429` | 本地并发已满或上游繁忙 |
| `502` | 上游请求失败、连接中断或协议变化 |
| `504` | 请求超过超时时间 |

`/health` 只表示本地服务正在运行，不代表上游一定可用。

## 开发与测试

```sh
npm test
```

离线测试覆盖鉴权、签名、SSE 解码、会话续接和错误处理，不向上游发送消息。GitHub Actions 在 Windows / Linux、Node.js 22 / 24 上执行测试。

手动联调可运行 `node scripts/probe.mjs`；服务启动后可运行 `node scripts/smoke.mjs`。这些脚本会发送实际测试问题。

欢迎提交 Issue 或 Pull Request。问题报告请附上运行环境、错误码和最小复现步骤，并移除 API Key、Cookie、访客令牌和个人聊天内容。

## 许可证

本项目采用 [MIT License](LICENSE)。
