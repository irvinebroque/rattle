import { WorkerEntrypoint } from "cloudflare:workers";
import { handleAsNodeConnection } from "cloudflare:node";
import { Buffer } from "node:buffer";
import { createServer } from "node:net";
import { Writable } from "node:stream";
import system from "../build/suite/programs__allowing__system.wasm";
import { runFiles } from "./files";

const port = 7007;
const server = createServer(connection => {
  connection.on("error", () => connection.destroy());
  connection.pipe(connection);
});
server.listen(port);

export class Greeting extends WorkerEntrypoint {
  connect(socket: Socket) {
    return handleAsNodeConnection(socket, this.env, this.ctx);
  }
}

async function greet(ctx: ExecutionContext) {
  let reply: Promise<string> | undefined;
  class Outbound extends Writable {
    connecting = true;
    writer?: WritableStreamDefaultWriter<Uint8Array>;

    connect(destination: { host: string; port: number }) {
      if (destination.host !== "127.0.0.1" || destination.port !== port || reply) throw new Error("Unexpected guest destination.");
      const socket = ctx.exports.Greeting.connect(`greeting.internal:${port}`);
      this.writer = socket.writable.getWriter();
      const timeout = setTimeout(() => void socket.close().catch(() => {}), 5000);
      reply = new Response(socket.readable).text().catch(() => "").finally(() => clearTimeout(timeout));
      socket.opened.then(() => {
        this.connecting = false;
        this.emit("connect");
      }, error => this.destroy(error));
    }

    address() { return { address: "127.0.0.1" }; }
    resume() { return this; }

    _write(bytes: Buffer, encoding: BufferEncoding, done: (error?: Error | null) => void) {
      this.writer!.write(new Uint8Array(bytes)).then(() => done(), done);
    }

    _destroy(error: Error | null, done: (error: Error | null) => void) {
      if (!this.writer) return done(error);
      this.writer.close().then(() => done(error), done);
    }
  }
  const result = await runFiles(system, {
    args: ["greet"], variables: { ALLOWING: "1" }, stdin: Buffer.from("line\nignored\n"),
    loopbackPort: port, network: { Socket: Outbound },
  });
  const received = await reply;
  const stdout = Buffer.from(result.output).toString();
  if (received !== "hello\n" || stdout !== "line\n" || result.status !== 42 || !result.calls.includes("nanosleep")) {
    throw new Error(`Incomplete delivery after ${result.calls.join(", ")}`);
  }
  return { received, stdout, exit: result.status, calls: result.calls };
}

export async function network(request: Request, ctx: ExecutionContext) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  try {
    return Response.json(await greet(ctx));
  } catch (error) {
    console.error("Greeting failed", error);
    return Response.json({ error: "The TCP service did not confirm the greeting. Retry the socket check." }, { status: 502 });
  }
}
