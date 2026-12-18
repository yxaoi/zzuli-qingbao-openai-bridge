import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../src/app.mjs";
import { ApiError } from "../src/errors.mjs";
import { Upstream } from "../src/upstream.mjs";
import { extractWorkBuddyQuery } from "../src/workbuddy.mjs";

async function fixture(t, contextOverflow, maxChars = 100) {
  const upstream = { generation: 1, calls: [], async ensureSession() {},
    validatePrompt(text) { if (text.length > maxChars) throw new ApiError(413, "too long", "context_too_long"); },
    async *chat(text, options) { this.calls.push({ text, chatId: options.chatId }); yield { chatId: "test-chat" }; yield { content: "回答" }; yield { done: true }; } };
  const server = createApp({ upstream, apiKey: "test", contextOverflow });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { upstream, post: messages => fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: "POST", headers: { Authorization: "Bearer test", "Content-Type": "application/json" }, body: JSON.stringify({ model: "qingbao", messages }) }) };
}
const longHistory = [{ role: "system", content: "长提示词".repeat(100) }, { role: "user", content: "旧问题" }, { role: "assistant", content: "旧回答" }, { role: "user", content: "保留我的最后一问😀" }];
for (const policy of ["reject", "latest-user"]) {
  test(`${policy}: local length rejection preserves the native conversation for a shorter retry`, async t => {
    const { post, upstream } = await fixture(t, policy);
    const initial = [{ role: "user", content: "记住第一问" }];
    const first = await (await post(initial)).json();
    const prefix = [...initial, first.choices[0].message];
    const rejected = await post([...prefix, { role: "user", content: "超长".repeat(200) }]);
    assert.equal(rejected.status, 413);
    await rejected.json();
    assert.equal(upstream.calls.length, 1);
    const retryMessages = [...prefix, { role: "user", content: "缩短后重试" }];
    const retry = await post(retryMessages);
    assert.equal(retry.status, 200);
    assert.equal(retry.headers.get("x-bridge-context"), "native-history");
    await retry.json();
    assert.deepEqual(upstream.calls[1], { text: "缩短后重试", chatId: "test-chat" });
    // The successful retry still consumes the old prefix; a fork must replay.
    const fork = await post(retryMessages);
    assert.equal(fork.status, 200);
    await fork.json();
    assert.equal(upstream.calls[2].chatId, 0);
    assert.match(upstream.calls[2].text, /记住第一问/);
  });
}
test("a failed upstream continuation never restores potentially advanced conversation state", async t => {
  const { post, upstream } = await fixture(t, "reject");
  const initial = [{ role: "user", content: "第一问" }];
  const first = await (await post(initial)).json();
  const messages = [...initial, first.choices[0].message, { role: "user", content: "继续" }];
  const originalChat = upstream.chat;
  upstream.chat = async function* (text, options) {
    this.calls.push({ text, chatId: options.chatId });
    throw new ApiError(502, "connection lost", "upstream_incomplete");
  };
  const failed = await post(messages);
  assert.equal(failed.status, 502);
  await failed.json();
  assert.equal(upstream.calls[1].chatId, "test-chat");
  upstream.chat = originalChat;
  const retry = await post(messages);
  assert.equal(retry.status, 200);
  await retry.json();
  assert.equal(upstream.calls[2].chatId, 0);
});
test("native continuation exceeds the total replay URL limit while each new question fits", async t => {
  const { post, upstream } = await fixture(t, "reject");
  const encoder = new Upstream();
  encoder.user = { id: "test-user", code: "test-code" };
  encoder.checkCode = "Y2hlY2s=";
  upstream.validatePrompt = encoder.validatePrompt.bind(encoder);
  const messages = [];
  for (let round = 0; round < 8; round++) {
    const content = `第${round}轮：` + "合成测试资料。".repeat(60);
    messages.push({ role: "user", content });
    const response = await post(messages);
    assert.equal(response.status, 200);
    if (round) {
      assert.equal(response.headers.get("x-bridge-context"), "native-history");
      assert.deepEqual(upstream.calls[round], { text: content, chatId: "test-chat" });
    }
    messages.push((await response.json()).choices[0].message);
  }
  assert.ok(Buffer.byteLength(messages.map(m => m.content).join("")) > 7500);
  assert.throws(() => encoder.validatePrompt(messages.map(m => m.content).join("\n")), error => error.code === "context_too_long");
});
test("default rejects overflow without silently dropping context", async t => {
  const { post, upstream } = await fixture(t, "reject");
  const response = await post(longHistory); assert.equal(response.status, 413); assert.equal(upstream.calls.length, 0);
});
test("explicit latest-user mode preserves final question and never caches omitted context", async t => {
  const { post, upstream } = await fixture(t, "latest-user");
  const first = await post(longHistory);
  assert.equal(first.status, 200); assert.equal(first.headers.get("x-bridge-context"), "latest-user");
  assert.deepEqual(upstream.calls[0], { text: longHistory.at(-1).content, chatId: 0 });
  const result = await first.json();
  const second = await post([...longHistory, result.choices[0].message, { role: "user", content: "继续" }]);
  assert.equal(second.status, 200); assert.deepEqual(upstream.calls[1], { text: "继续", chatId: 0 });
});
test("latest-user mode still rejects a final message that itself is too long", async t => {
  const { post, upstream } = await fixture(t, "latest-user");
  const response = await post([{ role: "user", content: "很长".repeat(200) }]);
  assert.equal(response.status, 413); assert.equal((await response.json()).error.code, "last_message_too_long"); assert.equal(upstream.calls.length, 0);
});
test("short history is preserved even with latest-user mode enabled", async t => {
  const { post, upstream } = await fixture(t, "latest-user");
  const response = await post([{ role: "system", content: "简短" }, { role: "user", content: "你好" }]);
  assert.equal(response.status, 200); assert.equal(response.headers.get("x-bridge-context"), null); assert.match(upstream.calls[0].text, /简短/);
});
test("actual limit checks encoded UTF-8 URL bytes and returns a diagnostic size", () => {
  const client = new Upstream(); client.user = { id: "id", code: "code" }; client.checkCode = "Y2hlY2s=";
  assert.doesNotThrow(() => client.validatePrompt("你好"));
  assert.throws(() => client.validatePrompt("汉".repeat(4000)), error => error.status === 413 && /字节/.test(error.message));
});
const envelope = text => `<system-reminder data-role="user-context">\n<user_info>${"Workspace information. ".repeat(1200)}</user_info>\n</system-reminder>\n<system-reminder data-role="additional-data"><current_time>2026-12-16</current_time></system-reminder>\n<user_query>${text}</user_query>`;
test("WorkBuddy envelope preserves exact user input, Unicode and nested markup", () => {
  const text = "  你好😀\n请解释 <user_query>这个标签</user_query>，保留换行。  ";
  const result = extractWorkBuddyQuery(envelope(text));
  assert.equal(result.text, text); assert.equal(result.removedBlocks, 2); assert.ok(result.removedBytes > 20000);
});
test("unknown wrappers, quoted examples, unwrapped text and trailing data are never stripped", () => {
  for (const content of ["你好", "<user_query>你好</user_query>", "请解释以下示例：\n" + envelope("你好"), envelope("你好") + "还有重要要求", envelope("你好").replace('data-role="user-context"', 'data-role="unknown"'), envelope("   ")]) {
    assert.equal(extractWorkBuddyQuery(content), null);
  }
});
test("WorkBuddy extracts user query and enables normalized history caching", async t => {
  const { post, upstream } = await fixture(t, "latest-user");
  const content = envelope("你好");
  const response = await post([{ role: "user", content }]);
  assert.equal(response.status, 200); assert.equal(response.headers.get("x-bridge-input"), "workbuddy-user-query");
  assert.deepEqual(upstream.calls[0], { text: "你好", chatId: 0 });
});
const followupEnvelope = text => `<system-reminder data-role="additional-data"><current_time>changed every turn</current_time></system-reminder>\n<user_query>${text}</user_query>`;
test("WorkBuddy second turn reuses native conversation despite changing client metadata", async t => {
  const { post, upstream } = await fixture(t, "latest-user");
  const firstMessages = [{ role: "system", content: "client instructions".repeat(500) }, { role: "user", content: envelope("写 Python for 循环") }];
  const first = await (await post(firstMessages)).json();
  const secondMessages = [{ role: "system", content: "updated instructions".repeat(500) }, { role: "user", content: envelope("写 Python for 循环").replace("Workspace information.", "Workspace refreshed.") }, first.choices[0].message, { role: "user", content: followupEnvelope("嵌套循环也写一个") }];
  const response = await post(secondMessages);
  assert.equal(response.status, 200); assert.equal(response.headers.get("x-bridge-context"), "native-history");
  assert.deepEqual(upstream.calls[1], { text: "嵌套循环也写一个", chatId: "test-chat" });
  // A repeat/fork has consumed the native cache, but still replays actual history.
  const fork = await post(secondMessages);
  assert.equal(fork.status, 200); assert.equal(upstream.calls[2].chatId, 0);
  assert.match(upstream.calls[2].text, /Python/); assert.match(upstream.calls[2].text, /回答/);
  assert.doesNotMatch(upstream.calls[2].text, /system-reminder|Workspace/);
});
test("WorkBuddy cache miss retains recent question and answer while dropping older oversized turns", async t => {
  const { post, upstream } = await fixture(t, "latest-user", 200);
  const messages = [{ role: "user", content: envelope("旧问题".repeat(200)) }, { role: "assistant", content: "旧回答".repeat(200) }, { role: "user", content: followupEnvelope("Python循环") }, { role: "assistant", content: "for i in range(3): print(i)" }, { role: "user", content: followupEnvelope("再写嵌套") }];
  const response = await post(messages);
  assert.equal(response.status, 200); assert.equal(response.headers.get("x-bridge-context"), "recent-history");
  assert.match(upstream.calls[0].text, /Python/); assert.match(upstream.calls[0].text, /range/); assert.doesNotMatch(upstream.calls[0].text, /旧问题/);
  const answer = (await response.json()).choices[0].message;
  const next = await post([...messages, answer, { role: "user", content: followupEnvelope("解释一下") }]);
  assert.equal(next.headers.get("x-bridge-context"), "native-history"); assert.equal(upstream.calls[1].chatId, "test-chat");
});
test("WorkBuddy histories with different users or answers never share a cached conversation", async t => {
  const { post, upstream } = await fixture(t, "latest-user");
  const first = await (await post([{ role: "user", content: envelope("Python") }])).json();
  await post([{ role: "user", content: envelope("JavaScript") }, first.choices[0].message, { role: "user", content: followupEnvelope("继续") }]);
  assert.equal(upstream.calls[1].chatId, 0);
  await post([{ role: "user", content: envelope("Python") }, { role: "assistant", content: "edited answer" }, { role: "user", content: followupEnvelope("继续") }]);
  assert.equal(upstream.calls[2].chatId, 0);
});
test("reject policy never strips a WorkBuddy envelope", async t => {
  const { post, upstream } = await fixture(t, "reject");
  assert.equal((await post([{ role: "user", content: envelope("你好") }])).status, 413); assert.equal(upstream.calls.length, 0);
});
