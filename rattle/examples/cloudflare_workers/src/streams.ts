const jspi = WebAssembly as typeof WebAssembly & {
  Suspending: new (callback: (...args: bigint[]) => Promise<bigint>) => Function;
  promising(start: Function): () => Promise<number>;
};

export class StreamLimit extends Error {}
export class ProgramExit extends Error {
  status: number;
  constructor(status: number) {
    super(`Rattle exited with status ${status}.`);
    this.status = status;
  }
}

type Options = {
  limit: number;
  partialWrite?: number;
  interruptRead?: number;
  observe?: (name: string, requested: number, result: number) => void;
};

export function stream(module: WebAssembly.Module, body: ReadableStream<Uint8Array> | null, options: Options) {
  if (!jspi.Suspending || !jspi.promising) throw new Error("This runtime lacks WebAssembly JSPI.");
  const input = body?.getReader();
  const pipe = new TransformStream<Uint8Array, Uint8Array>();
  const output = pipe.writable.getWriter();
  const ready = Promise.withResolvers<void>();
  let memory: WebAssembly.Memory;
  let pending: Uint8Array = new Uint8Array();
  let read = 0;
  let written = 0;
  let reads = 0;
  let writes = 0;
  let canceled = false;

  async function cancel(reason?: unknown) {
    canceled = true;
    await input?.cancel(reason).catch(() => {});
  }
  void output.closed.catch(cancel);

  function transfer(name: string, size: bigint, count: number) {
    options.observe?.(name, Number(size), count);
    return BigInt(count);
  }
  const instance = new WebAssembly.Instance(module, {
    sys: {
      read: new jspi.Suspending(async (fd, pointer, size) => {
        if (fd !== 0n) return -9n;
        if (++reads === options.interruptRead) return transfer("read", size, -4);
        if (!size) return transfer("read", size, 0);
        while (!pending.length) {
          const next = await input?.read();
          if (canceled) throw new Error("Response canceled during read");
          if (!next || next.done) return transfer("read", size, 0);
          pending = next.value;
        }
        const count = Math.min(Number(size), pending.length, options.limit - read);
        if (!count) throw new StreamLimit(`Read limit: ${options.limit} bytes.`);
        new Uint8Array(memory.buffer, Number(pointer), count).set(pending.subarray(0, count));
        pending = pending.subarray(count);
        read += count;
        return transfer("read", size, count);
      }),
      write: new jspi.Suspending(async (fd, pointer, size) => {
        if (fd !== 1n) return -9n;
        const count = Math.min(Number(size), options.partialWrite ?? Number(size));
        if (written + count > options.limit) throw new StreamLimit(`Write limit: ${options.limit} bytes.`);
        const bytes = new Uint8Array(memory.buffer, Number(pointer), count).slice();
        ready.resolve();
        await output.write(bytes);
        written += count;
        writes++;
        return transfer("write", size, count);
      }),
      report: (_pointer: bigint, size: bigint) => size,
    },
    rattle: {
      abort(kind: number) {
        if (kind === 2) throw new StreamLimit("The Wasm heap reached its memory limit.");
        throw new Error(`Rattle aborted with code ${kind}.`);
      },
      trap() { throw new Error("Rattle reached an unsupported operation."); },
      remainder: (left: number, right: number) => left % right,
    },
  });
  memory = instance.exports.memory as WebAssembly.Memory;
  const done = (async () => {
    try {
      const status = await jspi.promising(instance.exports._start as Function)();
      if (status !== 0) throw new ProgramExit(status);
      ready.resolve();
      await output.close();
      return { read, written, reads, writes, memory: memory.buffer.byteLength };
    } catch (error) {
      ready.reject(error);
      await output.abort(error).catch(() => {});
      throw error;
    } finally {
      await cancel();
      input?.releaseLock();
      output.releaseLock();
    }
  })();
  void done.catch(() => {});
  return { readable: pipe.readable, ready: ready.promise, done };
}
