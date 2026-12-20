import { DurableObject } from "cloudflare:workers";
import { handleAsNodeConnection } from "cloudflare:node";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { onVolume, type Volume } from "./mount";
import { LiveRoom, livePrefix } from "./live";
import instantiate from "./build/server.mjs";
import program from "./build/server.wasm";

type Recorder = (call: string, fd: number, result: number, path?: string, to?: string) => void;
export type Observation = {
  session: number;
  call: string;
  fd: number;
  result: number;
  path?: string;
  to?: string;
};

type Guest = {
  configure(volume: Volume, network: object, record?: Recorder): void;
  _rattle_main(): Promise<number>;
};

const port = 7000;
const active = new AsyncLocalStorage<{ server: EventEmitter; live: boolean }>();
const listener = createServer({ allowHalfOpen: true, pauseOnConnect: true }, client => {
  const receiver = active.getStore();
  if (!receiver) return client.destroy();
  if (!receiver.live) client.setTimeout(60_000, () => client.destroy());
  receiver.server.emit("connection", client);
});
listener.listen(port);

// Session numbers follow accepted sockets, including when an fd is reused.
// A single Rattle turn starts at a socket read. File operations belong to
// that turn, but sends belong to the recipient, which can be a different peer.
function traceRoom(observe: (event: Observation) => void): Recorder {
  const sockets = new Map<number, number>();
  let next = 0;
  let turn = 0;
  return (call, fd, result, path, to) => {
    if (call === "accept" && result >= 0) sockets.set(result, ++next);
    if (call === "read" && sockets.has(fd)) turn = sockets.get(fd)!;
    if (call === "epoll_wait") turn = 0;
    const session = call === "accept" ? sockets.get(result) : sockets.get(fd) ?? turn;
    observe({ session: session ?? 0, call, fd, result, path: path || undefined, to: to || undefined });
    if (call === "close" && result === 0) sockets.delete(fd);
  };
}

export class Room extends DurableObject {
  private listening?: Promise<EventEmitter>;
  private readonly connections = new Set<Socket>();
  private readonly trace: Observation[] = [];
  private live?: LiveRoom;

  private expireLater() {
    return this.ctx.storage.setAlarm(Date.now() + 86_400_000);
  }

  async fetch(request: Request): Promise<Response> {
    const name = this.ctx.id.name;
    if (!name?.startsWith(livePrefix) || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 404 });
    }
    this.live ??= new LiveRoom(() => this.ctx.waitUntil(this.expireLater()));
    if (!this.live.size) await this.expireLater();
    const room = this.ctx.exports.Room.getByName(name);
    return this.live.upgrade(() => room.connect("room.internal:7000", { allowHalfOpen: true }));
  }

  async alarm() {
    if (!this.ctx.id.name?.startsWith(livePrefix)) return;
    if (this.live?.size) return this.expireLater();
    this.live = undefined;
    this.listening = undefined;
    await this.ctx.storage.deleteAll();
  }

  // Only the browser experiment creates these one-use, private rooms.
  private get experiment() {
    return this.ctx.id.name?.startsWith("posix-check/");
  }

  async finishExperiment() {
    if (!this.experiment) throw new Error("Not an experiment");
    this.listening = undefined;
    await this.ctx.storage.deleteAll();
    return this.trace;
  }

  // Resolve on listen, not when main returns. Every connect in this object
  // hands its socket to this same SOCKFS listener, even after a quiet period.
  private startServer() {
    const ready = Promise.withResolvers<EventEmitter>();
    const record = this.live || this.experiment ? traceRoom(event => {
      if (this.live) this.live.observe(event);
      else if (this.trace.length < 256) this.trace.push(event);
    }) : undefined;
    class Server extends EventEmitter {
      listen(address: { port: number }) {
        if (address.port !== port) throw new Error("Unexpected listen address");
        ready.resolve(this);
      }
      close() { this.removeAllListeners(); }
    }
    void onVolume(this.ctx.storage, async volume => {
      const guest = await instantiate({
        instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
          const instance = new WebAssembly.Instance(program, imports);
          record?.("wasm.start", -1, 0);
          receive(instance, program);
          return instance.exports;
        },
      }) as Guest;
      let sends = 0;
      let published = false;
      guest.configure({
        ...volume,
        async sync() {
          await volume.sync();
          if (published) {
            record?.("storage.sync", -1, 0);
            published = false;
          }
          // Yield even when a batch of descriptors stays ready.
          if (++sends % 8 === 0) await scheduler.wait(0);
        },
      }, { Server }, record && ((call, fd, result, path, to) => {
        if (call === "rename" && result === 0) published = true;
        record(call, fd, result, path, to);
      }));
      const status = await guest._rattle_main();
      record?.("wasm.exit", -1, status);
      throw new Error("Rattle server exited with status " + status);
    }).catch(error => {
      ready.reject(error);
      console.error("Rattle server stopped", error);
      this.listening = undefined;
      for (const socket of this.connections) void socket.close().catch(() => {});
    });
    return ready.promise;
  }

  async connect(socket: Socket) {
    if (this.connections.size >= 8) return socket.close();
    this.connections.add(socket);
    try {
      const server = await (this.listening ??= this.startServer());
      await active.run({ server, live: !!this.live }, () => handleAsNodeConnection(socket));
    } finally {
      this.connections.delete(socket);
      await socket.close().catch(() => {});
    }
  }
}

async function forward(socket: Socket, ctx: ExecutionContext) {
  const room = ctx.exports.Room.getByName("main");
  const session = room.connect("room.internal:7000", { allowHalfOpen: true });
  const input = new AbortController();
  try {
    const incoming = socket.readable.pipeTo(session.writable, { signal: input.signal });
    const outgoing = session.readable.pipeTo(socket.writable);
    // A peer can wait for our FIN after QUIT without sending its own.
    await Promise.all([
      incoming.catch(error => {
        if (!input.signal.aborted) throw error;
      }),
      outgoing.finally(() => input.abort()),
    ]);
  } finally {
    await session.close().catch(() => {});
  }
}

export default {
  connect(socket, _env, ctx) {
    return forward(socket, ctx);
  },
} satisfies ExportedHandler;
