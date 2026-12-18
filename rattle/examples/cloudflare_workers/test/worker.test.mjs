import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

async function previewUrl() {
  const { preview } = await import("vite");
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  after(() => server.close());
  return server.resolvedUrls.local[0];
}

const url = process.env.RATTLE_WORKER_URL || (await previewUrl());

function send(options, path = "/") {
  return fetch(new URL(path, url), { ...options, redirect: "error", signal: AbortSignal.timeout(15000) });
}

async function checkEcho(input, body = input) {
  const response = await send({ method: "POST", body, duplex: "half" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "application/octet-stream");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("X-Rattle-Writes"), String(Math.ceil(input.length / 4096)));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), input);
}

test("returns the exact bytes across Rattle's 4 KiB I/O boundary", async () => {
  for (const length of [0, 1, 4095, 4096, 4097, 65536]) {
    await checkEcho(Uint8Array.from({ length }, (_, index) => index % 256));
  }
});

test("echoes a full 64 KiB stream across uneven chunk boundaries", async () => {
  const input = Uint8Array.from({ length: 65536 }, (_, index) => index % 251);
  async function* chunks() {
    yield input.subarray(0, 1);
    yield input.subarray(1, 4097);
    yield input.subarray(4097);
  }
  await checkEcho(input, chunks());
});

test("keeps concurrent requests separate", async () => {
  await Promise.all(
    Array.from({ length: 12 }, (_, index) => checkEcho(new Uint8Array(8192 + index).fill(index + 1))),
  );
});

test("rejects a known length one byte over the limit", async () => {
  const response = await send({ method: "POST", body: new Uint8Array(65537) });
  assert.equal(response.status, 413);
  assert.match(await response.text(), /65,536/);
});

test("rejects an oversized stream without Content-Length", async () => {
  async function* chunks() {
    yield new Uint8Array(65536);
    yield new Uint8Array(1);
  }
  const response = await send({ method: "POST", body: chunks(), duplex: "half" });
  assert.equal(response.status, 413);
  assert.match(await response.text(), /65,536/);
});

test("serves the lab, but requires POST for each program", async () => {
  const home = await send();
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Rattle on Workers/);
  const response = await send({}, "/api/cat");
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "POST");
  assert.match(await response.text(), /POST/);
});

test("reports the exact build artifacts and the failed obligation", async () => {
  const { programs, diagnostics } = await (await send({}, "/api/build")).json();
  assert.deepEqual(Object.keys(programs), ["cat", "head", "adler32", "inflate", "scene"]);
  for (const [name, entry] of Object.entries(programs)) {
    const bytes = readFileSync(`build/${name}.wasm`);
    assert.equal(bytes.length, entry.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256);
    assert.match(entry.mir, /^[0-9a-f]{64}$/);
  }
  assert.match(diagnostics[0], /Writes 0/);
  assert.match(diagnostics[1], /Writes 1/);
});

async function call(name, body, expected = 200) {
  const response = await send({ method: "POST", body }, `/api/${name}`);
  assert.equal(response.status, expected, name);
  return Buffer.from(await response.arrayBuffer());
}

test("head handles embedded NUL, CRLF and input beyond a full buffer", async () => {
  for (const input of ["", "no newline", "a\0b\r\nc", "\n", "é".repeat(9000) + "\nrest"]) {
    const end = input.indexOf("\n");
    assert.deepEqual(await call("head", input), Buffer.from(end < 0 ? input : input.slice(0, end + 1)));
  }
});

test("all checksum implementations return independent known answers", async () => {
  for (const [body, answer] of [
    ["", "00000001"],
    ["Wikipedia", "11e60398"],
    [Buffer.alloc(65536, 48), "168f02d1"],
  ]) {
    for (const engine of ["rattle", "rust", "js"]) {
      assert.equal((await call(`adler32/${engine}`, body)).toString("hex"), answer);
    }
  }
});

test("decodes zlib streams, rejects bad checksums and bounds expansion", async () => {
  for (const level of [0, 1, 9]) {
    const payload = Buffer.from("Rattle\0".repeat(20));
    const compressed = deflateSync(payload, { level });
    assert.deepEqual(await call("inflate", compressed), payload);
    compressed[compressed.length - 1] ^= 1;
    await call("inflate", compressed, 422);
  }
  await call("inflate", Buffer.alloc(257), 413);
  await call("inflate", deflateSync(Buffer.alloc(65537)), 413);
});

test("the ray tracer responds to light direction and resets between requests", async () => {
  const left = await call("scene", Buffer.of(0));
  assert.equal(left.length, 160 * 100 * 3);
  assert.ok(!left.equals(await call("scene", Buffer.of(255))));
  assert.ok(left.equals(await call("scene", Buffer.of(0))));
  await call("scene", Buffer.alloc(2), 413);
  await call("scene/js", "", 404);
});
