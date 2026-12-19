// Runs in the same network-isolated Linux container as the compiler.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const cases = JSON.parse(readFileSync("/out/cases.json"));
const emulator = "/project/.tools/qemu-x86_64";
const command = existsSync(emulator) ? [emulator, "/out/server.native"] : ["/out/server.native"];
const child = spawn(command[0], command.slice(1), { cwd: "/tmp", stdio: "inherit", timeout: 15000 });
const exited = once(child, "exit");

async function dial() {
  for (let n = 0; ; n++) {
    const peer = connect(7000, "127.0.0.1");
    try {
      await once(peer, "connect");
      return peer;
    } catch (err) {
      if (err.code !== "ECONNREFUSED" || child.exitCode !== null || n === 99) throw err;
      await sleep(20);
    }
  }
}

async function exchange(request) {
  const peer = await dial();
  peer.end(request);
  let reply = "";
  for await (const chunk of peer) reply += chunk;
  return reply;
}

async function watch() {
  const peer = await dial();
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
  const expect = async line => assert.equal((await lines.next()).value, line);
  peer.write("WATCH\n");
  await expect("WATCHING");
  return { peer, expect };
}

try {
  for (const [request, expected] of cases) assert.equal(await exchange(request), expected);
  const alice = await watch();
  const second = await watch();
  assert.equal(await exchange("PUT bad\x1bvalue\nPUT live\nQUIT\n"), "ERR text\nOK\nBYE\n");
  await alice.expect("UPDATE live");
  await second.expect("UPDATE live");
  second.peer.end("QUIT\n");
  await second.expect("BYE");
  assert.equal(await exchange("PUT later\n"), "OK\n");
  await alice.expect("UPDATE later");
  alice.peer.end("QUIT\n");
  await alice.expect("BYE");
  assert.equal(await exchange("GET\nQUIT\n"), "VALUE later\nBYE\n");
  assert.equal(child.exitCode, null);
  console.log("One native Linux server passed " + cases.length + " TCP transcripts and multi-client updates.");
} finally {
  child.kill();
  await exited;
}
