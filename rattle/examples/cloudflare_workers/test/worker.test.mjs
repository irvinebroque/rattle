import assert from "node:assert/strict";
import { after, test } from "node:test";

async function previewUrl() {
  const { preview } = await import("vite");
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  after(() => server.close());
  return server.resolvedUrls.local[0];
}

const url = process.env.RATTLE_WORKER_URL || await previewUrl();

function send(options) {
  return fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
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
  await Promise.all(Array.from({ length: 12 }, (_, index) =>
    checkEcho(new Uint8Array(8192 + index).fill(index + 1)),
  ));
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

test("rejects GET and advertises POST", async () => {
  const response = await send();
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "POST");
  assert.match(await response.text(), /POST/);
});
