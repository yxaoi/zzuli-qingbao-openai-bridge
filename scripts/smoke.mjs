import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { parseSSE } from "../src/sse.mjs";
process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
const base = `http://127.0.0.1:${process.env.PORT || 8787}`;
const model = process.env.MODEL_NAME || "qingbao";
const headers = { Authorization: `Bearer ${process.env.API_KEY}`, "Content-Type": "application/json" };
const models = await (await fetch(`${base}/v1/models`, { headers })).json();
assert.ok(models.data.some(m => m.id === model));
const messages = [{ role: "user", content: "请用一句话介绍郑州轻工业大学。" }];
async function post(stream) {
  const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify({ model, messages, stream, user: "local-smoke" }), signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return response;
}
const first = await (await post(false)).json();
assert.ok(first.choices[0].message.content);
console.log("Non-stream OK:", first.choices[0].message.content);
messages.push(first.choices[0].message, { role: "user", content: "刚才说的是哪所学校？只回复学校全名。" });
let text = "", count = 0, finished = false;
for await (const frame of parseSSE((await post(true)).body)) {
  if (frame.data === "[DONE]") { finished = true; break; }
  const value = JSON.parse(frame.data);
  if (value.error) throw new Error(value.error.message);
  text += value.choices?.[0]?.delta?.content || ""; count++;
}
assert.ok(finished); assert.ok(text.includes("郑州轻工业大学"));
console.log("Streaming follow-up OK:", JSON.stringify({ chunks: count, text }));
