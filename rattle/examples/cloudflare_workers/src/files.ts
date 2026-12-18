import {
  closeSync, constants, fstatSync, ftruncateSync, mkdtempSync, openSync, readFileSync,
  readSync, rmSync, writeFileSync, writeSync,
} from "node:fs";

type Options = { alias?: boolean; existing?: Uint8Array; chunk?: number };

export function copy(module: WebAssembly.Module, input: Uint8Array | null, options: Options = {}) {
  const root = mkdtempSync("/tmp/rattle-");
  const source = `${root}/in`;
  const target = options.alias ? source : `${root}/out`;
  const files = new Map<bigint, number>();
  let memory: WebAssembly.Memory;
  let truncated = false;
  const calls: string[] = [];
  const view = (pointer: bigint, length: bigint) =>
    new Uint8Array(memory.buffer, Number(pointer), Number(length));
  const chunk = (size: bigint) => BigInt(Math.min(Number(size), options.chunk ?? 4096));
  function syscall(name: string, call: (...args: bigint[]) => bigint) {
    return (...args: bigint[]) => {
      if (calls.length < 32) calls.push(name);
      try {
        return call(...args);
      } catch (error) {
        if (error instanceof Error && "code" in error) {
          const codes: Record<string, bigint> = { ENOENT: -2n, EINTR: -4n, EBADF: -9n, EACCES: -13n, ENOSPC: -28n };
          if (typeof error.code === "string" && Object.hasOwn(codes, error.code)) return codes[error.code];
        }
        throw error;
      }
    };
  }
  try {
    if (input) writeFileSync(source, input);
    if (options.existing && !options.alias) writeFileSync(target, options.existing);
    const instance = new WebAssembly.Instance(module, {
      rattle: {
        abort() { throw new Error("cp aborted"); },
        trap() { throw new Error("Unsupported operation in cp"); },
        remainder: (left: number, right: number) => left % right,
      },
      sys: {
        openat: syscall("openat", (directory, pointer, flags, mode, size) => {
          if (directory !== 4294967196n || size > 4n) return -13n;
          const path = new TextDecoder().decode(view(pointer, size));
          if (path === "in\0" && flags === 524544n) {
            files.set(3n, openSync(source, "r"));
            return 3n;
          }
          if (path !== "out\0" || flags !== 524609n || mode !== 438n) return -13n;
          files.set(4n, openSync(target, constants.O_WRONLY | constants.O_CREAT, 0o600));
          return 4n;
        }),
        fstat: syscall("fstat", (fd, pointer) => {
          const file = files.get(fd);
          if (file === undefined) return -9n;
          const info = fstatSync(file, { bigint: true });
          view(pointer, 144n).fill(0);
          const stat = new DataView(memory.buffer, Number(pointer), 144);
          stat.setBigUint64(0, 1n, true);
          stat.setBigUint64(8, fd === 3n || options.alias ? 1n : 2n, true);
          stat.setBigUint64(16, info.nlink, true);
          stat.setUint32(24, Number(info.mode), true);
          stat.setBigUint64(48, info.size, true);
          return 0n;
        }),
        ftruncate: syscall("ftruncate", (fd, size) => {
          const file = files.get(fd);
          if (fd !== 4n || file === undefined || size !== 0n) return -9n;
          ftruncateSync(file, 0);
          truncated = true;
          return 0n;
        }),
        read: syscall("read", (fd, pointer, size) => {
          const file = files.get(fd);
          if (fd !== 3n || file === undefined) return -9n;
          return BigInt(readSync(file, view(pointer, chunk(size))));
        }),
        write: syscall("write", (fd, pointer, size) => {
          const file = files.get(fd);
          if (fd !== 4n || file === undefined) return -9n;
          return BigInt(writeSync(file, view(pointer, chunk(size))));
        }),
        close: syscall("close", (fd) => {
          const file = files.get(fd);
          if (file === undefined) return -9n;
          files.delete(fd);
          closeSync(file);
          return 0n;
        }),
      },
    });
    memory = instance.exports.memory as WebAssembly.Memory;
    const status = (instance.exports._start as () => number)();
    if (files.size) throw new Error("cp exited with open files");
    const output = status && !options.alias ? null : new Uint8Array(readFileSync(target));
    return { status, output, calls, truncated };
  } finally {
    for (const file of files.values()) closeSync(file);
    rmSync(root, { recursive: true, force: true });
  }
}
