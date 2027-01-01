/** Split complete SSE data messages, keeping the partial tail for the next chunk.
 * Supports LF and CRLF; hold a trailing CR in case the LF is in the next chunk. */
export function splitSseData(buffer: string): { messages: string[]; rest: string } {
  const heldCr = buffer.endsWith("\r");
  const normalized = (heldCr ? buffer.slice(0, -1) : buffer).replace(/\r\n/g, "\n");
  const frames = normalized.split("\n\n");
  const rest = (frames.pop() ?? "") + (heldCr ? "\r" : "");
  const messages: string[] = [];
  for (const frame of frames) {
    const data = frame.split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart())
      .join("\n");
    if (data) messages.push(data);
  }
  return { messages, rest };
}
