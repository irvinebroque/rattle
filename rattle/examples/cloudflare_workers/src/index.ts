import cat from "../build/cat.wasm";

const maxBytes = 64 * 1024;

function runCat(input: Uint8Array) {
  const output = new Uint8Array(input.length);
  let cursor = 0;
  let written = 0;
  let writes = 0;
  let memory: WebAssembly.Memory;

  const instance = new WebAssembly.Instance(cat, {
    sys: {
      read(fd: bigint, pointer: bigint, size: bigint) {
        if (fd !== 0n) return -9n;
        const chunk = input.subarray(cursor, cursor + Number(size));
        new Uint8Array(memory.buffer, Number(pointer), chunk.length).set(chunk);
        cursor += chunk.length;
        return BigInt(chunk.length);
      },
      write(fd: bigint, pointer: bigint, size: bigint) {
        if (fd !== 1n) return -9n;
        const chunk = new Uint8Array(memory.buffer, Number(pointer), Number(size));
        output.set(chunk, written);
        written += chunk.length;
        writes++;
        return size;
      },
    },
    rattle: {
      abort(kind: number) {
        throw new Error(`Rattle aborted with code ${kind}. Check the Wasm runtime limits.`);
      },
      trap() {
        throw new Error("Rattle reached an unsupported operation. Check the emitter report.");
      },
      remainder: (left: number, right: number) => left % right,
    },
  });

  memory = instance.exports.memory as WebAssembly.Memory;
  const status = (instance.exports._start as () => number)();
  if (status !== 0 || written !== input.length || cursor !== input.length) {
    throw new Error(`cat exited ${status} after reading ${cursor} and writing ${written} of ${input.length} bytes. Check the Wasm host.`);
  }
  return new Response(output, {
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "X-Rattle-Writes": String(writes),
    },
  });
}

export default {
  async fetch(request) {
    if (request.method !== "POST") {
      return new Response("Send a POST with up to 65,536 bytes to echo through Rattle.\n", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }
    const buffer = new Uint8Array(maxBytes);
    let length = 0;
    if (request.body) {
      for await (const chunk of request.body) {
        if (length + chunk.length > maxBytes) {
          return new Response("The request exceeds 65,536 bytes. Send a smaller body.\n", { status: 413 });
        }
        buffer.set(chunk, length);
        length += chunk.length;
      }
    }
    return runCat(buffer.subarray(0, length));
  },
} satisfies ExportedHandler;
