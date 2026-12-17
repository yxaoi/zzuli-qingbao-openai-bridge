import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { parseSSE } from "../src/sse.mjs";
process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
const base = `http://127.0.0.1:${process.env.PORT || 8787}`;
const initial = text => `<system-reminder data-role="user-context"><user_info>${"Synthetic environment. ".repeat(1200)}</user_info></system-reminder>\n<user_query>${text}</user_query>`;
const next = text => `<system-reminder data-role="additional-data"><current_time>${Date.now()}</current_time></system-reminder>\n<user_query>${text}</user_query>`;
const messages = [{ role: "system", content: "Synthetic client instructions. ".repeat(800) }, { role: "user", content: initial("给我写一个 Python for 循环，保持简短。") }];
async function post(stream) {
  const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${process.env.API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: process.env.MODEL_NAME || "qingbao", messages, stream, user: "workbuddy-history-smoke" }), signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(await response.text());
  return response;
}
const first = await post(false);
const reply = (await first.json()).choices[0].message;
assert.match(reply.content, /for/);
messages.push(reply, { role: "user", content: next("嵌套循环也写一个") });
const second = await post(true);
assert.equal(second.headers.get("x-bridge-context"), "native-history");
let answer = "", done = false;
for await (const frame of parseSSE(second.body)) {
  if (frame.data === "[DONE]") { done = true; break; }
  const value = JSON.parse(frame.data);
  if (value.error) throw new Error(value.error.message);
  answer += value.choices?.[0]?.delta?.content || "";
}
assert.ok(done); assert.ok((answer.match(/for\s+/g) || []).length >= 2);
console.log(JSON.stringify({ context: second.headers.get("x-bridge-context"), done, answer }));
