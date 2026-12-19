import { DurableObject } from "cloudflare:workers";
import { onVolume, root } from "./mount";
import * as fs from "worker-fs-mount/fs-sync";
import { Buffer } from "node:buffer";
import save from "../build/suite/programs__save.wasm";
import named from "../build/suite/programs__cp__named.wasm";
import durable from "../build/durable.wasm";
import { runFiles } from "./files";
import { readInput } from "./input";

const lifetime = 7 * 24 * 60 * 60 * 1000;
const limit = 16384;
const historySize = 12;

function history() {
  return (fs.readdirSync(root) as string[]).filter(name => /^v[1-9]\d*$/.test(name) && fs.existsSync(`${root}/${name}/out`))
    .map(name => Number(name.slice(1))).sort((left, right) => right - left);
}

function page(version: number) {
  return `${root}/page-${version}`;
}

function discard(version: number) {
  fs.rmSync(`${root}/v${version}`, { recursive: true, force: true });
  fs.rmSync(page(version), { force: true });
}

function json(data: object, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Rattle-IO": "Emscripten NODEFS / SQLite" } });
}

export class Editions extends DurableObject {
  async fetch(request: Request) {
    const unopened = request.method === "GET" && await this.ctx.storage.getAlarm() === null;
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      if (this.ctx.getWebSockets().length >= 16) return new Response("Too many open tabs for this notebook.", { status: 429 });
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      server.send(unopened ? "0" : String(onVolume(this.ctx.storage, () => history()[0] ?? 0)));
      return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "editions" } });
    }
    const url = new URL(request.url);
    if (request.method === "GET") {
      const read = (revisions: number[]) => {
        const latest = revisions[0] ?? 0;
        const version = Number(url.searchParams.get("revision") ?? latest);
        if (version !== latest && !revisions.includes(version)) return json({ error: "Revision no longer available. Open the latest revision." }, 404);
        const text = version ? fs.readFileSync(page(version)).toString() : "";
        return json({ latest, version, revisions, text });
      };
      return unopened ? read([]) : onVolume(this.ctx.storage, () => read(history()));
    }
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    const input = await readInput(request, limit);
    if (!input) return json({ error: "Your text exceeds 16 KiB. Shorten it and publish again." }, 413);
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(input);
    } catch {
      return json({ error: "This notebook accepts UTF-8 text. Convert the file and retry." }, 400);
    }
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (request.headers.get("If-Match") !== '"0"' && await this.ctx.storage.getAlarm() === null) {
          return json({ latest: 0, error: "No published revision. Open the notebook before publishing." }, 409);
        }
        return await onVolume(this.ctx.storage, async volume => {
          const revisions = history();
          const latest = revisions[0] ?? 0;
          if (request.headers.get("If-Match") !== `"${latest}"`) {
            return json({ latest, error: "Another editor published first. Review the latest revision before publishing." }, 409);
          }
          const version = latest + 1;
          const marker = `${root}/v${version}`;
          const trace = [];
          await this.ctx.storage.setAlarm(Date.now() + lifetime);
          discard(version);
          fs.mkdirSync(marker);
          try {
            const staged = await runFiles(save, { stdin: input, mount: volume });
            trace.push({ program: "save", exit: staged.status, calls: staged.calls });
            if (staged.status) throw new Error("Staging failed");
            const archived = await runFiles(named, { args: ["out", `page-${version}`], mount: volume });
            trace.push({ program: "cp/named", exit: archived.status, calls: archived.calls });
            if (archived.status || !Buffer.from(input).equals(fs.readFileSync(page(version)) as Buffer)) {
              throw new Error("Archive did not match input");
            }
            fs.unlinkSync(`${root}/out`);
            const fault = url.searchParams.get("fault") === "sync";
            const seal = await runFiles(durable, {
              mount: { ...volume, root: marker },
              onSync() {
                if (fault) throw Object.assign(new Error("Injected sync failure"), { code: "EIO" });
              },
            });
            trace.push({ program: "replace/durable", exit: seal.status, calls: seal.calls });
            if (fault && seal.status === 1 && seal.calls.includes("fsync") && !seal.calls.includes("renameat2")) {
              return json({ latest, trace, error: "Sync failed. Rattle skipped the rename. Your draft is still here." }, 422);
            }
            if (seal.status || !fs.existsSync(`${marker}/out`)) throw new Error("No commit marker");
          } finally {
            if (!fs.existsSync(`${marker}/out`)) {
              discard(version);
              fs.rmSync(`${root}/out`, { force: true });
            }
          }
          for (const old of revisions.slice(historySize - 1)) discard(old);
          for (const socket of this.ctx.getWebSockets()) {
            if (socket.readyState === WebSocket.OPEN) socket.send(String(version));
          }
          return json({ latest: version, revisions: [version, ...revisions.slice(0, historySize - 1)], trace }, 201);
        });
      } catch (error) {
        console.error("Edition write failed", error);
        return json({ error: "The notebook could not confirm publication. Check the latest revision before retrying." }, 500);
      }
    });
  }

  webSocketMessage(socket: WebSocket) {
    socket.close(1008, "Use HTTP to publish a revision.");
  }

  async alarm() {
    for (const socket of this.ctx.getWebSockets()) socket.close(1000, "Notebook expired");
    await this.ctx.storage.deleteAll();
  }
}

export function editions(request: Request, ctx: ExecutionContext) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return new Response(null, { status: 403 });
  const protocol = request.headers.get("Sec-WebSocket-Protocol");
  const key = protocol ? protocol.match(/^editions,\s*room\.(.+)$/)?.[1] : request.headers.get("X-Notebook");
  if (!key || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key)) {
    return json({ error: "Missing notebook key. Open a notebook link or start a new one." }, 400);
  }
  return ctx.exports.Editions.getByName(key).fetch(request);
}
