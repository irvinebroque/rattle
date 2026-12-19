import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { deflateSync } from "node:zlib";
import { copy, missing, runFiles } from "../scripts/platform.mjs";
import { bindStreams, StreamLimit } from "../src/streams.ts";
import { run } from "../src/runtime.ts";
import { frameOrigin } from "../src/origin.ts";

const load = (name) => new WebAssembly.Module(readFileSync(`build/${name}.wasm`));
const cat = load("cat");
const stream = bindStreams(runFiles);
const head = load("head");
const cp = load("cp");
const durable = load("durable");
const frames = load("frames");
const source = (...chunks) => ReadableStream.from(chunks.map((chunk) => Buffer.from(chunk)));
const limit = 65536;

test("the Linux open fixture observes the file in its own mount and closes it", async () => {
  const program = load("suite/programs__linux__exists");
  const input = Buffer.from("data");
  const [present, absent] = await Promise.all([runFiles(program, { files: { in: input } }), runFiles(program)]);
  assert.equal(present.status, 0);
  assert.deepEqual(present.calls, ["openat", "close"]);
  assert.deepEqual(Buffer.from(present.files.in), input);
  assert.equal(absent.status, 1);
  assert.deepEqual(absent.calls, ["openat"]);
  assert.deepEqual(absent.files, {});
});

test("concurrent instances isolate thread-local state, jobs and suspended stacks", async () => {
  const fixtures = [
    ["destructors__initial", 0], ["counter", 200], ["forks", 3], ["keyed__oneshot", 8],
    ["queue__app", 15], ["migrating", 42], ["endless", 7],
  ];
  await Promise.all(fixtures.map(async ([name, status]) => {
    const program = load(`suite/programs__${name}`);
    const results = await Promise.all([runFiles(program), runFiles(program)]);
    assert.deepEqual(results.map(r => r.status), [status, status], name);
  }));
});

test("the two printers preserve each thread's write order", async () => {
  const result = await runFiles(load("suite/programs__printers"));
  assert.equal(result.status, 0);
  const text = Buffer.from(result.output).toString();
  assert.equal(text.replace(/[xy]/g, ""), "ab");
  assert.equal(text.replace(/[ab]/g, ""), "xy");
});

test("the published modules request only the host functions their contracts need", () => {
  for (const name of ["cat", "head", "cp", "adler32", "inflate", "frames", "scene", "durable"]) {
    const program = load(name);
    const expected = name === "durable"
      ? ["sys.openat", "sys.clock_gettime", "sys.ftruncate", "sys.fsync", "sys.close", "sys.renameat2"]
      : ["sys.read", "sys.write"];
    if (name !== "cat" && name !== "adler32") expected.push("rattle.abort");
    assert.deepEqual(missing(program), []);
    if (name === "cp") expected.push("sys.close", "sys.fstat", "sys.ftruncate", "sys.openat");
    if (name === "head" || name === "scene") expected.push("sys.report");
    const imports = WebAssembly.Module.imports(program);
    assert.ok(imports.every((entry) => entry.kind === "function"));
    assert.deepEqual(imports.map((entry) => `${entry.module}.${entry.name}`).sort(), expected.sort(), name);
  }
});
const collect = async (task) => {
  await task.ready;
  const output = Buffer.from(await new Response(task.readable).arrayBuffer());
  await task.done;
  return output;
};

test("a TCP origin feeds the same unmodified cat through Web Streams", async () => {
  const server = createServer((socket) => socket.end("tcp payload"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const input = await frameOrigin(new URL(`tcp://127.0.0.1:${server.address().port}`));
    assert.equal(String(await collect(stream(cat, input, { limit }))), "tcp payload");
  } finally {
    server.close();
  }
});

test("head emits the first line without EOF and releases the producer", { timeout: 2000 }, async () => {
  let canceled = false;
  const input = new ReadableStream({
    start(controller) {
      for (const part of ["", "first", "\r", "\nsecond"]) controller.enqueue(Buffer.from(part));
    },
    cancel() { canceled = true; },
  });
  assert.equal(String(await collect(stream(head, input, { limit }))), "first\r\n");
  assert.equal(canceled, true);
  await assert.rejects(stream(head, source("abcdef"), { limit: 5 }).ready, StreamLimit);
});

test("cat only acknowledges partial writes and sees EOF after the last byte", async () => {
  const trace = [];
  const task = stream(cat, source("ab", "", "cde"), {
    limit, partialWrite: 2, observe: (...args) => trace.push(args),
  });
  assert.equal(String(await collect(task)), "abcde");
  assert.deepEqual(trace, [
    ["read", 4096, 2], ["write", 2, 2], ["read", 4096, 3],
    ["write", 3, 2], ["write", 1, 1], ["read", 4096, 0],
  ]);
  const interrupted = stream(cat, source("a"), { limit, interruptRead: 1 });
  await assert.rejects(interrupted.ready, /status 1/);
  await assert.rejects(interrupted.done, /status 1/);
});

test("a slow reader stops upstream pulls and cancellation unblocks a pending read", { timeout: 3000 }, async () => {
  let pulls = 0;
  let canceled = false;
  const input = new ReadableStream({
    pull(controller) {
      if (++pulls === 1) controller.enqueue(Buffer.from("hello"));
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const task = stream(cat, input, { limit });
  await task.ready;
  await wait(20);
  assert.equal(pulls, 1);
  const reader = task.readable.getReader();
  assert.equal(String(Buffer.from((await reader.read()).value)), "hello");
  await wait(20);
  assert.equal(pulls, 2);
  await reader.cancel();
  await assert.rejects(task.done);
  assert.equal(canceled, true);
});

test("the same cat, head and checksum modules run through Emscripten libc", () => {
  const stdio = load("stdio");
  for (const program of [cat, head, load("adler32")]) {
    for (const input of [Buffer.alloc(0), Buffer.from("one\ntwo"), Buffer.alloc(limit, 42)]) {
      const direct = run(program, input, limit);
      const bridge = run(program, input, limit, stdio);
      assert.equal(bridge.status, 0);
      assert.equal(bridge.read, direct.read);
      assert.deepEqual(bridge.output, direct.output);
    }
  }
});

test("cp handles missing input, aliases, truncation and multiple transfers", async () => {
  const bytes = Buffer.alloc(8193, 42);
  const result = await copy(cp, bytes, { chunk: 61, existing: Buffer.alloc(9000) });
  assert.equal(result.status, 0);
  assert.equal(result.truncated, true);
  assert.ok(bytes.equals(result.output));
  const alias = await copy(cp, bytes, { alias: true });
  assert.equal(alias.status, 1);
  assert.equal(alias.truncated, false);
  assert.ok(bytes.equals(alias.output));
  assert.deepEqual(alias.calls, ["openat", "openat", "fstat", "fstat", "close", "close"]);
  assert.equal((await copy(cp, null)).status, 1);
});

test("durable syncs the resized draft before replacing out and preserves both names on failure", async () => {
  const out = Buffer.alloc(9001, 37);
  const draft = Buffer.from("busy");
  const zeros = Buffer.alloc(4096);
  const snapshots = [];
  const result = await runFiles(durable, { files: { out }, onSync: (data) => snapshots.push(data) });
  assert.deepEqual(snapshots, [zeros]);
  assert.deepEqual(result.calls, ["openat", "clock_gettime", "ftruncate", "fsync", "close", "renameat2"]);
  assert.equal(result.status, 0);
  assert.deepEqual(Object.keys(result.files), ["out"]);
  assert.ok(zeros.equals(result.files.out));
  const failed = await runFiles(durable, {
    files: { out }, onSync() { throw Object.assign(new Error("sync failure"), { code: "EIO" }); },
  });
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.calls, result.calls.slice(0, -1));
  assert.ok(out.equals(failed.files.out));
  assert.ok(zeros.equals(failed.files.new));
  const collision = await runFiles(durable, { files: { out, new: draft } });
  assert.equal(collision.status, 1);
  assert.deepEqual(collision.calls, ["openat"]);
  assert.ok(out.equals(collision.files.out));
  assert.ok(draft.equals(collision.files.new));
  for (const name of ["/tmp/out", "../out", "..", "dir/file", "a\0b"]) {
    await assert.rejects(runFiles(durable, { files: { [name]: out } }), /single filename/);
  }
});

test("frames validate before each release and fail the body after a late error", { timeout: 3000 }, async () => {
  const encoded = deflateSync("first");
  const packet = Buffer.concat([Buffer.from([0, encoded.length]), encoded]);
  const bad = Buffer.from(packet);
  bad[bad.length - 1] ^= 1;
  let producer;
  const input = new ReadableStream({
    start(controller) {
      producer = controller;
      producer.enqueue(packet.subarray(0, 1));
      producer.enqueue(packet.subarray(1));
    },
  });
  const task = stream(frames, input, { limit });
  await task.ready;
  const reader = task.readable.getReader();
  assert.equal(String(Buffer.from((await reader.read()).value)), "first");
  producer.enqueue(bad);
  producer.close();
  await assert.rejects(reader.read());
  await assert.rejects(task.done, /status 2/);
  assert.throws(() => new WebAssembly.Instance(frames, {
    sys: { read: () => 0n, write: () => 0n },
    rattle: { abort() {}, trap() {}, remainder: () => 0 },
  }).exports.memory.grow(256), RangeError);
});

test("cat streams 1 GiB with constant linear memory", { skip: !process.env.RATTLE_GIB }, async () => {
  const size = 1024 ** 3;
  let sent = 0;
  const input = new ReadableStream({
    pull(controller) {
      if (sent === size) return controller.close();
      controller.enqueue(new Uint8Array(65536).fill((sent / 65536) % 251));
      sent += 65536;
    },
  });
  const task = stream(cat, input, { limit: size });
  await task.ready;
  let received = 0;
  const expected = Buffer.alloc(4096);
  for await (const chunk of task.readable) {
    if (!(received % 65536)) expected.fill((received / 65536) % 251);
    assert.ok(expected.equals(chunk));
    received += chunk.length;
    assert.ok(sent - received < 2 * 65536);
  }
  assert.equal(received, size);
  const stats = await task.done;
  assert.equal(stats.memory, run(cat, new Uint8Array(), 0).memory);
  console.log(stats);
});
