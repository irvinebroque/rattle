import { fsyncSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";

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
    host.loopbackPort = options.loopbackPort;
    const root = mkdtempSync("/tmp/rattle-");
    try {
      for (const [name, data] of Object.entries(options.files ?? {})) {
        if (!name || name === "." || name === ".." || /[\/\\\0]/.test(name)) throw new Error(`Expected a single filename: ${name}`);
        writeFileSync(`${root}/${name}`, data);
      }
      NODEFS.stream_ops.fsync = (stream) => NODEFS.tryFSOperation(() => {
        fsyncSync(stream.nfd);
        options.onSync?.(readFileSync(`${root}/${stream.node.name}`));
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
      const sys = {};
      for (const { module, name } of WebAssembly.Module.imports(program)) {
        if (module !== "sys") continue;
        const invoke = host[`_sys_${name}`];
        const call = (...args) => {
          if (calls.length < 64) calls.push(name);
          if (options.chunk && (name === "read" || name === "write") && args[2] > options.chunk) args[2] = BigInt(options.chunk);
          const result = invoke(...args);
          if (name === "ftruncate" && result === 0n) truncated = true;
          return result;
        };
        sys[name] = ["connect", "nanosleep", "fsync"].includes(name) ? new WebAssembly.Suspending(call) : call;
      }
      const instance = new WebAssembly.Instance(program, {
        sys,
        rattle: {
          abort(kind) { throw new Error(`Rattle aborted (${kind}).`); },
          trap() { throw new Error("Rattle reached an unsupported operation."); },
          remainder: (left, right) => left % right,
        },
      });
      host.guest = instance.exports.memory;
      initialize(instance.exports, options);
      const status = await WebAssembly.promising(instance.exports._start)();
      const files = Object.fromEntries(readdirSync(root).map((name) => [name, new Uint8Array(readFileSync(`${root}/${name}`))]));
      return { status, files, calls, truncated, output: FS.readFile("/stdout"), stderr: FS.readFile("/stderr") };
    } finally {
      try {
        for (const stream of FS.streams) if (stream) FS.close(stream);
      } finally {
        rmSync(root, { recursive: true, force: true });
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
