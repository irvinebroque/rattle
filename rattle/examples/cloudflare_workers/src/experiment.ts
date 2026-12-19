import cases from "../server/cases.json";
import type { Observation } from "../server/worker";
import { readInput } from "./input";

const encoder = new TextEncoder();
const headers = { "Cache-Control": "no-store" };
type Connect = () => Socket;

// Use the public server's Room.connect with a private volume for each run.
async function isolated<T>(ctx: ExecutionContext, run: (connect: Connect) => Promise<T>) {
  const room = ctx.exports.Room.getByName("posix-check/" + crypto.randomUUID());
  const sockets: Socket[] = [];
  const connect = () => {
    const socket = room.connect("room.internal:7000", { allowHalfOpen: true });
    sockets.push(socket);
    return socket;
  };
  const close = () => Promise.all(sockets.map(socket => socket.close().catch(() => {})));
  const timeout = setTimeout(() => void close(), 10000);
  let value: T, events: Observation[];
  try {
    value = await run(connect);
  } finally {
    clearTimeout(timeout);
    await close();
    events = await room.finishExperiment();
  }
  return { value, events };
}

async function exchange(socket: Socket, command: string) {
  const writer = socket.writable.getWriter();
  await writer.write(encoder.encode(command));
  await writer.close();
  return new Response(socket.readable).text();
}

async function transcripts(connect: Connect) {
  const results = [];
  // These cases share a file, just like the Linux loopback test.
  for (const [request, expected] of cases) {
    const actual = await exchange(connect(), request);
    results.push({ request, expected, actual, passed: actual === expected });
  }
  return results;
}

async function clients(connect: Connect, message: string) {
  const first = connect();
  const writer = first.writable.getWriter();
  const reader = first.readable.getReader();
  const decoder = new TextDecoder();
  // The first GET tests ENOENT. Keep the second GET incomplete until B
  // has received its acknowledgement. No sleep or timing assumptions.
  await writer.write(encoder.encode("GET\nG"));
  let initial = "";
  while (!initial.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("No initial reply");
    initial += decoder.decode(chunk.value, { stream: true });
  }
  const publish = await exchange(connect(), "PUT " + message + "\nQUIT\n");
  await writer.write(encoder.encode("ET\nQUIT\n"));
  await writer.close();
  let resume = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    resume += decoder.decode(chunk.value, { stream: true });
  }
  resume += decoder.decode();
  const reopen = await exchange(connect(), "GET\nQUIT\n");
  return { initial, publish, resume, reopen };
}

function checkTrace(events: Observation[], bytes: number) {
  const calls = (id: number) => events.filter(e => e.session === id);
  const sockets = [1, 2, 3].every(id => {
    const group = calls(id);
    const listen = group.find(e => e.call === "socket")?.result;
    return listen !== undefined && listen >= 0 &&
      ["bind", "listen", "accept"].every(call => group.some(e => e.fd === listen && e.call === call && e.result >= 0));
  });

  const writer = calls(2);
  const file = writer.find(e => e.call === "open" && e.path === "next" && e.result >= 0);
  const sync = writer.findIndex(e => e.fd === file?.result && e.call === "fsync" && e.result === 0);
  const writes = writer.slice(0, sync).filter(e => e.fd === file?.result && e.call === "write");
  const close = writer.findIndex(e => e.fd === file?.result && e.call === "close" && e.result === 0);
  const rename = writer.findIndex(e => e.call === "rename" && e.path === "next" && e.to === "page" && e.result === 0);
  const committed = writer.findIndex(e => e.call === "storage.sync");
  const reply = writer.findIndex(e => e.call === "send" && e.result > 0);
  const publish = writes.reduce((n, e) => n + e.result, 0) === bytes &&
    sync >= 0 && sync < close && close < rename && rename < committed && committed < reply;

  // The listener waits for accept too. Only count a suspension on A's
  // accepted socket that spans B's entire file update.
  const client = calls(1).find(e => e.call === "accept")?.result;
  const missing = events.findIndex(e => e.session === 1 && e.call === "open" && e.path === "page" && e.result === -2);
  const waits = events.filter(e => e.session === 1 && e.fd === client && (e.call === "epoll_wait" || e.call === "ready"));
  const parked = waits.find((wait, i) => {
    const ready = waits[i + 1];
    return wait.call === "epoll_wait" && ready?.call === "ready" && ready.result > 0 &&
      file && missing < events.indexOf(wait) && events.indexOf(wait) < events.indexOf(file) &&
      committed >= 0 && events.indexOf(writer[committed]) < events.indexOf(ready);
  });

  // The UI links to these exact observations. A socket can wake more than
  // once, and a single file can take several reads to return all its bytes.
  function lastRead(id: number) {
    const group = calls(id);
    const opened = group.find(e => e.call === "open" && e.path === "page" && e.result >= 0);
    if (!opened || committed < 0 || events.indexOf(opened) <= events.indexOf(writer[committed])) return -1;
    const reads = group.slice(group.indexOf(opened) + 1).filter(e => e.fd === opened.result && e.call === "read");
    if (reads.at(-1)?.result !== 0 || reads.reduce((n, e) => n + e.result, 0) !== bytes) return -1;
    const last = reads.findLast(e => e.result > 0);
    return last ? events.indexOf(last) : -1;
  }
  // Completion of a TCP exchange alone says nothing about whether the
  // serving program exited or its memory was reused by the next guest.
  const starts = events.filter(e => e.call === "wasm.start");
  const exits = [1, 2].map(id => events.findIndex(e => e.session === id && e.call === "wasm.exit" && e.result === 0));
  const startC = events.findIndex(e => e.session === 3 && e.call === "wasm.start");
  const openC = events.findIndex(e => e.session === 3 && e.call === "open" && e.path === "page" && e.result >= 0);
  const milestones = {
    wait: parked ? events.indexOf(parked) : -1,
    commit: events.indexOf(writer[committed]),
    resume: lastRead(1),
    idle: Math.max(...exits),
    reopen: lastRead(3),
  };
  const reopen = milestones.resume > milestones.commit && milestones.reopen > milestones.resume;
  const freshMemory = starts.length === 3 && starts.every((e, i) => e.session === i + 1) &&
    new Set(starts.map(e => e.result)).size === 3 &&
    exits[0] > milestones.resume && exits[1] > milestones.commit &&
    milestones.idle < startC && startC < openC && openC < milestones.reopen;
  return { milestones, checks: { sockets, missing: missing >= 0, overlap: !!parked, publish, reopen, freshMemory } };
}

export async function runExperiment(request: Request, ctx: ExecutionContext, mode: "trace" | "linux"): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return new Response(null, { status: 403 });
  try {
    if (mode === "linux") {
      const { value } = await isolated(ctx, transcripts);
      return Response.json(value, { headers });
    }
    const input = await readInput(request, 640);
    if (!input) return new Response("Message too long", { status: 413 });
    if (!input.length || input.some(byte => byte < 32 || byte === 127)) return new Response("One line required", { status: 400 });
    let message: string;
    try {
      message = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return new Response("UTF-8 required", { status: 400 });
    }
    const { value: replies, events } = await isolated(ctx, connect => clients(connect, message));
    const expected = "VALUE " + message + "\nBYE\n";
    const { milestones, checks: calls } = checkTrace(events, input.length);
    const checks = {
      ...calls,
      replies: replies.initial === "EMPTY\n" && replies.publish === "OK\nBYE\n" &&
        replies.resume === expected && replies.reopen === expected,
    };
    const passed = Object.values(checks).every(Boolean);
    return Response.json({
      passed, checks, bytes: input.length, events, replies, milestones: passed ? milestones : undefined,
    }, { headers });
  } catch {
    return new Response("TCP experiment interrupted. Please try again.", { status: 502 });
  }
}
