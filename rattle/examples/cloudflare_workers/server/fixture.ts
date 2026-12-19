// Only bundled by npm test. A service binding delivers a real Workers TCP
// connection to the same ingress function as Spectrum.
import { exchange, lineClient } from "./client";
import ingress from "./worker";
export { Room } from "./worker";

function client(ctx: ExecutionContext, room?: string): Socket {
  const target = room ? ctx.exports.Room.getByName(room) : ctx.exports.default;
  return target.connect("server.internal:7000", { allowHalfOpen: true });
}

async function overlap(ctx: ExecutionContext): Promise<Response> {
  const slow = lineClient(client(ctx));
  await slow.send("PING\nPU");
  const first = await slow.line();
  const second = await exchange(client(ctx), "PUT fast\nGET\nQUIT\n");
  await slow.send("T slow\nGET\n");
  return new Response(first + second + await slow.line() + await slow.line() + await slow.quit());
}

async function subscribers(ctx: ExecutionContext) {
  const send = (text: string, room?: string) => exchange(client(ctx, room), text);
  async function subscribe() {
    const watcher = lineClient(client(ctx));
    await watcher.send("WATCH\r\n");
    return { ...watcher, ack: await watcher.line() };
  }
  // Concurrent cold connects must share one startup and one listener.
  const [a, b] = await Promise.all([subscribe(), subscribe()]);
  const replies = [
    a.ack, b.ack, await send("PUT private\n", "private"),
    await send("PUT bad\x1bvalue\nPUT one\n"),
    await a.line(), await b.line(), await b.quit(),
    await send("PUT two\n"), await a.line(), await a.quit(),
    await send("GET\n"), await send("GET\n", "private"),
  ];
  return new Response(replies.join(""));
}

export default {
  connect: ingress.connect,
  async fetch(request, _env, ctx): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/overlap") return overlap(ctx);
    if (path === "/subscribers") return subscribers(ctx);
    if (path === "/quit") {
      const socket = client(ctx);
      const writer = socket.writable.getWriter();
      await writer.write(new TextEncoder().encode("QUIT\n"));
      return new Response(socket.readable);
    }
    const reply = await exchange(client(ctx, path === "/other" ? "other" : undefined), new Uint8Array(await request.arrayBuffer()));
    return new Response(reply);
  },
} satisfies ExportedHandler;
