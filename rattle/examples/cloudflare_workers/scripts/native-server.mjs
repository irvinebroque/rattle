// Runs in the same network-isolated Linux container as the compiler.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const cases = JSON.parse(readFileSync("/out/cases.json"));
const emulator = "/project/.tools/qemu-x86_64";
const command = existsSync(emulator) ? [emulator, "/out/server.native"] : ["/out/server.native"];
for (const [request, expected] of cases) {
  const child = spawn(command[0], command.slice(1), { cwd: "/tmp", stdio: "inherit", timeout: 8000 });
  const exited = once(child, "exit");
  try {
    let peer;
    for (let n = 0; n < 100; n++) {
      peer = connect(7000, "127.0.0.1");
      try {
        await once(peer, "connect");
        break;
      } catch (err) {
        if (err.code !== "ECONNREFUSED" || child.exitCode !== null || n === 99) throw err;
        await sleep(20);
      }
    }
    peer.end(request);
    let reply = "";
    for await (const chunk of peer) reply += chunk;
    assert.equal(reply, expected);
    assert.deepEqual(await exited, [0, null]);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}
console.log("Native Linux passed " + cases.length + " TCP transcripts.");
