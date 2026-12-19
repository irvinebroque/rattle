// Only bundled by npm test. A service binding delivers a real Workers TCP
// connection to the same ingress function as Spectrum.
import ingress from "./worker";
export { Room } from "./worker";

function client(ctx: ExecutionContext, other = false): Socket {
  const target = other ? ctx.exports.Room.getByName("other") : ctx.exports.default;
  return target.connect("server.internal:7000", { allowHalfOpen: true });
}

async function overlap(ctx: ExecutionContext): Promise<Response> {
  const slow = client(ctx);
  const writer = slow.writable.getWriter();
  const reader = slow.readable.getReader();
  const text = new TextDecoder();
  const bytes = new TextEncoder();
  let buffer = "";
  async function line() {
    while (!buffer.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Unexpected EOF");
      buffer += text.decode(value);
    }
    const n = buffer.indexOf("\n") + 1;
    const result = buffer.slice(0, n);
    buffer = buffer.slice(n);
    return result;
  }
  try {
    await writer.write(bytes.encode("PING\nPU"));
    const first = await line();
    const second = await exchange(client(ctx), bytes.encode("PUT fast\nGET\nQUIT\n"));
    await writer.write(bytes.encode("T slow\nGET\nQUIT\n"));
    await writer.close();
    return new Response(first + second + await line() + await line() + await line());
  } finally {
    await slow.close().catch(() => {});
  }
}

async function exchange(socket: Socket, data: Uint8Array): Promise<string> {
  const writer = socket.writable.getWriter();
  await writer.write(data);
  await writer.close();
  return new Response(socket.readable).text();
}

export default {
  connect: ingress.connect,
  async fetch(request, _env, ctx): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/overlap") return overlap(ctx);
    if (path === "/quit") {
      const socket = client(ctx);
      const writer = socket.writable.getWriter();
      await writer.write(new TextEncoder().encode("QUIT\n"));
      return new Response(socket.readable);
    }
    const reply = await exchange(client(ctx, path === "/other"), new Uint8Array(await request.arrayBuffer()));
    return new Response(reply);
  },
} satisfies ExportedHandler;
