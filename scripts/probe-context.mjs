// Validate opt-in overflow behavior without changing the running server configuration.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../src/app.mjs";
import { Upstream } from "../src/upstream.mjs";
const server = createApp({ upstream: new Upstream(), apiKey: "local-probe", contextOverflow: "latest-user" });
server.listen(0, "127.0.0.1"); await once(server, "listening");
try {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: "POST", headers: { Authorization: "Bearer local-probe", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "qingbao", messages: [{ role: "system", content: "Synthetic context for transport validation. ".repeat(600) }, { role: "user", content: "请只回复你的名字。" }], tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }], tool_choice: "auto" }), signal: AbortSignal.timeout(90000)
  });
  const body = await response.json();
  console.log(JSON.stringify({ status: response.status, context: response.headers.get("x-bridge-context"), answer: body.choices?.[0]?.message?.content, error: body.error }));
  assert.equal(response.status, 200); assert.equal(response.headers.get("x-bridge-context"), "latest-user"); assert.ok(body.choices?.[0]?.message?.content);
} finally { server.closeAllConnections(); server.close(); }
