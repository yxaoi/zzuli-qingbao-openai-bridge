// Recognize the observed WorkBuddy envelope, not arbitrary XML in user text.
// Only used with the explicitly enabled latest-user overflow policy.
export function extractWorkBuddyQuery(content, { knownConversation = false } = {}) {
  let rest = content.trimStart();
  let hasUserContext = false, removedBlocks = 0;
  const reminder = /^<system-reminder\s+data-role=(["'])(user-context|additional-data)\1\s*>[\s\S]*?<\/system-reminder>\s*/;
  for (;;) {
    const match = reminder.exec(rest);
    if (!match) break;
    if (match[2] === "user-context") hasUserContext = true;
    removedBlocks++;
    rest = rest.slice(match[0].length);
  }
  if (!hasUserContext && !(knownConversation && removedBlocks > 0)) return null;
  const query = /^<user_query>([\s\S]*)<\/user_query>\s*$/.exec(rest);
  if (!query || !query[1].trim()) return null;
  return { text: query[1], removedBlocks, removedBytes: Buffer.byteLength(content) - Buffer.byteLength(query[1]) };
}

export function normalizeWorkBuddyHistory(messages) {
  // First prove this is the observed WorkBuddy envelope. Later turns only
  // carry additional-data, so they can be recognized within this conversation.
  if (!messages.some(m => m.role === "user" && extractWorkBuddyQuery(m.content))) return null;
  let removedBytes = 0;
  const history = [];
  for (const message of messages) {
    if (["system", "developer"].includes(message.role)) { removedBytes += Buffer.byteLength(message.content); continue; }
    const query = message.role === "user" ? extractWorkBuddyQuery(message.content, { knownConversation: true }) : null;
    if (query) removedBytes += query.removedBytes;
    history.push(query ? { role: "user", content: query.text } : message);
  }
  return { messages: history, removedBytes };
}
