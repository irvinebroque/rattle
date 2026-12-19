import { DurableObject } from "cloudflare:workers";
import { handleAsNodeConnection } from "cloudflare:node";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { onVolume, type Volume } from "./mount";
import instantiate from "./build/server.mjs";
import program from "./build/server.wasm";

type Guest = {
  configure(volume: Volume, network: object): void;
  _rattle_main(): Promise<number>;
};

const port = 7000;
const active = new AsyncLocalStorage<EventEmitter>();
const listener = createServer({ allowHalfOpen: true, pauseOnConnect: true }, client => {
  const receiver = active.getStore();
  if (!receiver) return client.destroy();
  receiver.emit("connection", client);
});
listener.listen(port);

export class Room extends DurableObject {
  private sessions = 0;

  async connect(socket: Socket) {
    if (this.sessions >= 8) return socket.close();
    this.sessions++;
    try {
      await onVolume(this.ctx.storage, async volume => {
        const guest = await instantiate({
          instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
            const instance = new WebAssembly.Instance(program, imports);
            receive(instance, program);
            return instance.exports;
          },
        }) as Guest;
        let connection: Promise<void> | undefined;
        // workerd registers a port once per isolate. Dispatch that connection
        // to the SOCKFS listener for this invocation only.
        class Server extends EventEmitter {
          listen(address: { port: number }) {
            if (address.port !== port || connection) throw new Error("Unexpected listen address");
            connection = active.run(this, () => handleAsNodeConnection(socket));
            connection.catch(error => this.emit("error", error));
          }
          close() { this.removeAllListeners(); }
        }
        let writes = 0;
        guest.configure({
          ...volume,
          async sync() {
            await volume.sync();
            // Ready descriptors can run for a whole batch without waiting in epoll.
            if (++writes % 8 === 0) await scheduler.wait(0);
          },
        }, { Server });
        const status = await guest._rattle_main();
        if (status !== 0 || !connection) throw new Error("Rattle session failed, exit " + status);
        await connection;
      });
    } finally {
      this.sessions--;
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
