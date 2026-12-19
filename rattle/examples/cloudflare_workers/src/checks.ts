import { copy, replace, stream } from "./files";
import { ProgramExit } from "./streams";

export async function checkHost(cat: WebAssembly.Module, head: WebAssembly.Module, cp: WebAssembly.Module) {
  const encode = (text: string) => new TextEncoder().encode(text);
  const limit = 4096;
  let canceled = false;
  const open = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encode("one"));
      controller.enqueue(encode("\ntwo"));
    },
    cancel() { canceled = true; },
  });
  const first = stream(head, open, { limit });
  await first.ready;
  const line = await new Response(first.readable).text();
  await first.done;
  const trace: string[] = [];
  const echo = stream(cat, new Response("abcde").body, {
    limit, partialWrite: 2,
    observe: (name, requested, result) => trace.push(`${name}(${requested})=${result}`),
  });
  await echo.ready;
  const text = await new Response(echo.readable).text();
  const stats = await echo.done;
  const interrupted = stream(cat, new Response("never delivered").body, { limit, interruptRead: 1 });
  const failed = await interrupted.ready.then(() => false, (error) => error instanceof ProgramExit && error.status === 1);
  const alias = await copy(cp, encode("same"), { alias: true });
  const target = await copy(cp, encode("abc"), { existing: encode("too long") });
  const original = encode("previous contents");
  const success = await replace(original);
  const failure = await replace(original, true);
  const checks = {
    earlyReturn: line === "one\n" && canceled,
    partialWrites: text === "abcde" && stats.writes === 3 && stats.read === stats.written,
    eof: trace.at(-1) === "read(4096)=0",
    interruptedRead: failed,
    sameFile: alias.status === 1 && !alias.truncated && new TextDecoder().decode(alias.output!) === "same",
    truncation: target.status === 0 && target.truncated && new TextDecoder().decode(target.output!) === "abc",
    missingFile: (await copy(cp, null)).status === 1,
    syncBeforeRename: success.status === 0 && success.files.out.length === 4096 && !success.files.new &&
      success.files.out.every((byte: number) => byte === 0) &&
      success.calls.join() === "openat,clock_gettime,ftruncate,fsync,close,renameat2",
    failedSync: failure.status === 1 && !failure.calls.includes("renameat2") &&
      new TextDecoder().decode(failure.files.out) === "previous contents",
  };
  return { checks, trace, ok: Object.values(checks).every(Boolean) };
}
