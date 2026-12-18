import { createServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { ApiError, errorBody } from "./errors.mjs";
import { extractWorkBuddyQuery, normalizeWorkBuddyHistory } from "./workbuddy.mjs";

function fail(message, code = "invalid_request") { throw new ApiError(400, message, code); }
export function toolCompatibility(body) {
  for (const key of ["tools", "functions"]) {
    if (body[key] != null && !Array.isArray(body[key])) fail(`${key} 必须是数组`);
  }
  for (const key of ["tool_choice", "function_call"]) {
    if (body[key] != null && body[key] !== "auto" && body[key] !== "none") {
      fail("当前模型仅支持文本回答，不能执行强制或指定工具调用；请在客户端关闭工具/Agent 功能，或切换支持工具调用的模型", "tool_calling_not_supported");
    }
  }
  const count = (body.tool_choice === "none" ? 0 : body.tools?.length || 0) + (body.function_call === "none" ? 0 : body.functions?.length || 0);
  return { textOnly: count > 0, count };
}
export function normalizeRequest(body, model) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("请求体必须是 JSON 对象");
  if (body.model !== model) throw new ApiError(404, `可用模型为 ${model}`, "model_not_found");
  if (body.stream !== undefined && typeof body.stream !== "boolean") fail("stream 必须是布尔值");
  if (body.n !== undefined && body.n !== 1) fail("仅支持 n=1", "unsupported_parameter");
  toolCompatibility(body);
  for (const key of ["response_format", "logprobs", "top_logprobs", "stop", "modalities", "audio"]) {
    if (body[key] != null) fail(`暂不支持 ${key}`, "unsupported_parameter");
  }
  if (body.user !== undefined && typeof body.user !== "string") fail("user 必须是字符串");
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 200) fail("messages 必须包含 1 到 200 条消息");
  const messages = body.messages.map(message => {
    if (message?.role === "tool" || message?.role === "function") fail("当前模型不能续接工具执行结果，请新建纯文本对话或切换支持工具调用的模型", "tool_calling_not_supported");
    if (!message || !["system", "developer", "user", "assistant"].includes(message.role)) fail("仅支持 system/developer/user/assistant 文本消息");
    if ((message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length)) || message.function_call) fail("当前模型不能续接工具调用历史，请新建纯文本对话或切换模型", "tool_calling_not_supported");
    let content = message.content;
    if (Array.isArray(content)) {
      if (content.some(part => part?.type !== "text" || typeof part.text !== "string")) fail("暂不支持图片、文件或音频输入", "unsupported_parameter");
      content = content.map(part => part.text).join("\n");
    }
    if (typeof content !== "string") fail("消息 content 必须为文本");
    return { role: message.role, content };
  });
  const last = messages.at(-1);
  if (last.role !== "user" || !last.content.trim()) fail("最后一条消息必须是非空 user 消息");
  if (messages.reduce((sum, m) => sum + Buffer.byteLength(m.content), 0) > 200000) throw new ApiError(413, "消息总长度过大", "context_too_long");
  return messages;
}

export function transcript(messages) {
  if (messages.length === 1) return messages[0].content;
  return "以下是客户端提供的对话记录。请结合上下文回答最后一条用户消息。\n\n" + messages.map(m => `[${m.role}]\n${m.content}`).join("\n\n");
}

function authorized(header, key) {
  const a = Buffer.from(header || ""), b = Buffer.from(`Bearer ${key}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}
async function readBody(req, signal) {
  let bytes = 0, chunks = [];
  const aborted = () => req.destroy();
  signal.addEventListener("abort", aborted, { once: true });
  try {
    for await (const part of req) {
      bytes += part.length;
      if (bytes > 1048576) throw new ApiError(413, "请求体超过 1 MB", "request_too_large");
      chunks.push(part);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { fail("请求体不是有效 JSON"); }
  } finally { signal.removeEventListener("abort", aborted); }
}

export function createApp({ upstream, apiKey, model = "qingbao", timeoutMs = 180000, maxConcurrent = 1, corsOrigin = "", contextOverflow = "reject" }) {
  if (!apiKey) throw new Error("API_KEY is required");
  if (!["reject", "latest-user"].includes(contextOverflow)) throw new Error("CONTEXT_OVERFLOW must be reject or latest-user");
  let active = 0;
  const cache = new Map();
  const keyFor = (scope, messages) => createHash("sha256").update(JSON.stringify([scope, messages])).digest("hex");
  return createServer(async (req, res) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("Request timeout")), timeoutMs);
    timer.unref();
    const signal = abort.signal;
    res.on("close", () => { clearTimeout(timer); if (!res.writableEnded) abort.abort(new Error("Client disconnected")); });
    let occupied = false, heartbeat;
    try {
      const path = new URL(req.url, "http://localhost").pathname.replace(/\/$/, "");
      if (corsOrigin && req.headers.origin === corsOrigin) {
        res.setHeader("Access-Control-Allow-Origin", corsOrigin);
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Vary", "Origin");
        if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      }
      if (path === "/health" && req.method === "GET") return json(res, 200, { status: "ok", model, active_requests: active });
      if (!authorized(req.headers.authorization, apiKey)) throw new ApiError(401, "API Key 无效，请使用本地 .env 中的 API_KEY", "invalid_api_key");
      if (path === "/v1/models" && req.method === "GET") return json(res, 200, { object: "list", data: [{ id: model, object: "model", created: 0, owned_by: "qingbao-bridge" }] });
      if (path !== "/v1/chat/completions" || req.method !== "POST") throw new ApiError(404, "接口不存在", "not_found");
      if (!req.headers["content-type"]?.includes("application/json")) throw new ApiError(415, "请使用 Content-Type: application/json", "unsupported_media_type");
      const body = await readBody(req, signal);
      const rawMessages = normalizeRequest(body, model);
      const workbuddyHistory = contextOverflow === "latest-user" ? normalizeWorkBuddyHistory(rawMessages) : null;
      const messages = workbuddyHistory?.messages || rawMessages;
      if (workbuddyHistory) {
        res.setHeader("X-Bridge-Input", "workbuddy-user-query");
        res.setHeader("X-Bridge-Context", "workbuddy-history");
        console.warn(`[compat] WorkBuddy history normalized: ${messages.length} conversation messages retained, ${workbuddyHistory.removedBytes} bytes of client context removed.`);
      }
      const compatibility = toolCompatibility(body);
      if (compatibility.textOnly) {
        res.setHeader("X-Bridge-Tools", "text-only");
        console.warn(`[compat] ${compatibility.count} optional tool definitions received; returning text only (no tool execution).`);
      }
      if (active >= maxConcurrent) throw new ApiError(429, "本地并发已满，请等待当前回答完成", "local_busy");
      occupied = true; active++;
      await upstream.ensureSession(signal);
      const scope = [body.user || "default", compatibility.textOnly, !!workbuddyHistory];
      const cacheKey = keyFor(scope, messages.slice(0, -1));
      const previous = cache.get(cacheKey);
      const valid = previous && previous.generation === upstream.generation && previous.expires > Date.now();
      if (previous && !valid) cache.delete(cacheKey);
      if (valid) res.setHeader("X-Bridge-Context", "native-history");
      let chatId = valid ? previous.chatId : 0;
      let prompt = valid ? messages.at(-1).content : transcript(messages);
      const capabilityNote = compatibility.textOnly ? "接口能力说明：当前连接只支持文本回答，没有连接客户端工具，不能读取或修改用户本地文件，也不能执行命令。请勿声称已完成这些操作；需要时向用户提供文字说明。\n\n" : "";
      prompt = capabilityNote + prompt;
      let contextDropped = false;
      try { upstream.validatePrompt?.(prompt, { chatId }); } catch (error) {
        if (error.code !== "context_too_long" || contextOverflow !== "latest-user") throw error;
        if (workbuddyHistory) {
          // On a cache miss, rebuild as much recent real conversation as fits.
          // Never split or truncate an individual user message.
          chatId = 0;
          let start = 0;
          for (;;) {
            const next = messages.findIndex((m, index) => index > start && m.role === "user");
            start = next < 0 ? messages.length - 1 : next;
            prompt = capabilityNote + transcript(messages.slice(start));
            try { upstream.validatePrompt?.(prompt, { chatId }); break; } catch (fitError) {
              if (fitError.code !== "context_too_long") throw fitError;
              if (start === messages.length - 1) throw new ApiError(413, "用户输入本身仍超过上游限制，请缩短输入。", "last_message_too_long");
            }
          }
          res.setHeader("X-Bridge-Context", "recent-history");
          console.warn(`[compat] WorkBuddy recent history: ${messages.length - start} messages retained, ${start} oldest messages omitted.`);
        } else {
        const latest = messages.at(-1).content;
        const workbuddy = extractWorkBuddyQuery(latest);
        prompt = capabilityNote + (workbuddy ? workbuddy.text : latest);
        chatId = 0;
        try { upstream.validatePrompt?.(prompt, { chatId }); } catch (shortError) {
          if (shortError.code === "context_too_long") throw new ApiError(413, workbuddy ? "已提取 WorkBuddy 的 user_query，但用户输入本身仍超过上游长度限制。请缩短输入或更换上游。" : "最后一条 API 消息仍超长，可能包含客户端附加上下文；未识别到受支持的 WorkBuddy 消息封装。请使用纯文本模式或更换支持长上下文的上游。", "last_message_too_long");
          throw shortError;
        }
        contextDropped = true;
        res.setHeader("X-Bridge-Context", "latest-user");
        if (workbuddy) {
          res.setHeader("X-Bridge-Input", "workbuddy-user-query");
          console.warn(`[compat] WorkBuddy user_query extracted; removed ${workbuddy.removedBlocks} context blocks (${workbuddy.removedBytes} bytes); user input preserved (${Buffer.byteLength(workbuddy.text)} bytes).`);
        }
        console.warn(`[compat] latest-user mode omitted ${messages.length - 1} preceding messages; starting an independent text conversation.`);
        }
      }
      const id = `chatcmpl-${randomUUID().replaceAll("-", "")}`;
      const created = Math.floor(Date.now() / 1000);
      let output = "", reasoning = "", done = false;
      const chunk = (delta, finish = null) => ({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] });
      async function send(data) {
        signal.throwIfAborted();
        if (!res.write(`data: ${JSON.stringify(data)}\n\n`)) await once(res, "drain", { signal });
      }
      signal.throwIfAborted();
      // Consume only after local validation, immediately before advancing this chat.
      // No await between lookup and consumption: concurrent forks cannot reuse it.
      // Once dispatch starts, failures must not restore potentially advanced state.
      if (valid && chatId === previous.chatId) cache.delete(cacheKey);
      for await (const part of upstream.chat(prompt, { chatId, signal })) {
        if (body.stream && !res.headersSent) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
          await send(chunk({ role: "assistant", content: "" }));
          heartbeat = setInterval(() => { if (!res.destroyed && !res.writableNeedDrain) res.write(": keep-alive\n\n"); }, 15000);
          heartbeat.unref();
        }
        if (part.chatId) chatId = part.chatId;
        if (part.content) { output += part.content; if (body.stream) await send(chunk({ content: part.content })); }
        if (part.reasoning_content) { reasoning += part.reasoning_content; if (body.stream) await send(chunk({ reasoning_content: part.reasoning_content })); }
        if (part.done) done = true;
      }
      if (!done || !output) throw new ApiError(502, "上游未返回完整的文本回答", "upstream_incomplete");
      if (chatId && !contextDropped) {
        for (const [key, entry] of cache) if (entry.expires <= Date.now()) cache.delete(key);
        while (cache.size >= 100) cache.delete(cache.keys().next().value);
        cache.set(keyFor(scope, [...messages, { role: "assistant", content: output }]), { chatId, generation: upstream.generation, expires: Date.now() + 30 * 60 * 1000 });
      }
      if (body.stream) {
        await send(chunk({}, "stop"));
        // Upstream does not provide reliable token usage; do not fabricate counts.
        res.end("data: [DONE]\n\n");
      } else {
        const message = { role: "assistant", content: output };
        if (reasoning) message.reasoning_content = reasoning;
        json(res, 200, { id, object: "chat.completion", created, model, choices: [{ index: 0, message, finish_reason: "stop" }], usage: null });
      }
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const safe = signal.aborted ? new ApiError(504, "请求超时或已取消", "request_timeout") : error instanceof ApiError ? error : new ApiError(502, "请求失败，请重试；若持续出现请检查上游服务", "request_failed");
      if (res.headersSent) res.end(`data: ${JSON.stringify(errorBody(safe))}\n\n`);
      else { if (safe.status === 429) res.setHeader("Retry-After", "10"); json(res, safe.status, errorBody(safe)); }
    } finally {
      clearTimeout(timer); clearInterval(heartbeat);
      if (occupied) active--;
    }
  });
}
