import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preview } from "vite";

const state = mkdtempSync(join(tmpdir(), "rattle-workerd-"));
process.env.RATTLE_TEST_STATE = state;
after(() => rmSync(state, { recursive: true, force: true }));

async function boot(run) {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  try {
    await run(async (body, path = "/") => {
      const response = await fetch(new URL(path, server.resolvedUrls.local[0]), {
        method: "POST", body, signal: AbortSignal.timeout(6000),
      });
      const result = await response.text();
      assert.equal(response.status, 200, result.slice(0, 512));
      return result;
    });
  } finally {
    await server.close();
  }
}

test("the Worker matches the native Linux transcripts", async () => {
  const cases = JSON.parse(readFileSync("cases.json"));
  await boot(async send => {
    for (const [request, reply] of cases) assert.equal(await send(request), reply);
    assert.equal(await send("", "/quit"), "BYE\n");
  });
});

test("one socket parks while a second socket writes in the same object", async () => {
  await boot(async send => {
    assert.equal(await send("", "/overlap"), "PONG\nOK\nVALUE fast\nBYE\nOK\nVALUE slow\nBYE\n");
    assert.equal(await send("GET\nQUIT\n"), "VALUE slow\nBYE\n");
  });
});

test("Rattle notifies both watchers, isolates rooms and drops a departing watcher", async () => {
  await boot(async send => {
    assert.equal(await send("", "/subscribers"),
      "WATCHING\nWATCHING\nOK\nERR text\nOK\nUPDATE one\nUPDATE one\nBYE\nOK\nUPDATE two\nBYE\nVALUE two\nVALUE private\n");
  });
});

test("SQLite files survive a workerd restart and stay scoped to the room", async () => {
  const value = crypto.randomUUID();
  await boot(async send => {
    assert.equal(await send("PUT " + value + "\nQUIT\n"), "OK\nBYE\n");
    assert.equal(await send("GET\nQUIT\n", "/other"), "EMPTY\nBYE\n");
  });
  await boot(async send => {
    assert.equal(await send("GET\nQUIT\n"), "VALUE " + value + "\nBYE\n");
    assert.equal(await send("PUT \nGET\nBAD\nQUIT\n"), "OK\nVALUE \nERR command\nBYE\n");
    const limit = "a".repeat(1020);
    assert.equal(await send("PUT " + limit + "\nGET\n"), "OK\nVALUE " + limit + "\n");
    assert.equal(await send("PUT " + "x".repeat(1021)), "ERR length\n");
    assert.equal(await send("GET\n"), "VALUE " + limit + "\n");
    assert.equal(await send("PING\n".repeat(65)), "PONG\n".repeat(64));
  });
});
