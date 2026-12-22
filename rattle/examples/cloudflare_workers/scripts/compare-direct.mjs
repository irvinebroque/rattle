import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

if (import.meta.main) {
  const module = new WebAssembly.Module(readFileSync("program.direct.wasm"));
  const { exports } = new WebAssembly.Instance(module);
  process.stdout.write(String(exports._start()));
}

export function compareDirect(cwd, native, files) {
  if (native.stdout.length || native.stderr.length || Object.keys(files).length) {
    return { result: "excluded", detail: "Direct backend has no host I/O" };
  }
  const options = { cwd, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" };
  const emit = spawnSync("/tmp/emit", ["direct"], options);
  if (emit.error) throw emit.error;
  if (emit.status !== 0) {
    const reason = emit.stderr.split("\n").find(line => line.includes("unsupported"));
    if (!reason) throw new Error(emit.stderr || `Direct emitter failed: ${emit.signal || emit.status}`);
    return { result: "emit", detail: reason.trim().slice(0, 120) };
  }
  const bytes = statSync(`${cwd}/program.direct.wasm`).size;
  const run = spawnSync(process.execPath, [import.meta.filename], options);
  if (run.status !== 0) return { bytes, result: "runtime", detail: run.error?.code || run.signal || run.stderr.slice(0, 240) };
  const result = run.stdout === String(native.status) ? "match" : "different";
  return { bytes, result, detail: `Linux ${native.status}, direct ${run.stdout}` };
}
