import { readInput } from "./input";

// One browser action opens one TCP connection to this Worker's public
// entrypoint. The server parses the line and owns all file operations.
export async function tcpExchange(request: Request, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return new Response(null, { status: 403 });

  const line = await readInput(request, 1024);
  if (!line) return new Response("A command can be at most 1,024 bytes.", { status: 413 });
  if (!line.length || line.includes(10) || line.includes(13)) {
    return new Response("Send one line without a line break.", { status: 400 });
  }
  const session = ctx.exports.default.connect("rattle.internal:7000", { allowHalfOpen: true });
  const timeout = setTimeout(() => void session.close().catch(() => {}), 8000);
  try {
    const bytes = new Uint8Array(line.length + 1);
    bytes.set(line);
    bytes[line.length] = 10;
    const writer = session.writable.getWriter();
    await writer.write(bytes);
    await writer.close();
    const reply = new Uint8Array(await new Response(session.readable).arrayBuffer());
    if (reply.at(-1) !== 10) throw new Error("No complete reply");
    return new Response(reply, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      },
    });
  } catch {
    return new Response("The TCP server did not reply. Try again.", { status: 502 });
  } finally {
    clearTimeout(timeout);
    await session.close().catch(() => {});
  }
}
