import { stream } from "./files";
import { StreamLimit } from "./streams";

export function firstLine(module: WebAssembly.Module, ctx: ExecutionContext, limit: number) {
  const { 0: client, 1: socket } = new WebSocketPair();
  socket.binaryType = "arraybuffer";
  socket.accept();
  let finished = false;
  let received = 0;
  let messages = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      function stop(error?: Error) {
        if (finished) return;
        finished = true;
        if (error) controller.error(error);
        else controller.close();
      }
      socket.addEventListener("message", ({ data }) => {
        if (finished) return;
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
        if (!bytes.length) return stop();
        received += bytes.length;
        if (received > limit || ++messages > 128) return stop(new StreamLimit("Input exceeds the socket budget."));
        controller.enqueue(bytes);
      });
      socket.addEventListener("close", () => stop(new Error("Client disconnected.")));
      socket.addEventListener("error", () => stop(new Error("Socket failed.")));
      timer = setTimeout(() => {
        stop(new Error("Line timed out."));
        socket.close(4008, "Send a line within 10 seconds.");
      }, 10000);
    },
    cancel() { finished = true; },
  });
  const task = stream(module, input, { limit });
  ctx.waitUntil((async () => {
    try {
      await task.ready;
      const line = await new Response(task.readable).arrayBuffer();
      await task.done;
      socket.send(line);
      socket.close(1000);
    } catch (error) {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (error instanceof StreamLimit) socket.close(4009, "Send at most 64 KiB in 128 messages.");
      else socket.close(4011, "head failed. Retry with a shorter line.");
    } finally {
      clearTimeout(timer);
    }
  })());
  return new Response(null, { status: 101, webSocket: client });
}
