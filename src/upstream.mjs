import { createHmac, randomInt } from "node:crypto";
import { ApiError } from "./errors.mjs";
import { parseSSE } from "./sse.mjs";

export function signParams(params, method, path, token) {
  const value = item => typeof item === "object" ? JSON.stringify(item) : String(item);
  const canonical = Object.keys(params).sort().filter(key => {
    const v = params[key];
    return key !== "s" && v != null && v !== "" && !(typeof v === "object" && !Object.keys(v).length);
  }).map(key => {
    const v = params[key];
    return `${key}=${Array.isArray(v) ? JSON.stringify(v.map(x => x == null ? "" : value(x))) : value(v)}`;
  }).join("&");
  return createHmac("sha256", token).update(`${method.toUpperCase()}\n${path.replace(/^\/+|\/+$/g, "")}\n${canonical}`).digest("hex");
}

export function signMessage(data, user, checkCode, now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  const key = `${user.id}_${Buffer.from(checkCode, "base64").toString("utf8")}_${user.code}`;
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ data: { ...data, askUserId: user.id }, iss: "chatMsg", aud: "aias.com", iat: seconds - 120, nbf: seconds - 120, exp: seconds + 120 })).toString("base64url");
  const input = `${header}.${payload}`;
  return `${input}.${createHmac("sha256", key).update(input).digest("base64url")}`;
}

export class Upstream {
  constructor({ origin = "https://aias.zzuli.edu.cn", agentId = "dl1KENWKsxEiljSa_Y5Cyw", maxUrlBytes = 7500, fetchImpl = fetch } = {}) {
    this.origin = new URL(origin).origin;
    this.agentId = agentId;
    this.maxUrlBytes = maxUrlBytes;
    this.fetch = fetchImpl;
    this.cookies = new Map();
    this.token = "";
    this.expires = 0;
    this.generation = 0;
  }

  async request(path, { method = "GET", params = {}, signal, stream = false, signed = true, body } = {}) {
    const url = new URL(path, this.origin);
    const query = stream ? { ...params } : { ...params, t: Date.now() };
    if (this.token && signed && !stream) query.s = signParams({ ...query, ...body }, method, url.pathname, this.token);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const headers = { Referer: `${this.origin}/agent/chat/${this.agentId}`, Origin: this.origin, Accept: stream ? "text/event-stream" : "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (body) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await this.fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal, redirect: "error" });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(502, `无法连接上游服务 (${error.cause?.code || error.code || "network_error"})`);
    }
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";", 1)[0], equal = pair.indexOf("=");
      if (equal > 0) this.cookies.set(pair.slice(0, equal), pair.slice(equal + 1));
    }
    if (!response.ok) {
      await response.body?.cancel();
      const status = response.status === 429 ? 429 : response.status === 414 ? 413 : 502;
      throw new ApiError(status, `上游返回 HTTP ${response.status}${response.status === 414 ? "，请缩短消息或历史记录" : ""}`, `upstream_http_${response.status}`);
    }
    if (stream) {
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        await response.body?.cancel();
        throw new ApiError(502, "上游未返回 SSE，会话可能失效", "upstream_protocol_error");
      }
      return response;
    }
    let result;
    try { result = await response.json(); } catch { throw new ApiError(502, "上游返回无效 JSON", "upstream_protocol_error"); }
    if (result.code !== 0) throw new ApiError(502, `上游拒绝请求：${String(result.msg || result.code).slice(0, 200)}`, "upstream_rejected");
    return result.data;
  }

  async ensureSession(signal) {
    if (!this.initializing) {
      this.initializing = this.initialize(signal).finally(() => { this.initializing = null; });
    }
    return this.initializing;
  }

  async initialize(signal) {
    if (this.token && this.expires > Date.now() + 60000) return;
    // An expired visitor token cannot reliably be refreshed. Re-enter the
    // public visitor flow before selecting any cached conversation IDs.
    if (this.token && this.expires <= Date.now()) this.resetSession();
    if (this.token) {
      try {
        const refreshed = await this.request("/api/chat/v2/refreshToken", { method: "POST", signed: false, signal });
        if (!refreshed?.token) throw new ApiError(502, "上游会话续期响应缺少令牌", "upstream_protocol_error");
        const expires = this.tokenExpiry(refreshed.token);
        if (expires <= Date.now() + 60000) throw new ApiError(502, "上游续期令牌有效期不足", "upstream_protocol_error");
        this.token = refreshed.token;
        this.expires = expires;
        return;
      } catch (error) {
        // Only an explicit authentication expiry is recoverable here.
        // Permission denials, throttling and network errors must surface.
        if (error.code !== "upstream_http_401") throw error;
        this.resetSession();
      }
    }
    try { await this.establishSession(signal); }
    catch (error) { this.resetSession(); throw error; }
  }

  resetSession() {
    this.token = "";
    this.expires = 0;
    this.user = undefined;
    this.checkCode = undefined;
    this.cookies.clear();
  }

  async establishSession(signal) {
    const params = { visitorAgentModel: 1, visitorAgentId: this.agentId };
    const initial = await this.request("/api/chat/v2/chat/getChatInitSetting", { params, signal });
    if (!initial?.sessionNonce) throw new ApiError(502, "上游没有提供访客会话，可能已要求登录", "visitor_unavailable");
    const session = await this.request("/api/chat/v2/chat/establishChatSession", { method: "POST", params: { ...params, sessionNonce: initial.sessionNonce }, signal });
    if (!session?.userInfo?.token) throw new ApiError(502, "未能建立访客会话", "visitor_unavailable");
    this.token = session.userInfo.token;
    this.expires = this.tokenExpiry();
    const setting = await this.request("/api/chat/v2/chat/getChatInitSetting", { params, signal });
    if (!setting?.checkCode || !setting.userInfo?.id || !setting.userInfo?.code) throw new ApiError(502, "上游会话配置不完整", "upstream_protocol_error");
    this.user = setting.userInfo;
    this.checkCode = setting.checkCode;
    this.generation++;
  }

  tokenExpiry(token = this.token) {
    try {
      const seconds = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp;
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) throw new Error("Invalid expiry");
      return seconds * 1000;
    }
    catch { throw new ApiError(502, "上游访客令牌格式异常", "upstream_protocol_error"); }
  }

  messagePath(text, chatId = 0) {
    const data = { msg: { msgId: Date.now() * 1000 + randomInt(1000), msg: text, msgType: "text", files: [], img: [], agentForm: [], input_type: 0, select_llm: 0, search_knowledge: 1 }, chatId, chatType: "agent", agentId: this.agentId, difyAgentInputsVal: [], dataSetId: 0 };
    return `/api/chat/v3/chat/msg/${signMessage(data, this.user, this.checkCode)}`;
  }

  validatePrompt(text, { chatId = 0 } = {}) {
    const path = this.messagePath(text, chatId);
    const bytes = Buffer.byteLength(this.origin + path);
    if (bytes > this.maxUrlBytes) throw new ApiError(413, `消息需要 ${bytes} 字节的 GET 地址，超过本地上限 ${this.maxUrlBytes}。该上游消息入口不支持 POST。请缩短系统提示词/历史，或选择会舍弃旧上下文的 latest-user 模式；完整 WorkBuddy Agent 需要其他上游。`, "context_too_long");
    return path;
  }

  async *chat(text, { chatId = 0, signal } = {}) {
    await this.ensureSession(signal);
    const path = this.validatePrompt(text, { chatId });
    const response = await this.request(path, { stream: true, signal });
    let content = "", reasoning = "", completed = false;
    const errors = new Set(["noAuth", "dataNoAuth", "noAuthGuard", "chatNoAuth", "paramError", "busy", "interrupted", "error"]);
    for await (const frame of parseSSE(response.body)) {
      let message;
      try { message = JSON.parse(frame.data); } catch { throw new ApiError(502, "上游 SSE 数据格式异常", "upstream_protocol_error"); }
      const { event, data: value } = message;
      if (errors.has(event)) throw new ApiError(event === "busy" ? 429 : 502, `上游事件 ${event}：${typeof value === "string" ? value.slice(0, 200) : "请求未完成"}`, `upstream_${event}`);
      if (event === "newChatId" && value?.id) yield { chatId: value.id };
      if (event === "streamMsg" || event === "llmStream") {
        const part = value?.content || {};
        if (part.parent_id) continue; // Internal tool output is not assistant text.
        const delta = event === "streamMsg" ? part.text : part.stream;
        if (typeof delta === "string" && delta) { content += delta; yield { content: delta }; }
        if (typeof part.thinkProcess === "string" && part.thinkProcess) { reasoning += part.thinkProcess; yield { reasoning_content: part.thinkProcess }; }
      }
      if (["newMsg", "QA", "llmNotEnable"].includes(event)) {
        const finalText = typeof value?.content === "string" ? value.content : value?.content?.text || value?.content?.response;
        if (typeof finalText === "string" && finalText.startsWith(content) && finalText.length > content.length) {
          yield { content: finalText.slice(content.length) }; content = finalText;
        }
      }
      if (event === "completed") {
        if (["timeout", "failed", "cancelled", "stopped"].includes(value?.reason)) throw new ApiError(502, `上游生成未完成：${value.reason}`, "upstream_incomplete");
        completed = true;
        yield { done: true, contentFull: content, reasoningFull: reasoning };
        break;
      }
    }
    if (!completed) throw new ApiError(502, "上游连接提前断开，回答可能不完整", "upstream_incomplete");
  }
}
