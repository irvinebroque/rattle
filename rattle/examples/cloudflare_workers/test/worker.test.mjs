import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { on, once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";
import { run } from "../src/runtime.ts";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

async function previewUrl() {
  const { preview } = await import("vite");
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  after(() => server.close());
  return server.resolvedUrls.local[0];
}

const url = process.env.RATTLE_WORKER_URL || (await previewUrl());

test("the TCP service echoes the guest greeting before we report delivery", async () => {
  assert.equal((await send({}, "/api/network")).status, 405);
  const response = await send({ method: "POST" }, "/api/network");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    received: "hello\n", stdout: "line\n", exit: 42,
    calls: ["read", "write", "socket", "connect", "sendto", "close", "nanosleep"],
  });
});

test("replay every emitted upstream program in Workers against Linux", async () => {
  const endpoint = "/api/compatibility/workers";
  assert.equal((await send({}, endpoint)).status, 405);
  assert.equal((await send({ method: "POST" }, `${endpoint}?start=-1`)).status, 400);
  const snapshot = JSON.parse(readFileSync("build/compatibility.json")).filter(row => row.bytes);
  const results = [];
  let start = 0;
  do {
    const response = await send({ method: "POST" }, `${endpoint}?start=${start}`);
    assert.equal(response.status, 200, `batch ${start}`);
    const { rows, total, next } = await response.json();
    assert.equal(total, snapshot.length);
    results.push(...rows);
    assert.ok(next === null || next === results.length && next > start);
    start = next;
  } while (start !== null);
  assert.deepEqual(results.map(row => row.program), snapshot.map(row => row.program));
  assert.deepEqual(results.filter((row, index) => row.result !== snapshot[index].result), []);
  const required = JSON.parse(readFileSync("scripts/required-matches.json", "utf8"));
  const matches = new Set(results.filter(row => row.result === "match").map(row => row.program));
  assert.deepEqual(required.filter(name => !matches.has(name)), [], "Required Linux matches missing from the Worker replay");
});

test("the dashboard covers every upstream entry point and serves the current snapshot", async () => {
  const rows = await (await send({}, "/api/compatibility")).json();
  const expected = ["first_programs", "programs"].flatMap((suite) =>
    readdirSync(`../../tests/${suite}`, { recursive: true })
      .filter((file) => /\/src\/main\.(rt|rs)$/.test(file))
      .map((file) => `${suite}/${file.split("/src/")[0]}`),
  );
  assert.deepEqual(rows.map((row) => row.program).sort(), expected.sort());
  assert.deepEqual(rows, JSON.parse(readFileSync("build/compatibility.json", "utf8")));
  for (const name of ["head", "cat", "cat/vectored", "cp", "inputs/echo", "inputs/variable", "cp/named", "allowing/library", "allowing/system", "replace", "replace/durable", "save"]) {
    assert.equal(rows.find((row) => row.program === `programs/${name}`).result, "match", name);
  }
});

test("the Worker satisfies the stream and filesystem contracts", async () => {
  const response = await send({ method: "POST" }, "/api/conformance");
  const report = await response.json();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(Object.keys(report.checks).length, 9);
  assert.equal(report.checks.syncBeforeRename, true);
  assert.equal(report.checks.failedSync, true);
});

test("head returns binary bytes on an open socket before EOF, and honors explicit EOF and limits", { timeout: 15000 }, async () => {
  async function line(chunks) {
    const endpoint = new URL("/api/stream/head", url);
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(endpoint);
    socket.binaryType = "arraybuffer";
    return new Promise((resolve, reject) => {
      const replies = [];
      socket.onopen = () => { for (const chunk of chunks) socket.send(chunk); };
      socket.onmessage = (event) => replies.push(Buffer.from(event.data));
      socket.onerror = () => reject(new Error("Could not open the head socket."));
      socket.onclose = (event) => resolve([event.code, ...replies]);
    });
  }
  assert.deepEqual(await line(["first", Buffer.from("\0\nsecond")]), [1000, Buffer.from("first\0\n")]);
  assert.deepEqual(await line(["no newline", ""]), [1000, Buffer.from("no newline")]);
  assert.deepEqual(await line([Buffer.alloc(65537)]), [4009]);
});

test("head replies over HTTP before the client finishes uploading", {
  skip: process.env.RATTLE_WORKER_URL && !process.env.RATTLE_REQUIRE_HTTP_DUPLEX
    ? "The public HTTP path buffered uploads. Set RATTLE_REQUIRE_HTTP_DUPLEX=1 to probe it; use WebSocket for duplex I/O." : false,
}, async () => {
  const endpoint = new URL("/api/stream/head", url);
  const request = endpoint.protocol === "https:" ? httpsRequest : httpRequest;
  const result = await new Promise((resolve, reject) => {
    const upload = request(endpoint, { method: "POST", signal: AbortSignal.timeout(5000) }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (part) => { text += part; });
      response.on("error", reject);
      response.on("end", () => {
        resolve([response.statusCode, text, upload.writableEnded]);
        upload.destroy();
      });
    });
    upload.on("error", reject);
    upload.write("before EOF\n");
  });
  assert.deepEqual(result, [200, "before EOF\n", false]);
});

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
  assert.deepEqual(Object.keys(programs), ["cat", "head", "adler32", "inflate", "scene", "cp", "frames", "durable"]);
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
    for (const engine of ["rattle", "rust", "js", "emscripten", "rattle-emscripten"]) {
      assert.equal((await call(`adler32/${engine}`, body)).toString("hex"), answer);
    }
  }
});

test("streaming cat and head handle payloads larger than the buffered API", async () => {
  const bytes = Buffer.alloc(256 * 1024, 97);
  bytes[2] = 10;
  assert.deepEqual(await call("stream/head", bytes), bytes.subarray(0, 3));
  assert.deepEqual(await call("stream/cat", bytes), bytes);
  assert.equal((await call("stream/cat", "")).length, 0);
  await call("stream/head", Buffer.alloc(65537), 413);
  assert.equal((await send({}, "/api/stream/cat")).status, 405);
});

test("the Worker isolates replacements and preserves out when fsync fails", async () => {
  await Promise.all([0, 1, 4096, 65536].flatMap((length) => [false, true].map(async (fault) => {
    const body = Buffer.alloc(length, 0xac);
    const response = await send({ method: "POST", body }, `/api/replace/durable${fault ? "?fault=sync" : ""}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Rattle-Exit"), fault ? "1" : "0");
    assert.equal(response.headers.get("X-Rattle-IO"), "Emscripten NODEFS");
    assert.equal(response.headers.get("X-Rattle-Calls"), `openat,clock_gettime,ftruncate,fsync,close${fault ? "" : ",renameat2"}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fault ? body : Buffer.alloc(4096));
  })));
  await call("replace/durable", Buffer.alloc(65537), 413);
});

test("cp isolates requests and copies across multiple file reads", async () => {
  await Promise.all([0, 1, 4096, 8193, 65536].map(async (size) => {
    const bytes = Buffer.alloc(size, size % 251);
    assert.deepEqual(await call("cp", bytes), bytes);
  }));
});

test("editions persists published revisions, isolates notebooks and never publishes an unsynced draft", async () => {
  const key = crypto.randomUUID();
  const headers = { "X-Notebook": key };
  const read = async (suffix = "", notebook = key) => (await send({ headers: { "X-Notebook": notebook } }, `/api/editions${suffix}`)).json();
  const publish = (version, body, suffix = "") => send({ method: "POST", headers: { ...headers, "If-Match": `"${version}"` }, body }, `/api/editions${suffix}`);
  assert.equal((await send({}, "/api/editions")).status, 400);
  assert.equal((await read()).latest, 0);
  const text = "first 🦀\n".repeat(900);
  const first = await publish(0, text);
  assert.equal(first.status, 201, await first.clone().text());
  const commit = await first.json();
  assert.deepEqual(commit.trace.map(entry => entry.program), ["save", "cp/named", "replace/durable"]);
  assert.equal(commit.trace.at(-1).calls.at(-1), "renameat2");
  assert.equal((await read()).text, text);
  assert.equal((await read("", crypto.randomUUID())).latest, 0);
  const failure = await publish(1, "discard this", "?fault=sync");
  assert.equal(failure.status, 422);
  assert.deepEqual((await failure.json()).trace.at(-1).calls, ["openat", "clock_gettime", "ftruncate", "fsync", "close"]);
  assert.equal((await read()).text, text);
  const race = await Promise.all([publish(1, "second"), publish(1, "other")]);
  assert.deepEqual(race.map(response => response.status).sort(), [201, 409]);
  assert.equal((await read()).text, race[0].status === 201 ? "second" : "other");
  assert.deepEqual((await read()).revisions, [2, 1]);
  assert.equal((await read("?revision=1")).text, text);
  assert.equal((await publish(2, Buffer.alloc(16385))).status, 413);
  assert.equal((await publish(2, Buffer.of(255))).status, 400);
  for (let version = 2; version < 13; version++) {
    assert.equal((await publish(version, `revision ${version + 1}`)).status, 201);
  }
  assert.deepEqual((await read()).revisions, Array.from({ length: 12 }, (_, index) => 13 - index));
  assert.equal((await send({ headers }, "/api/editions?revision=1")).status, 404);
  assert.equal((await publish(13, "")).status, 201);
  assert.equal((await read()).text, "");
});

test("the durable demo origin serves two Rattle frames without accepting a caller URL", async () => {
  for (const query of ["", "?url=https://example.invalid"]) {
    const response = await send({}, `/api/proxy${query}`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "This file passed through Rattle cp.\nRattle checked both zlib frames.\n");
  }
});

test("streaming inflate checks all members, limits and checksums", async () => {
  const packet = (bytes) => {
    const compressed = deflateSync(bytes);
    const header = Buffer.alloc(2);
    header.writeUInt16BE(compressed.length);
    return Buffer.concat([header, compressed]);
  };
  const blocks = [Buffer.alloc(65536, 65), Buffer.from("last")];
  const wire = Buffer.concat(blocks.map(packet));
  assert.deepEqual(await call("stream/inflate", wire), Buffer.concat(blocks));
  await call("stream/inflate", packet(Buffer.alloc(65537)), 422);
  await call("stream/inflate", packet(Buffer.alloc(3000000)), 413);
  await call("stream/inflate", Buffer.from([16, 1]), 413);
  await call("stream/inflate", wire.subarray(0, 3), 422);
  await call("stream/inflate", Buffer.alloc(0), 422);
  wire[5] ^= 1;
  await call("stream/inflate", wire, 422);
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

function assertFrame(png, light, quality) {
  const width = quality === 2 ? 1280 : 320;
  const height = width * 5 / 8;
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), width);
  assert.equal(png.readUInt32BE(20), height);
  const rows = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const stride = width * 3;
  const rgb = Buffer.alloc(height * stride);
  for (let row = 0; row < height; row++) {
    const start = row * (stride + 1);
    assert.equal(rows[start], 1);
    const line = rows.subarray(start + 1, start + stride + 1);
    for (let index = 3; index < stride; index++) line[index] += line[index - 3];
    line.copy(rgb, row * stride);
  }
  const expected = run(new WebAssembly.Module(readFileSync("build/scene.wasm")), Buffer.of(light, quality), rgb.length);
  assert.ok(rgb.equals(expected.output));
}

test("the browser receives the same Wasm and the Worker PNG preserves every rendered pixel", async () => {
  const module = await send({}, "/scene.wasm");
  assert.equal(module.headers.get("content-type"), "application/wasm");
  const bytes = Buffer.from(await module.arrayBuffer());
  assert.ok(bytes.equals(readFileSync("build/scene.wasm")));
  const response = await send({ method: "POST", body: Buffer.of(64) }, "/api/scene?format=png");
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("x-rattle-writes"), "800");
  assertFrame(Buffer.from(await response.arrayBuffer()), 64, 2);
  await call("scene?format=png", Buffer.alloc(2), 413);
});

test("one scene socket serves previews and HD, then rejects invalid quality", { timeout: 15000 }, async (context) => {
  const endpoint = new URL("/api/stream/scene", url);
  assert.equal((await send({}, endpoint)).status, 426);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(endpoint);
  socket.binaryType = "arraybuffer";
  const messages = on(socket, "message", { signal: context.signal });
  const read = async () => (await messages.next()).value[0].data;
  context.after(() => socket.close());
  await once(socket, "open");
  for (const [light, quality] of [[0, 1], [255, 1], [255, 2]]) {
    socket.send("ping");
    socket.send(Buffer.of(light, quality));
    assert.equal(await read(), "pong");
    const info = JSON.parse(await read());
    assert.equal(info.light, light);
    assert.equal(info.quality, quality);
    assert.match(info.colo, /\S/);
    assertFrame(Buffer.from(await read()), light, quality);
  }
  socket.send(Buffer.of(255, 3));
  const [closed] = await once(socket, "close");
  assert.equal(closed.code, 4002);
});

test("the demo sends a bounded line over TCP and opens a fresh connection to read it", async () => {
  const submit = body => send({ method: "POST", body }, "/api/tcp");
  assert.equal((await send({}, "/api/tcp")).status, 405);
  assert.equal((await submit("PING\nQUIT")).status, 400);
  assert.equal((await submit("a".repeat(1025))).status, 413);
  assert.equal((await send({ method: "POST", headers: { Origin: "https://other.invalid" }, body: "PUT blocked" }, "/api/tcp")).status, 403);
  assert.equal(await (await submit("PING")).text(), "PONG\n");
  if (!process.env.RATTLE_WORKER_URL) {
    const value = "a byte string • " + crypto.randomUUID();
    assert.equal(await (await submit("PUT " + value)).text(), "OK\n");
    assert.equal(await (await submit("GET")).text(), "VALUE " + value + "\n");
  }
});

test("a live room streams Rattle updates, commits and presence over separate sockets", { timeout: 20000 }, async context => {
  const endpoint = new URL("/api/live", url);
  assert.equal((await send({}, endpoint)).status, 426);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const room = crypto.randomUUID();
  async function connect(key = room) {
    const socket = new WebSocket(endpoint, ["rattle", "room." + key]);
    context.after(() => socket.close());
    const messages = on(socket, "message", { signal: context.signal });
    const events = [];
    async function read(type) {
      for (;;) {
        const frame = JSON.parse((await messages.next()).value[0].data);
        if (frame.type === "events") events.push(...frame.events);
        if (frame.type === type) return frame;
      }
    }
    const { id, page } = await read("ready");
    assert.equal(socket.protocol, "rattle");
    return { socket, id, page, read, events };
  }

  const a = await connect();
  assert.equal(a.page, null);
  assert.deepEqual((await a.read("presence")).clients, [a.id]);
  const b = await connect();
  assert.deepEqual((await a.read("presence")).clients, [a.id, b.id]);
  const text = "on the wire • " + crypto.randomUUID();
  b.socket.send(text);
  assert.deepEqual(await a.read("message"), { type: "message", via: "UPDATE", from: b.id, text });
  assert.deepEqual(await b.read("message"), { type: "message", via: "OK", from: b.id, text });
  const c = await connect();
  assert.equal(c.page, text);
  assert.deepEqual((await a.read("presence")).clients, [a.id, b.id, c.id]);
  assert.equal(a.events.filter(e => e.call === "wasm.start").length, 1);
  const committed = a.events.findIndex(e => e.call === "storage.sync" && e.session === b.id);
  assert.ok(committed >= 0);
  const pushed = a.events.findIndex((e, i) => i > committed && e.call === "send" && e.session === a.id);
  assert.ok(pushed > committed);
  assert.ok(!a.events.slice(committed, pushed).some(e => e.call === "read" && e.session === a.id));

  // Simultaneous writers must see the same total order as the third subscriber.
  a.socket.send("first contender");
  b.socket.send("second contender");
  const deliveries = await Promise.all([a, b, c].map(async peer => [await peer.read("message"), await peer.read("message")]));
  const order = deliveries[2].map(reply => reply.text);
  assert.deepEqual([...order].sort(), ["first contender", "second contender"]);
  for (const [i, peer] of [a, b, c].entries()) {
    assert.deepEqual(deliveries[i].map(reply => reply.text), order);
    for (const reply of deliveries[i]) {
      const from = reply.text === "first contender" ? a : b;
      assert.equal(reply.from, from.id);
      assert.equal(reply.via, from === peer ? "OK" : "UPDATE");
    }
  }
  const closed = once(c.socket, "close");
  c.socket.send("two\nlines");
  assert.equal((await closed)[0].code, 1008);
  assert.deepEqual((await a.read("presence")).clients, [a.id, b.id]);
  assert.equal((await connect()).page, order[1]);
  assert.equal((await connect(crypto.randomUUID())).page, null);
});

test("the POSIX demo traces real overlapping clients in isolated rooms", async () => {
  const endpoint = "/api/posix";
  const submit = body => send({ method: "POST", body }, endpoint);
  assert.equal((await send({}, endpoint)).status, 405);
  assert.equal((await send({ method: "POST", headers: { Origin: "https://other.invalid" }, body: "test" }, endpoint)).status, 403);
  for (const input of ["", "GET\nQUIT", "a\x00b", Uint8Array.of(0xff)]) {
    assert.equal((await submit(input)).status, 400);
  }
  assert.equal((await submit("x".repeat(641))).status, 413);
  const shared = async () => (await send({ method: "POST", body: "GET" }, "/api/tcp")).text();
  const before = process.env.RATTLE_WORKER_URL ? undefined : await shared();
  await Promise.all(["test 🦀", "🦀".repeat(160)].map(async value => {
    const response = await submit(value);
    assert.equal(response.status, 200);
    const { passed, checks, bytes, replies, events, milestones } = await response.json();
    assert.equal(passed, true, JSON.stringify(checks));
    assert.deepEqual(checks, { server: true, subscription: true, publish: true, push: true, persisted: true, replies: true });
    assert.equal(bytes, Buffer.byteLength(value));
    assert.deepEqual(replies, {
      watch: "WATCHING\n", publish: "OK\nBYE\n", update: "UPDATE " + value + "\n",
      quit: "BYE\n", reopen: "VALUE " + value + "\nBYE\n",
    });
    const { watch, commit, notify, idle, reopen } = milestones;
    assert.ok(watch < commit && commit < notify && notify < idle && idle < reopen);
    assert.equal(events.filter(e => e.call === "wasm.start").length, 1);
    assert.equal(events.filter(e => e.call === "wasm.exit").length, 0);
    const listeners = events.filter(e => e.call === "listen");
    assert.equal(listeners.length, 1);
    const accepted = events.filter(e => e.call === "accept");
    assert.deepEqual(accepted.map(e => e.session), [1, 2, 3]);
    assert.ok(accepted.every(e => e.fd === listeners[0].fd));
    assert.deepEqual([watch, commit, notify, idle, reopen].map(i => [events[i].session, events[i].call]), [
      [1, "send"], [2, "storage.sync"], [1, "send"], [0, "epoll_wait"], [3, "read"],
    ]);
    const alice = accepted[0].result;
    assert.equal(events[watch].fd, alice);
    assert.equal(events[notify].fd, alice);
    // A complete WATCH is the only input from Alice until her notification.
    assert.equal(events.slice(0, notify).filter(e => e.call === "read" && e.fd === alice)
      .reduce((sum, e) => sum + e.result, 0), Buffer.byteLength("WATCH\n"));
    assert.equal(events.slice(commit, notify + 1).filter(e => e.call === "send" && e.fd === alice)
      .reduce((sum, e) => sum + e.result, 0), Buffer.byteLength("UPDATE ") + bytes);
    for (const { session, result } of accepted.slice(0, 2)) {
      assert.ok(events.slice(notify + 1, idle).some(e => e.session === session && e.fd === result && e.call === "close"));
    }
    assert.ok(idle < events.indexOf(accepted[2]));
    assert.equal(events.filter(e => e.call === "open" && e.path === "page").length, 1);
    const open = events.find(e => e.session === 3 && e.call === "open" && e.path === "page");
    assert.equal(events[reopen].fd, open.result);
    assert.ok(events[reopen].result > 0);
    const sequence = events.filter(e => e.session === 2 && ["open", "write", "fsync", "rename", "storage.sync"].includes(e.call));
    assert.deepEqual(sequence.map(e => e.call), ["open", "write", "fsync", "rename", "storage.sync"]);
    assert.equal(sequence[1].result, bytes);
    assert.equal(sequence[3].path, "next");
    assert.equal(sequence[3].to, "page");
  }));
  if (before !== undefined) assert.equal(await shared(), before);
});

test("the homepage replays the same TCP transcripts as native Linux", async () => {
  const url = "/api/posix/linux";
  assert.equal((await send({}, url)).status, 405);
  const response = await send({ method: "POST" }, url);
  assert.equal(response.status, 200);
  const cases = JSON.parse(readFileSync("server/cases.json"));
  assert.deepEqual(await response.json(), cases.map(([request, expected]) => ({
    request, expected, actual: expected, passed: true,
  })));
});
