import * as nodeFS from "node:fs";
import { Buffer } from "node:buffer";

export class PlatformOutputLimit extends Error {}

function connectStreams(host, io) {
  const input = host.FS.getStream(0);
  const output = host.FS.getStream(1);
  let incoming, outgoing;
  input.stream_ops = { ...input.stream_ops, read(stream, buffer, offset, length) {
    const chunk = incoming.subarray(0, length);
    buffer.set(chunk, offset);
    return chunk.length;
  } };
  output.stream_ops = { ...output.stream_ops, write(stream, buffer, offset, length) {
    outgoing = new Uint8Array(buffer.subarray(offset, offset + Math.min(length, io.partialWrite ?? length)));
    return outgoing.length;
  } };
  return {
    async read(fd, pointer, size) {
      if (fd !== 0n) return host._sys_read(fd, pointer, size);
      incoming = await io.read(Number(size));
      const count = incoming === null ? -4n : host._sys_read(fd, pointer, size);
      io.observe?.("read", Number(size), Number(count));
      return count;
    },
    async write(fd, pointer, size) {
      const count = host._sys_write(fd, pointer, size);
      if (fd === 1n && count > 0n) await io.write(outgoing);
      io.observe?.("write", Number(size), Number(count));
      return count;
    },
  };
}

export function initialize(exports, { args = [], variables = {} }) {
  if (!exports.rattle_inputs) return;
  const argv = ["./program.verdict", ...args];
  const envp = Object.entries(variables).map(([key, value]) => `${key}=${value}`);
  const texts = [...argv, ...envp].map((value) => Buffer.from(value + "\0"));
  const bytes = texts.reduce((sum, text) => sum + text.length, 0);
  const aligned = Math.ceil(bytes / 8) * 8;
  const size = aligned + 8 * (texts.length + 2);
  const base = Number(exports.rattle_map(BigInt(size)));
  if (!base) throw new Error("Could not map program inputs");
  const memory = Buffer.from(exports.memory.buffer);
  const pointers = base + aligned;
  const environment = pointers + (argv.length + 1) * 8;
  let cursor = base;
  let argsEnd = base;
  memory.fill(0, pointers, base + size);
  for (const [index, text] of texts.entries()) {
    const slot = pointers + (index + Number(index >= argv.length)) * 8;
    memory.writeBigUInt64LE(BigInt(cursor), slot);
    cursor += text.copy(memory, cursor);
    if (index < argv.length) argsEnd = cursor;
  }
  const bounds = [base, argsEnd, cursor, pointers, environment, base + size];
  bounds.forEach((address, index) => memory.writeBigUInt64LE(BigInt(address), exports.rattle_inputs.value + index * 8));
}

// One queue per Wasm instance. JSPI preserves Wasm frames across a pause.
// LLVM's address-taken locals live in linear memory, so we must also switch
// its stack pointer and the Rattle thread-local block before resuming a job.
function scheduler() {
  const ready = [];
  const waiting = new Set();
  let current, stack, notify, fail, idle;

  function pause() {
    current.sp = stack.value;
    return new Promise(resume => {
      current.resume = resume;
      notify({ paused: true });
    });
  }

  function wake(job) {
    waiting.delete(job);
    if (job.timer !== undefined) clearTimeout(job.timer);
    job.timer = undefined;
    ready.push(job);
    idle?.();
  }

  const imports = {
    spawn(entry, argument, base, sp) {
      ready.push({ entry, argument, base, sp });
    },
    yield: new WebAssembly.Suspending(() => {
      if (!ready.length) return;
      ready.push(current);
      return pause();
    }),
    wait: new WebAssembly.Suspending((word, timeout) => {
      const job = current;
      job.word = word;
      waiting.add(job);
      if (timeout !== -1n) {
        const ms = Math.min(2147483647, Math.ceil(Number(BigInt.asUintN(64, timeout)) / 1e6));
        job.timer = setTimeout(() => wake(job), ms);
      }
      return pause();
    }),
    wake(word, count) {
      let remaining = count >>> 0;
      for (const job of waiting) {
        if (!remaining) break;
        if (job.word === word) {
          wake(job);
          remaining--;
        }
      }
    },
  };

  async function run(wasm) {
    stack = wasm.__stack_pointer;
    const main = { base: 0, sp: stack.value };
    const start = WebAssembly.promising(wasm._start);
    const child = WebAssembly.promising(wasm.rattle_entry);
    function select(job) {
      stack.value = job.sp;
      wasm.rattle_select(job.base);
    }

    ready.push(main);
    try {
      for (;;) {
        if (!ready.length) {
          if (![...waiting].some(job => job.timer !== undefined)) throw new Error("All Rattle threads are blocked");
          await new Promise(resolve => { idle = resolve; });
          idle = undefined;
        }
        current = ready.shift();
        select(current);
        // Only the selected job runs. Its completion can arrive many turns
        // after it started, so it signals the current turn's promise.
        const event = await new Promise((resolve, reject) => {
          notify = resolve;
          fail = reject;
          if (current.resume) {
            current.resume();
          } else {
            const result = current === main ? start() : child(current.entry, current.argument);
            result.then(status => notify({ status }), error => fail(error));
          }
        });
        if (event.paused) continue;
        if (current === main) return event.status;
        // The child stack is inside the allocation being freed.
        select(main);
        wasm.rattle_release(current.base);
      }
    } finally {
      for (const job of waiting) if (job.timer !== undefined) clearTimeout(job.timer);
    }
  }
  return { imports, run };
}

export function bindPlatform(compiled) {
  const available = new Set(WebAssembly.Module.exports(compiled).map(({ name }) => name));
  function missing(program) {
    return WebAssembly.Module.imports(program)
      .filter(({ module, name }) => module === "sys" && !available.has(`sys_${name}`))
      .map(({ name }) => name).sort();
  }

  async function runFiles(program, options = {}) {
    const unsupported = missing(program);
    if (unsupported.length) throw new Error(`Emscripten lacks these imports: ${unsupported.join(", ")}`);
    const host = await Module({
      instantiateWasm(imports, receive) {
        const instance = new WebAssembly.Instance(compiled, imports);
        receive(instance, compiled);
        return instance.exports;
      },
    });
    const { FS, NODEFS } = host;
    const filesystem = options.mount?.fs ?? nodeFS;
    host.usePlatform(options.mount?.fs, options.network);
    host.loopbackPort = options.loopbackPort;
    const root = options.mount?.root ?? nodeFS.mkdtempSync("/tmp/rattle-");
    try {
      for (const [name, data] of Object.entries(options.files ?? {})) {
        if (!name || name === "." || name === ".." || /[\/\\\0]/.test(name)) throw new Error(`Expected a single filename: ${name}`);
        filesystem.writeFileSync(`${root}/${name}`, data);
      }
      NODEFS.stream_ops.fsync = (stream) => NODEFS.tryFSOperation(() => {
        filesystem.fsyncSync(stream.nfd);
        options.onSync?.(filesystem.readFileSync(`${root}/${stream.node.name}`));
        return 0;
      });
      FS.mkdir("/work");
      const mount = FS.mount(NODEFS, { root }, "/work");
      mount.mode |= 0o100;
      FS.writeFile("/stdin", options.stdin ?? new Uint8Array());
      for (const [fd, name] of ["stdin", "stdout", "stderr"].entries()) {
        FS.close(FS.getStream(fd));
        FS.open(`/${name}`, fd ? "w" : "r");
      }
      if (options.alias) {
        FS.symlink("/work/in", "/tmp/in");
        FS.symlink("/work/in", "/tmp/out");
      }
      FS.chdir(options.alias ? "/tmp" : "/work");
      const calls = [];
      let truncated = false;
      let read = 0;
      let writes = 0;
      let written = 0;
      const sys = {};
      const streams = options.stream && connectStreams(host, options.stream);
      for (const { module, name } of WebAssembly.Module.imports(program)) {
        if (module !== "sys") continue;
        if (streams && (name === "read" || name === "write")) {
          sys[name] = new WebAssembly.Suspending(streams[name]);
          continue;
        }
        const invoke = host[`_sys_${name}`];
        const call = (...args) => {
          if (calls.length < 64) calls.push(name);
          if (options.chunk && (name === "read" || name === "write") && args[2] > options.chunk) args[2] = BigInt(options.chunk);
          if (name === "write" && args[0] === 1n && written + Number(args[2]) > options.outputLimit) {
            throw new PlatformOutputLimit("Rattle stdout exceeds the output limit.");
          }
          const result = invoke(...args);
          if (name === "read" && args[0] === 0n && result > 0n) read += Number(result);
          if (name === "write" && args[0] === 1n && result > 0n) {
            writes++;
            written += Number(result);
          }
          if (name === "ftruncate" && result === 0n) truncated = true;
          return result;
        };
        if (name === "fsync" && options.mount?.sync) {
          sys[name] = new WebAssembly.Suspending(async (...args) => {
            const result = await call(...args);
            if (result !== 0n) return result;
            try {
              await options.mount.sync();
              return 0n;
            } catch {
              return -5n;
            }
          });
        } else {
          sys[name] = ["connect", "nanosleep", "fsync"].includes(name) ? new WebAssembly.Suspending(call) : call;
        }
      }
      const threads = WebAssembly.Module.imports(program).some(i => i.module === "threads") ? scheduler() : null;
      const instance = new WebAssembly.Instance(program, {
        sys, threads: threads?.imports,
        rattle: {
          abort(kind) {
            if (kind === 2 && options.stream) options.stream.heapLimit();
            throw new Error(`Rattle aborted (${kind}).`);
          },
          trap() { throw new Error("Rattle reached an unsupported operation."); },
          remainder: (left, right) => left % right,
        },
      });
      host.guest = instance.exports.memory;
      initialize(instance.exports, options);
      const status = threads ? await threads.run(instance.exports) : await WebAssembly.promising(instance.exports._start)();
      const files = options.mount ? {} : Object.fromEntries(nodeFS.readdirSync(root).map((name) => [name, new Uint8Array(nodeFS.readFileSync(`${root}/${name}`))]));
      const memory = host.guest.buffer.byteLength;
      return { status, files, calls, truncated, read, writes, memory, output: FS.readFile("/stdout"), stderr: FS.readFile("/stderr") };
    } finally {
      try {
        for (const stream of FS.streams) if (stream) FS.close(stream);
      } finally {
        if (!options.mount) nodeFS.rmSync(root, { recursive: true, force: true });
      }
    }
  }

  async function copy(program, input, options = {}) {
    const files = {};
    if (input) files.in = input;
    if (options.existing && !options.alias) files.out = options.existing;
    const result = await runFiles(program, { ...options, files });
    return { ...result, output: result.files[options.alias ? "in" : "out"] ?? null };
  }

  return { missing, runFiles, copy };
}
