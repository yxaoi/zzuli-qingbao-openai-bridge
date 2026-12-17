import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Upstream } from "../src/upstream.mjs";
import { createApp } from "../src/app.mjs";

const token = seconds => `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString("base64url")}.x`;
function fixture({ refreshStatus = 200, failSetting = false, closed = false } = {}) {
  const calls = [], chats = [];
  let sessions = 0;
  const client = new Upstream({ fetchImpl: async (url, options) => {
    calls.push({ path: url.pathname, headers: options.headers });
    if (url.pathname.endsWith("/refreshToken")) return Response.json({ code: 0, data: { token: token(3600) } }, { status: refreshStatus });
    if (url.pathname.endsWith("/getChatInitSetting")) {
      if (!options.headers.Authorization) {
        assert.equal(options.headers.Cookie, undefined, "old cookies must not survive session replacement");
        return Response.json({ code: 0, data: closed ? {} : { sessionNonce: "new-nonce" } }, { headers: { "Set-Cookie": "aias=new-cookie; HttpOnly" } });
      }
      if (failSetting) return Response.json({}, { status: 403 });
      return Response.json({ code: 0, data: { userInfo: { id: `visitor-${sessions}`, code: `code-${sessions}` }, checkCode: "Y2hlY2s=" } });
    }
    if (url.pathname.endsWith("/establishChatSession")) {
      sessions++;
      return Response.json({ code: 0, data: { userInfo: { token: token(3600) } } });
    }
    if (url.pathname.includes("/msg/")) {
      const jwt = url.pathname.split("/").at(-1);
      chats.push(JSON.parse(Buffer.from(jwt.split(".")[1], "base64url")).data);
      const events = [{ event: "newChatId", data: { id: `chat-${sessions}` } }, { event: "streamMsg", data: { content: { text: "回答" } } }, { event: "completed", data: { reason: "success" } }];
      return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
    }
    throw new Error(`Unexpected route: ${url.pathname}`);
  } });
  function stale(seconds) {
    client.token = token(seconds); client.expires = client.tokenExpiry();
    client.user = { id: "old", code: "old" }; client.checkCode = "b2xk"; client.cookies.set("aias", "old-cookie"); client.generation = 4;
  }
  return { client, calls, chats, stale };
}
test("expired visitor is replaced once for concurrent requests without attempting refresh", async () => {
  const { client, calls, stale } = fixture(); stale(-3600);
  await Promise.all([client.ensureSession(), client.ensureSession(), client.ensureSession()]);
  assert.equal(calls.length, 3); assert.ok(!calls.some(c => c.path.endsWith("/refreshToken")));
  assert.equal(client.generation, 5); assert.equal(client.user.id, "visitor-1"); assert.ok(client.expires > Date.now());
});
test("near-expiry refresh preserves identity and generation", async () => {
  const { client, calls, stale } = fixture(); stale(30);
  await client.ensureSession();
  assert.equal(calls.length, 1); assert.equal(client.generation, 4); assert.equal(client.user.id, "old");
  assert.ok(client.expires > Date.now() + 60000);
});
test("refresh 401 recovers with one fresh visitor flow", async () => {
  const { client, calls, stale } = fixture({ refreshStatus: 401 }); stale(30);
  await client.ensureSession();
  assert.equal(calls.length, 4); assert.equal(client.generation, 5);
});
test("permission denials and throttling do not trigger visitor recreation", async () => {
  for (const status of [403, 429, 500]) {
    const { client, calls, stale } = fixture({ refreshStatus: status }); stale(30);
    await assert.rejects(client.ensureSession(), e => e.code === `upstream_http_${status}`);
    assert.equal(calls.length, 1); assert.equal(client.generation, 4);
  }
});
test("failed replacement clears partial credentials and does not loop", async () => {
  const { client, calls, stale } = fixture({ failSetting: true }); stale(-100);
  await assert.rejects(client.ensureSession(), e => e.code === "upstream_http_403");
  assert.equal(calls.length, 3); assert.equal(client.token, ""); assert.equal(client.cookies.size, 0);
  assert.equal(client.user, undefined); assert.equal(client.checkCode, undefined); assert.equal(client.expires, 0);
});
test("closed visitor entry is surfaced without retry", async () => {
  const { client, calls, stale } = fixture({ closed: true }); stale(-100);
  await assert.rejects(client.ensureSession(), e => e.code === "visitor_unavailable");
  assert.equal(calls.length, 1); assert.equal(client.token, "");
});
test("replacement invalidates cached chat IDs and rebuilds the supplied history", async t => {
  const { client, chats } = fixture();
  const server = createApp({ upstream: client, apiKey: "test" });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const messages = [{ role: "user", content: "第一问" }];
  const post = () => fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: "POST", headers: { Authorization: "Bearer test", "Content-Type": "application/json" }, body: JSON.stringify({ model: "qingbao", messages }) });
  const first = await (await post()).json();
  messages.push(first.choices[0].message, { role: "user", content: "第二问" });
  client.expires = Date.now() - 1000;
  const second = await post(); assert.equal(second.status, 200);
  assert.equal(chats.length, 2); assert.equal(chats[1].chatId, 0);
  assert.match(chats[1].msg.msg, /第一问/); assert.match(chats[1].msg.msg, /第二问/);
  assert.notEqual(chats[0].askUserId, chats[1].askUserId);
});
