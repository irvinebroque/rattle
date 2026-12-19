import { copy } from "./files";
import { ProgramExit, stream } from "./streams";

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
  const alias = copy(cp, encode("same"), { alias: true });
  const target = copy(cp, encode("abc"), { existing: encode("too long") });
  const checks = {
    earlyReturn: line === "one\n" && canceled,
    partialWrites: text === "abcde" && stats.writes === 3 && stats.read === stats.written,
    eof: trace.at(-1) === "read(4096)=0",
    interruptedRead: failed,
    sameFile: alias.status === 1 && !alias.truncated && new TextDecoder().decode(alias.output!) === "same",
    truncation: target.status === 0 && target.truncated && new TextDecoder().decode(target.output!) === "abc",
    missingFile: copy(cp, null).status === 1,
  };
  return { checks, trace, ok: Object.values(checks).every(Boolean) };
}
