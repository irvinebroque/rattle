// Client-side helpers for the demo and loopback tests. A reply can span
// reads (even within a UTF-8 character) or share a read with the next line.
const encoder = new TextEncoder();

export function lineClient(socket: Socket) {
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function line() {
    while (!buffer.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Unexpected TCP EOF");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf("\n") + 1;
    const reply = buffer.slice(0, end);
    buffer = buffer.slice(end);
    return reply;
  }
  return {
    line,
    send: (text: string) => writer.write(encoder.encode(text)),
    async quit() {
      await writer.write(encoder.encode("QUIT\n"));
      await writer.close();
      const bye = await line();
      if (buffer || decoder.decode() || !(await reader.read()).done) throw new Error("Unexpected data after QUIT");
      return bye;
    },
  };
}

export async function exchange(socket: Socket, command: string | Uint8Array) {
  const writer = socket.writable.getWriter();
  await writer.write(typeof command === "string" ? encoder.encode(command) : command);
  await writer.close();
  return new Response(socket.readable).text();
}
