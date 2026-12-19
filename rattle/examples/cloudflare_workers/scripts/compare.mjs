import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { run } from "../src/runtime.ts";
import { runFiles } from "./platform.mjs";

const payloads = [0, 1, 2, 63, 4095, 4096, 4097, 8192, 32767, 65535, 65536].map((length) =>
  Buffer.from(Array.from({ length }, (_, index) => (index * 161 + (index >> 7)) & 255)),
);
const streams = [0, 1, 9].flatMap((level) => payloads.map((body) => deflateSync(body, { level })));
const cases = {
  cat: payloads,
  head: [
    ...payloads,
    Buffer.from("\n"),
    Buffer.from("first\r\nsecond"),
    Buffer.from("x".repeat(8192) + "\nend"),
  ],
  adler32: [...payloads, Buffer.from("Wikipedia")],
  inflate: [...streams, Buffer.alloc(0), Buffer.from("invalid"), streams[3].subarray(0, -1)],
  scene: [Buffer.of(0), Buffer.of(64, 1), Buffer.of(128, 2), Buffer.of(255, 2)],
};
for (const [name, inputs] of Object.entries(cases)) {
  const module = new WebAssembly.Module(readFileSync(`/out/${name}.wasm`));
  for (const [index, input] of inputs.entries()) {
    const capacity = name === "scene" ? [48000, 192000, 3072000][input[1] ?? 0] : 65536;
    const native = spawnSync(`/out/${name}.native`, { input, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    if (native.error) throw native.error;
    const label = `${name} case ${index} (${input.length} bytes)`;
    assert.equal(
      native.status,
      name === "inflate" && index >= streams.length ? 2 : 0,
      `${label}: ${native.signal || native.stderr}`,
    );
    const wasm = run(module, input, capacity);
    assert.equal(wasm.status, native.status, label);
    assert.ok(native.stdout.equals(wasm.output), `${label}: native and Wasm stdout differ`);
    const platform = await runFiles(module, { stdin: input });
    assert.equal(platform.status, native.status, label);
    assert.ok(native.stdout.equals(platform.output), `${label}: native and Emscripten stdout differ`);
    assert.ok(native.stderr.equals(platform.stderr), `${label}: native and Emscripten stderr differ`);
    if (name === "inflate" && !native.status)
      assert.ok(native.stdout.equals(payloads[index % payloads.length]));
    if (name === "scene") assert.equal(native.stdout.length, capacity);
  }
  console.log(`${name}: ${inputs.length} native/Wasm comparisons passed`);
}
