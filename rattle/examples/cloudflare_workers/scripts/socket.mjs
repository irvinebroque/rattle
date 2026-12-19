import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { runFiles } from "./platform.mjs";

export async function checkSocket(program) {
  const greeting = [];
  const server = createServer((socket) => socket.on("data", (bytes) => greeting.push(bytes)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const result = await runFiles(program, {
      args: ["greet"], variables: { ALLOWING: "1" }, stdin: Buffer.from("line\nignored\n"),
      loopbackPort: server.address().port,
    });
    assert.equal(result.status, 42);
    assert.equal(Buffer.from(result.output).toString(), "line\n");
    assert.deepEqual(result.calls, ["read", "write", "socket", "connect", "sendto", "close", "nanosleep"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(Buffer.concat(greeting).toString(), "hello\n");
}
