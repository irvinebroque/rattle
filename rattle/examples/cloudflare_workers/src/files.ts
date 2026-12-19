import platform from "../build/platform.wasm";
import durable from "../build/durable.wasm";
import { bindPlatform } from "../build/platform.mjs";
import { bindStreams } from "./streams";

export { PlatformOutputLimit } from "../build/platform.mjs";

export const { copy, runFiles } = bindPlatform(platform);
export const stream = bindStreams(runFiles);

export function replace(out: Uint8Array, failSync = false) {
  return runFiles(durable, {
    files: { out },
    onSync() {
      if (failSync) throw Object.assign(new Error("Injected sync failure"), { code: "EIO" });
    },
  });
}
