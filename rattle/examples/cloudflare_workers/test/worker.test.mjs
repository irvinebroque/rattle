import assert from "node:assert/strict";
import { after, test } from "node:test";
import { preview } from "vite";

const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
after(() => server.close());
const url = server.resolvedUrls.local[0];

async function checkEcho(input) {
  const response = await fetch(url, { method: "POST", body: input });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Rattle-Writes"), String(Math.ceil(input.length / 4096)));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), input);
}

test("returns the exact bytes across Rattle's 4 KiB I/O boundary", async () => {
  for (const length of [0, 1, 4095, 4096, 4097, 65536]) {
    await checkEcho(Uint8Array.from({ length }, (_, index) => index % 256));
  }
});

test("keeps concurrent requests separate", async () => {
  await Promise.all(Array.from({ length: 12 }, (_, index) =>
    checkEcho(new Uint8Array(8192 + index).fill(index + 1)),
  ));
});

test("rejects an oversized stream without Content-Length", async () => {
  async function* chunks() {
    yield new Uint8Array(65536);
    yield new Uint8Array(1);
  }
  const response = await fetch(url, { method: "POST", body: chunks(), duplex: "half" });
  assert.equal(response.status, 413);
});

test("rejects GET and advertises POST", async () => {
  const response = await fetch(url);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "POST");
});
