import { DurableObject } from "cloudflare:workers";
import cp from "../build/cp.wasm";
import { copy } from "./files";

async function packet(text: string) {
  const compressed = new Response(text).body!.pipeThrough(new CompressionStream("deflate"));
  const bytes = new Uint8Array(await new Response(compressed).arrayBuffer());
  return [Uint8Array.of(bytes.length >> 8, bytes.length & 255), bytes];
}

export class RattleVolume extends DurableObject {
  private async store(input: Uint8Array) {
    if (input.length > 65536) throw new Error("The fixture exceeds the 64 KiB volume limit.");
    const files = this.ctx.storage.kv;
    const result = await copy(cp, input, { existing: files.get<Uint8Array>("out") });
    if (result.status || !result.output) throw new Error("cp failed. Keeping the previous file.");
    this.ctx.storage.transactionSync(() => {
      files.put("in", input);
      files.put("out", result.output);
    });
    return result.output;
  }

  async fixture() {
    const saved = this.ctx.storage.kv.get<Uint8Array>("out");
    if (saved) return saved;
    const first = await packet("This file passed through Rattle cp.\n");
    const second = await packet("Rattle checked both zlib frames.\n");
    return this.store(new Uint8Array(await new Blob([...first, ...second]).arrayBuffer()));
  }
}
