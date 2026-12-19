import { createConnection } from "node:net";

export async function frameOrigin(origin: URL): Promise<ReadableStream<Uint8Array>> {
  if (origin.protocol === "tcp:" && origin.port) {
    const socket = createConnection({ host: origin.hostname, port: Number(origin.port) });
    socket.setTimeout(15000, () => socket.destroy(new Error("The frame origin timed out.")));
    const chunks = socket[Symbol.asyncIterator]();
    return new ReadableStream({
      async pull(controller) {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel() { socket.destroy(); },
    });
  }
  if (origin.protocol !== "https:") throw new Error("Set FRAME_ORIGIN to HTTPS or a TCP host and port.");
  const response = await fetch(origin, { redirect: "manual", signal: AbortSignal.timeout(15000) });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error(`The frame origin returned HTTP ${response.status}.`);
  }
  return response.body;
}
