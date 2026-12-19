import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { emscripten, run } from "../src/runtime.ts";
import { checksum } from "../src/baseline.js";

const load = (name) => new WebAssembly.Module(readFileSync(`build/${name}.wasm`));
const bytes = (name) => statSync(`build/${name}.wasm`).size;
const stdio = load("stdio");
const rattle = load("adler32");
const input = Uint8Array.from({ length: 65536 }, (_, index) => index % 251);
const expected = checksum(input);
for (const [engine, size, execute] of [
  ["Rattle", bytes("adler32"), () => run(rattle, input, 4)],
  ["Rattle + libc", bytes("adler32") + bytes("stdio"), () => run(rattle, input, 4, stdio)],
  ["Rust Emscripten", bytes("stdio"), () => emscripten(stdio, input)],
]) {
  const check = () => {
    const result = execute();
    assert.equal(result.status, 0);
    assert.equal(result.read, input.length);
    assert.equal(Buffer.from(result.output).readUInt32BE(0), expected);
    return result.memory;
  };
  for (let index = 0; index < 15; index++) check();
  const start = process.cpuUsage();
  for (let index = 0; index < 200; index++) check();
  const cpu = process.cpuUsage(start);
  console.log({ engine, bytes: size, memory: check(), meanCpuMicros: (cpu.user + cpu.system) / 200 });
}
