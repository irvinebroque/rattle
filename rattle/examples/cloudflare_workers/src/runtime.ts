export class OutputLimit extends Error {}

export function run(module: WebAssembly.Module, input: Uint8Array, capacity: number) {
  const output = new Uint8Array(capacity);
  let read = 0;
  let written = 0;
  let writes = 0;
  let memory: WebAssembly.Memory;

  const instance = new WebAssembly.Instance(module, {
    sys: {
      read(fd: bigint, pointer: bigint, size: bigint) {
        if (fd !== 0n) return -9n;
        const chunk = input.subarray(read, read + Number(size));
        new Uint8Array(memory.buffer, Number(pointer), chunk.length).set(chunk);
        read += chunk.length;
        return BigInt(chunk.length);
      },
      write(fd: bigint, pointer: bigint, size: bigint) {
        if (fd !== 1n) return -9n;
        if (size > BigInt(capacity - written)) throw new OutputLimit(`Output exceeds ${capacity} bytes.`);
        const chunk = new Uint8Array(memory.buffer, Number(pointer), Number(size));
        output.set(chunk, written);
        written += chunk.length;
        writes++;
        return size;
      },
      report(_pointer: bigint, size: bigint) {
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
  return { status, output: output.subarray(0, written), read, writes, memory: memory.buffer.byteLength };
}
