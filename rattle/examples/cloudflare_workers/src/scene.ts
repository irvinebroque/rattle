import { WorkerEntrypoint } from "cloudflare:workers";
import scene from "../build/scene.wasm";
import { runFiles } from "./files";
import { png } from "./png";

export class RayTracer extends WorkerEntrypoint {
  async render(light: number, quality: number) {
    const width = quality === 2 ? 1280 : 320;
    const height = width * 5 / 8;
    const result = await runFiles(scene, { stdin: Uint8Array.of(light, quality) });
    if (result.status !== 0 || result.output.length !== width * height * 3) {
      throw new Error(`Rattle exited ${result.status} with ${result.output.length} bytes for ${width} × ${height}.`);
    }
    return new Uint8Array(png(result.output, width, height));
  }
}

export function sceneSocket(request: Request, ctx: ExecutionContext) {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Open a WebSocket to stream frames.", { status: 426 });
  }
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    return new Response("Open the ray tracer from this site.", { status: 403 });
  }
  const { 0: client, 1: socket } = new WebSocketPair();
  const colo = request.cf?.colo ?? "Local";
  socket.binaryType = "arraybuffer";
  socket.accept();
  let busy = false;
  socket.addEventListener("message", async ({ data }) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (data === "ping") return socket.send("pong");
    if (busy) return socket.close(4008, "Wait for the current frame before requesting another.");
    if (typeof data === "string" || data.byteLength !== 2) {
      return socket.close(4002, "Send two bytes: light and quality.");
    }
    const [light, quality] = new Uint8Array(data);
    if (quality !== 1 && quality !== 2) return socket.close(4002, "Use quality 1 for preview or 2 for HD.");
    busy = true;
    try {
      const image = await ctx.exports.RayTracer.render(light, quality);
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ light, quality, colo }));
      socket.send(image);
    } catch (error) {
      console.error("Ray tracer failed", error);
      if (socket.readyState === WebSocket.OPEN) socket.close(4011, "The Worker could not render the frame. Retry.");
    } finally {
      busy = false;
    }
  });
  return new Response(null, { status: 101, webSocket: client });
}
