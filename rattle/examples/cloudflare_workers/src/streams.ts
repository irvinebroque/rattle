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

type Runner = (module: WebAssembly.Module, options: { stream: object }) => Promise<{ status: number; memory: number }>;

export function bindStreams(runFiles: Runner) {
  return stream.bind(null, runFiles);
}

function stream(runFiles: Runner, module: WebAssembly.Module, body: ReadableStream<Uint8Array> | null, options: Options) {
  const input = body?.getReader();
  const pipe = new TransformStream<Uint8Array, Uint8Array>();
  const output = pipe.writable.getWriter();
  const ready = Promise.withResolvers<void>();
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

  const io = {
    observe: options.observe,
    partialWrite: options.partialWrite,
    async read(size: number) {
      if (++reads === options.interruptRead) return null;
      if (!size) return new Uint8Array();
      while (!pending.length) {
        const next = await input?.read();
        if (canceled) throw new Error("Response canceled during read");
        if (!next || next.done) return pending;
        pending = next.value;
      }
      const count = Math.min(size, 65536, pending.length, options.limit - read);
      if (!count) throw new StreamLimit(`Read limit: ${options.limit} bytes.`);
      const chunk = pending.subarray(0, count);
      pending = pending.subarray(count);
      read += count;
      return chunk;
    },
    async write(bytes: Uint8Array) {
      if (written + bytes.length > options.limit) throw new StreamLimit(`Write limit: ${options.limit} bytes.`);
      ready.resolve();
      await output.write(bytes);
      written += bytes.length;
      writes++;
    },
    heapLimit() { throw new StreamLimit("The Wasm heap reached its memory limit."); },
  };
  const done = (async () => {
    try {
      const { status, memory } = await runFiles(module, { stream: io });
      if (status !== 0) throw new ProgramExit(status);
      ready.resolve();
      await output.close();
      return { read, written, reads, writes, memory };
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
