import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHmac } from "node:crypto";
import { createApp, normalizeRequest, transcript } from "../src/app.mjs";
import { Upstream, signParams, signMessage } from "../src/upstream.mjs";
import { parseSSE } from "../src/sse.mjs";
import { ApiError } from "../src/errors.mjs";

const model = "qingbao";
test("SSE preserves split UTF-8, CRLF, comments and multiline data", async () => {
  const encoded = Buffer.from(": ping\r\ndata: 第一行\r\ndata: 第二行\r\n\r\ndata: [DONE]\n\ndata: incomplete");
  async function* source() { for (const byte of encoded) yield Uint8Array.of(byte); }
  const result = []; for await (const frame of parseSSE(source())) result.push(frame.data);
  assert.deepEqual(result, ["第一行\n第二行", "[DONE]"]);
});
test("parameter signature canonicalizes values exactly like the browser", () => {
  const params = { z: "", b: [1, false, null, { x: 1 }], a: true, t: 123, empty: {}, s: "old" };
  const expected = createHmac("sha256", "token").update(
    'GET\napi/chat/test\na=true&b=["1","false","","{\\"x\\":1}"]&t=123'
  ).digest("hex");
  assert.equal(signParams(params, "get", "/api/chat/test/", "token"), expected);
});
test("message JWT uses only the current visitor signing material and short expiry", () => {
  const token = signMessage({ chatId: 0 }, { id: "visitor", code: "code" }, Buffer.from("check").toString("base64"), 1700000000000);
  const [header, payload, signature] = token.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "HS256", typ: "JWT" });
  const value = JSON.parse(Buffer.from(payload, "base64url"));
  assert.equal(value.data.askUserId, "visitor"); assert.equal(value.exp - value.iat, 240);
  assert.equal(signature, createHmac("sha256", "visitor_check_code").update(`${header}.${payload}`).digest("base64url"));
});
test("reject unsupported capabilities and preserve supplied history", () => {
  assert.throws(() => normalizeRequest({ model, messages: [{ role: "user", content: [{ type: "image_url" }] }] }, model), /图片/);
  assert.doesNotThrow(() => normalizeRequest({ model, messages: [{ role: "user", content: "hi" }], tools: [], tool_choice: "auto" }, model));
  assert.throws(() => normalizeRequest({ model: "other", messages: [] }, model), /qingbao/);
  const history = normalizeRequest({ model, messages: [{ role: "system", content: "简短" }, { role: "user", content: [{ type: "text", text: "你好" }] }] }, model);
  assert.match(transcript(history), /\[system\]\n简短/);
  assert.match(transcript(history), /\[user\]\n你好/);
});

async function app(t, upstream, options = {}) {
  const server = createApp({ upstream, apiKey: "test-key", ...options });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, post: body => fetch(`${url}/v1/chat/completions`, { method: "POST", headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" }, body: JSON.stringify(body) }) };
}
function fake() {
  return { generation: 1, calls: [], async ensureSession() {}, async *chat(text, options) {
    this.calls.push({ text, chatId: options.chatId });
    yield { chatId: "chat-1" }; yield { content: "你" }; yield { content: "好" }; yield { done: true };
  } };
}
test("optional WorkBuddy tools allow text answers without pretending to execute tools", async t => {
  const upstream = fake(), { post } = await app(t, upstream);
  const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
  const messages = [{ role: "user", content: "你好" }];
  const response = await post({ model, messages, tools, tool_choice: "auto" });
  assert.equal(response.status, 200); assert.equal(response.headers.get("x-bridge-tools"), "text-only");
  const result = await response.json();
  assert.equal(result.choices[0].message.content, "你好"); assert.equal(result.choices[0].finish_reason, "stop");
  assert.equal(result.choices[0].message.tool_calls, undefined);
  assert.match(upstream.calls[0].text, /不能读取或修改用户本地文件/);
  const empty = await post({ model, messages, tools: [], stream: true });
  assert.equal(empty.status, 200); assert.match(await empty.text(), /\[DONE\]/);
  const disabled = await post({ model, messages, tools, tool_choice: "none" });
  assert.equal(disabled.status, 200); assert.equal(disabled.headers.get("x-bridge-tools"), null);
  for (const choice of ["required", { type: "function", function: { name: "read_file" } }]) {
    const failed = await post({ model, messages, tools, tool_choice: choice });
    assert.equal(failed.status, 400); assert.equal((await failed.json()).error.code, "tool_calling_not_supported");
  }
  const history = await post({ model, messages: [{ role: "tool", content: "result", tool_call_id: "call-1" }, ...messages] });
  assert.equal(history.status, 400); assert.equal((await history.json()).error.code, "tool_calling_not_supported");
});
test("HTTP auth, models, nonstream result, and native multi-turn cache", async t => {
  const upstream = fake(), { url, post } = await app(t, upstream);
  assert.equal((await fetch(`${url}/v1/models`)).status, 401);
  assert.equal((await (await fetch(`${url}/v1/models`, { headers: { Authorization: "Bearer test-key" } })).json()).data[0].id, model);
  const messages = [{ role: "user", content: "第一问" }];
  const response = await post({ model, messages });
  const result = await response.json();
  assert.equal(response.status, 200); assert.equal(result.choices[0].message.content, "你好"); assert.equal(result.usage, null);
  messages.push(result.choices[0].message, { role: "user", content: "第二问" });
  assert.equal((await post({ model, messages })).status, 200);
  assert.deepEqual(upstream.calls[1], { text: "第二问", chatId: "chat-1" });
  // A retry/fork of the consumed history must get a fresh upstream conversation.
  await post({ model, messages });
  assert.equal(upstream.calls[2].chatId, 0); assert.match(upstream.calls[2].text, /第一问/);
});
test("streaming uses OpenAI chunks and a final DONE marker", async t => {
  const { post } = await app(t, fake());
  const response = await post({ model, messages: [{ role: "user", content: "hi" }], stream: true });
  const frames = []; for await (const frame of parseSSE(response.body)) frames.push(frame.data);
  assert.equal(frames.pop(), "[DONE]");
  const chunks = frames.map(JSON.parse);
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  assert.equal(chunks.map(c => c.choices[0].delta.content || "").join(""), "你好");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
  assert.equal(new Set(chunks.map(c => c.id)).size, 1);
});
test("upstream failure midstream emits error without a success finish", async t => {
  const upstream = fake();
  upstream.chat = async function* () { yield { content: "部分" }; throw new ApiError(502, "断流", "upstream_incomplete"); };
  const { post } = await app(t, upstream);
  const text = await (await post({ model, messages: [{ role: "user", content: "hi" }], stream: true })).text();
  assert.match(text, /upstream_incomplete/); assert.doesNotMatch(text, /\[DONE\]/); assert.doesNotMatch(text, /"finish_reason":"stop"/);
});
test("client cancellation aborts the upstream request", async t => {
  let aborted; const observed = new Promise(resolve => { aborted = resolve; });
  const upstream = fake();
  upstream.chat = async function* (_, { signal }) {
    yield { content: "开始" };
    await new Promise(resolve => signal.addEventListener("abort", () => { aborted(); resolve(); }, { once: true }));
  };
  const { post } = await app(t, upstream);
  const response = await post({ model, messages: [{ role: "user", content: "hi" }], stream: true });
  const reader = response.body.getReader(); await reader.read(); await reader.cancel();
  await Promise.race([observed, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("upstream was not aborted")), 2000); timer.unref(); })]);
});
test("upstream adapter initializes cookies/session, parses deltas and detects truncation", async () => {
  const token = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now()/1000) + 3600 })).toString("base64url")}.x`;
  let calls = 0, incomplete = false;
  const client = new Upstream({ fetchImpl: async (url, options) => {
    calls++;
    if (calls === 1) return Response.json({ code: 0, data: { sessionNonce: "nonce" } }, { headers: { "Set-Cookie": "aias=cookie; Secure; HttpOnly" } });
    assert.equal(options.headers.Cookie, "aias=cookie");
    if (calls === 2) { assert.equal(url.searchParams.get("sessionNonce"), "nonce"); return Response.json({ code: 0, data: { userInfo: { token } } }); }
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    if (calls === 3) { assert.ok(url.searchParams.get("s")); return Response.json({ code: 0, data: { userInfo: { id: "id", code: "code" }, checkCode: "Y2hlY2s=" } }); }
    const events = [{ event: "newChatId", data: { id: "chat-1" } }, { event: "streamMsg", data: { content: { text: "内部工具输出", parent_id: "tool-1" } } }, { event: "streamMsg", data: { content: { text: "正文" } } }];
    if (!incomplete) events.push({ event: "completed", data: { reason: "success" } });
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
  } });
  const parts = []; for await (const part of client.chat("你好")) parts.push(part);
  assert.equal(parts.filter(p => p.content).map(p => p.content).join(""), "正文"); assert.equal(calls, 4);
  incomplete = true;
  await assert.rejects(async () => { for await (const part of client.chat("你好")) void part; }, /提前断开/);
});
