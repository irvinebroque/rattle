import { DurableObject } from "cloudflare:workers";
import cp from "../build/cp.wasm";
import { runFiles } from "./files";
import { onVolume } from "./mount";

async function packet(text: string) {
  const compressed = new Response(text).body!.pipeThrough(new CompressionStream("deflate"));
  const bytes = new Uint8Array(await new Response(compressed).arrayBuffer());
  return [Uint8Array.of(bytes.length >> 8, bytes.length & 255), bytes];
}

export class RattleVolume extends DurableObject {
  async fixture() {
    return this.ctx.blockConcurrencyWhile(() => onVolume(this.ctx.storage, async volume => {
      const { root, fs } = volume;
      if (!fs.existsSync(`${root}/out`)) {
        const first = await packet("This file passed through Rattle cp.\n");
        const second = await packet("Rattle checked both zlib frames.\n");
        const input = new Uint8Array(await new Blob([...first, ...second]).arrayBuffer());
        const result = await runFiles(cp, { mount: volume, files: { in: input } });
        if (result.status) {
          fs.rmSync(`${root}/out`, { force: true });
          throw new Error("Rattle could not copy the fixture to SQLite.");
        }
      }
      return new Uint8Array(fs.readFileSync(`${root}/out`) as Uint8Array);
    }));
  }
}
