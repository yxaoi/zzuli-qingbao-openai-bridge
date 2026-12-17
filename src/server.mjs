import { existsSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.mjs";
import { Upstream } from "./upstream.mjs";

const envPath = fileURLToPath(new URL("../.env", import.meta.url));
if (!existsSync(envPath) && !process.env.API_KEY) {
  writeFileSync(envPath, `HOST=127.0.0.1\nPORT=8787\nAPI_KEY=sk-local-${randomBytes(24).toString("hex")}\nMODEL_NAME=qingbao\n`, { flag: "wx", mode: 0o600 });
  console.log("已生成本地访问密钥，保存在项目 .env 文件中。");
}
if (existsSync(envPath)) process.loadEnvFile(envPath);
const apiKey = process.env.API_KEY;
if (!apiKey || apiKey === "replace-with-your-own-key") throw new Error("请在 .env 中设置有效 API_KEY");
function integer(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return value;
}
const port = integer("PORT", 8787, 1, 65535);
const host = process.env.HOST || "127.0.0.1";
const model = process.env.MODEL_NAME || "qingbao";
const upstream = new Upstream({ origin: process.env.UPSTREAM_ORIGIN, agentId: process.env.AGENT_ID, maxUrlBytes: integer("MAX_UPSTREAM_URL_BYTES", 7500, 1000, 100000) });
const server = createApp({ upstream, apiKey, model, timeoutMs: integer("REQUEST_TIMEOUT_MS", 180000, 1000, 600000), maxConcurrent: integer("MAX_CONCURRENT", 1, 1, 4), corsOrigin: process.env.CORS_ORIGIN || "", contextOverflow: process.env.CONTEXT_OVERFLOW || "reject" });
server.on("error", error => { console.error(`启动失败：${error.code || error.message}`); process.exitCode = 1; });
server.listen(port, host, () => {
  console.log(`OpenAI Base URL: http://${host}:${port}/v1`);
  console.log(`Model: ${model} | API Key: 见 ${envPath}`);
});
function shutdown() { server.close(); server.closeAllConnections(); }
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
