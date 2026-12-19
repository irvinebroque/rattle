export class OutputLimit extends Error {}

export function run(
  module: WebAssembly.Module,
  input: Uint8Array,
  capacity: number,
  stdio?: WebAssembly.Module,
  stderr?: (bytes: Uint8Array) => void,
  initialize?: (exports: WebAssembly.Exports) => void,
) {
  const host = stdio ? libc(stdio, input, capacity) : undefined;
  const output = new Uint8Array(host ? 0 : capacity);
  let read = 0;
  let written = 0;
  let writes = 0;
  let memory: WebAssembly.Memory;

  function receive(fd: bigint, pointer: bigint, size: bigint) {
    if (fd !== 0n) return -9n;
    if (host) {
      const count = host.receive(Number(size));
      if (count < 0) return -5n;
      new Uint8Array(memory.buffer, Number(pointer), count).set(host.buffer.subarray(0, count));
      return BigInt(count);
    }
    const chunk = input.subarray(read, read + Number(size));
    new Uint8Array(memory.buffer, Number(pointer), chunk.length).set(chunk);
    read += chunk.length;
    return BigInt(chunk.length);
  }

  function send(fd: bigint, pointer: bigint, size: bigint) {
    if (fd === 2n && stderr) {
      stderr(new Uint8Array(memory.buffer, Number(pointer), Number(size)).slice());
      return size;
    }
    if (fd !== 1n) return -9n;
    if (host) {
      const count = Math.min(host.buffer.length, Number(size));
      host.buffer.set(new Uint8Array(memory.buffer, Number(pointer), count));
      return BigInt(host.send(count));
    }
    if (size > BigInt(capacity - written)) throw new OutputLimit(`Output exceeds ${capacity} bytes.`);
    const chunk = new Uint8Array(memory.buffer, Number(pointer), Number(size));
    output.set(chunk, written);
    written += chunk.length;
    writes++;
    return size;
  }

  function vectored(transfer: typeof receive) {
    return (fd: bigint, pointer: bigint, count: bigint) => {
      if (count < 0n || count > 1024n) return -22n;
      const list = new DataView(memory.buffer, Number(pointer), Number(count) * 16);
      let total = 0n;
      for (let offset = 0; offset < list.byteLength; offset += 16) {
        const size = list.getBigUint64(offset + 8, true);
        if (!size) continue;
        const moved = transfer(fd, list.getBigUint64(offset, true), size);
        if (moved < 0n) return total || moved;
        total += moved;
        if (moved < size) break;
      }
      return total;
    };
  }

  const instance = new WebAssembly.Instance(module, {
    sys: {
      read: receive,
      write: send,
      readv: vectored(receive),
      writev: vectored(send),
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
  initialize?.(instance.exports);
  const status = (instance.exports._start as () => number)();
  if (host) {
    const result = host.result(status);
    result.memory += memory.buffer.byteLength;
    return result;
  }
  return { status, output: output.subarray(0, written), read, writes, memory: memory.buffer.byteLength };
}

function libc(module: WebAssembly.Module, input: Uint8Array, capacity: number) {
  let read = 0;
  let written = 0;
  let writes = 0;
  const output = new Uint8Array(capacity);
  function transfer(receiving: boolean) {
    return (fd: number, vectors: number, count: number, result: number) => {
      if (fd !== (receiving ? 0 : 1)) return 8;
      const view = new DataView(memory.buffer);
      let total = 0;
      for (let index = 0; index < count; index++) {
        const pointer = view.getUint32(vectors + index * 8, true);
        const size = view.getUint32(vectors + index * 8 + 4, true);
        const bytes = new Uint8Array(memory.buffer, pointer, size);
        if (receiving) {
          const chunk = input.subarray(read, read + size);
          bytes.set(chunk);
          read += chunk.length;
          total += chunk.length;
          if (chunk.length < size) break;
        } else {
          if (written + size > capacity) throw new OutputLimit(`Output exceeds ${capacity} bytes.`);
          output.set(bytes, written);
          written += size;
          writes++;
          total += size;
        }
      }
      view.setUint32(result, total, true);
      return 0;
    };
  }
  const { exports } = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: { fd_read: transfer(true), fd_write: transfer(false) },
  });
  const memory = exports.memory as WebAssembly.Memory;
  (exports._initialize as () => void)();
  const offset = (exports.buffer as () => number)();
  return {
    buffer: new Uint8Array(memory.buffer, offset, 65536),
    receive: exports.receive as (size: number) => number,
    send: exports.send as (size: number) => number,
    adler: exports.adler as () => number,
    result: (status: number) => ({ status, output: output.subarray(0, written), read, writes, memory: memory.buffer.byteLength }),
  };
}

export function emscripten(module: WebAssembly.Module, input: Uint8Array) {
  const host = libc(module, input, 4);
  return host.result(host.adler());
}
