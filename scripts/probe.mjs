import { Upstream } from "../src/upstream.mjs";
const client = new Upstream();
let chatId = 0, output = "";
for await (const part of client.chat("请用一句话介绍郑州轻工业大学。", { signal: AbortSignal.timeout(90000) })) {
  if (part.chatId) chatId = part.chatId;
  if (part.content) { output += part.content; process.stdout.write(part.content); }
}
console.log("\nProbe:", JSON.stringify({ success: !!output, hasChatId: !!chatId }));
if (!output || !chatId) process.exitCode = 1;
