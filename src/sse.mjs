// Incremental UTF-8 and SSE decoding, including CRLF split between chunks.
export async function* parseSSE(body) {
  const decoder = new TextDecoder();
  let buffer = "", data = [], event = "message";
  function line(value) {
    if (!value) {
      const frame = data.length ? { event, data: data.join("\n") } : null;
      data = []; event = "message";
      return frame;
    }
    if (value.startsWith(":")) return null;
    const colon = value.indexOf(":");
    const field = colon < 0 ? value : value.slice(0, colon);
    let content = colon < 0 ? "" : value.slice(colon + 1);
    if (content.startsWith(" ")) content = content.slice(1);
    if (field === "data") data.push(content);
    if (field === "event") event = content;
    return null;
  }
  function* drain(final = false) {
    while (true) {
      const match = /[\r\n]/.exec(buffer);
      if (!match) break;
      const index = match.index;
      if (!final && buffer[index] === "\r" && index === buffer.length - 1) break;
      const width = buffer.slice(index, index + 2) === "\r\n" ? 2 : 1;
      const frame = line(buffer.slice(0, index));
      buffer = buffer.slice(index + width);
      if (frame) yield frame;
    }
  }
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > 2 * 1024 * 1024) throw new Error("Upstream SSE frame is too large");
    yield* drain();
  }
  buffer += decoder.decode();
  yield* drain(true);
  // An unterminated event is deliberately discarded, as required by SSE.
}
