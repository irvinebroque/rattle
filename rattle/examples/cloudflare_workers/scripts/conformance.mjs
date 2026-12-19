import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { linkSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { bindPlatform } from "/out/platform.mjs";
import { bindStreams } from "../src/streams.ts";
import { run } from "../src/runtime.ts";

const load = (name) => new WebAssembly.Module(readFileSync(`/out/${name}.wasm`));
const { copy, runFiles } = bindPlatform(load("platform"));
const threads = load("threads");
assert.equal((await runFiles(threads)).status, 0);
await assert.rejects(runFiles(threads, { stdin: Buffer.of(1) }), /All Rattle threads are blocked/);
const stream = bindStreams(runFiles);
const cp = load("cp");
const frames = load("frames");
for (const mode of ["create", "truncate", "alias", "missing"]) {
  const cwd = mkdtempSync("/tmp/cp-");
  const input = mode === "missing" ? null : Buffer.alloc(8193, 42);
  const existing = mode === "truncate" ? Buffer.alloc(10000, 1) : undefined;
  if (input) writeFileSync(`${cwd}/in`, input);
  if (existing) writeFileSync(`${cwd}/out`, existing);
  if (mode === "alias") linkSync(`${cwd}/in`, `${cwd}/out`);
  const native = spawnSync("/out/cp.native", [], { cwd, timeout: 5000 });
  const wasm = await copy(cp, input, { existing, alias: mode === "alias", chunk: 73 });
  assert.equal(native.status, Number(["alias", "missing"].includes(mode)), mode);
  assert.equal(wasm.status, native.status, mode);
  if (input) assert.ok(readFileSync(`${cwd}/out`).equals(wasm.output), mode);
  assert.equal(wasm.truncated, !native.status, mode);
}
console.log("cp: create, truncate, hard link and missing input agree with Linux");

const durable = load("durable");
for (const files of [{}, { out: Buffer.alloc(9001, 42) }, { new: Buffer.from("busy"), out: Buffer.from("old") }]) {
  const cwd = mkdtempSync("/tmp/durable-");
  for (const [name, bytes] of Object.entries(files)) writeFileSync(`${cwd}/${name}`, bytes);
  const native = spawnSync("/out/durable.native", [], { cwd, timeout: 5000 });
  const wasm = await runFiles(durable, { files });
  assert.equal(native.status, Number("new" in files));
  assert.equal(wasm.status, native.status);
  assert.deepEqual(Object.keys(wasm.files).sort(), readdirSync(cwd).sort());
  for (const [name, bytes] of Object.entries(wasm.files)) assert.ok(readFileSync(`${cwd}/${name}`).equals(bytes));
}
console.log("replace/durable: create, replace and exclusive-create failure agree with Linux");

const first = spawn("/out/head.native", [], { timeout: 5000 });
const exit = once(first, "exit");
const response = once(first.stdout, "data");
first.stdin.write("before EOF\n");
assert.equal(String((await response)[0]), "before EOF\n");
assert.equal((await exit)[0], 0);
console.log("head: Linux returned the first line without EOF");

function frame(bytes) {
  const compressed = deflateSync(bytes);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(compressed.length);
  return Buffer.concat([length, compressed]);
}
const valid = frame(Buffer.alloc(65536, 255));
const corrupt = Buffer.from(valid);
corrupt[corrupt.length - 1] ^= 1;
for (const [input, status] of [
  [Buffer.alloc(0), 2], [Buffer.from([1]), 2], [corrupt, 2], [frame(Buffer.alloc(65537)), 2],
  [Buffer.concat([valid, corrupt]), 2], [Buffer.from([16, 1]), 3],
  [Buffer.concat(Array(16).fill(valid)), 0], [Buffer.concat(Array(17).fill(valid)), 3],
]) {
  const native = spawnSync("/out/frames.native", { input, timeout: 15000, maxBuffer: 2 ** 21 });
  assert.equal(native.status, status);
  const wasm = run(frames, input, 2 ** 20);
  assert.equal(wasm.status, status);
  assert.ok(native.stdout.equals(wasm.output));
  if (!status) {
    const chunks = ReadableStream.from(Array.from(input, (byte) => Uint8Array.of(byte)));
    const task = stream(frames, chunks, { limit: 2 ** 20, partialWrite: 317 });
    await task.ready;
    const output = Buffer.from(await new Response(task.readable).arrayBuffer());
    assert.ok(native.stdout.equals(output));
    assert.equal((await task.done).written, 2 ** 20);
  }
}
console.log("frames: eight native comparisons, including 1 MiB with partial JSPI transfers");
