// Small, bounded transport check using synthetic text; never reads user prompts.
import { Upstream, signMessage } from "../src/upstream.mjs";
import { parseSSE } from "../src/sse.mjs";
const client = new Upstream({ maxUrlBytes: 100000 });
const signal = AbortSignal.timeout(90000);
await client.ensureSession(signal);
const data = text => ({ msg: { msgId: Date.now() * 1000, msg: text, msgType: "text", files: [], img: [], agentForm: [], input_type: 0, select_llm: 0, search_knowledge: 1 }, chatId: 0, chatType: "agent", agentId: client.agentId, difyAgentInputsVal: [], dataSetId: 0 });
const headers = { Authorization: `Bearer ${client.token}`, Cookie: [...client.cookies].map(([k,v]) => `${k}=${v}`).join("; "), Origin: client.origin, Referer: `${client.origin}/agent/chat/${client.agentId}`, Accept: "text/event-stream" };
async function check(label, text, method = "GET", bodyMode = false) {
  const token = signMessage(data(text), client.user, client.checkCode);
  const url = `${client.origin}/api/chat/v3/chat/msg${bodyMode ? "" : "/" + token}`;
  const response = await fetch(url, { method, headers: { ...headers, ...(bodyMode ? { "Content-Type": "application/json" } : {}) }, body: bodyMode ? JSON.stringify({ token }) : undefined, signal, redirect: "error" });
  console.log(JSON.stringify({ label, urlBytes: Buffer.byteLength(url), status: response.status, type: response.headers.get("content-type"), allow: response.headers.get("allow") }));
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    for await (const frame of parseSSE(response.body)) {
      const event = JSON.parse(frame.data);
      if (["completed", "paramError", "noAuth", "busy"].includes(event.event)) { console.log(JSON.stringify({ label, event: event.event, reason: event.data?.reason })); break; }
    }
  } else await response.body?.cancel();
  return response.status;
}
const status = await check("long-get", "以下是传输长度测试的占位文本，无需分析：\n" + "sample ".repeat(1450) + "\n请只回复：收到。");
if (status === 414 || status === 400 || status === 431) {
  await check("post-current-route", "请只回复：收到。", "POST");
  await check("post-body-route", "请只回复：收到。", "POST", true);
}
