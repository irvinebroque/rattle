import { exchange, lineClient } from "../server/client";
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
  const alice = lineClient(connect());
  await alice.send("WATCH\n");
  const watch = await alice.line();
  // Alice sends nothing else until Rattle pushes Bob's edit down her socket.
  const [update, publish] = await Promise.all([
    alice.line(), exchange(connect(), "PUT " + message + "\nQUIT\n"),
  ]);
  const quit = await alice.quit();
  const reopen = await exchange(connect(), "GET\nQUIT\n");
  return { watch, publish, update, quit, reopen };
}

function checkTrace(events: Observation[], bytes: number) {
  const index = (call: string, session: number, after = -1) =>
    events.findIndex((e, i) => i > after && e.session === session && e.call === call && e.result >= 0);
  const total = (calls: Observation[]) => calls.reduce((sum, e) => sum + e.result, 0);
  const start = index("wasm.start", 0);
  const socket = index("socket", 0);
  const bind = index("bind", 0);
  const listen = index("listen", 0);
  const listener = events[socket]?.result;
  const accepts = events.filter(e => e.call === "accept");
  const server = start >= 0 && start < socket && socket < bind && bind < listen &&
    events[bind].fd === listener && events[listen].fd === listener &&
    events.filter(e => e.call === "wasm.start").length === 1 &&
    !events.some(e => e.call === "wasm.exit") &&
    events.filter(e => e.call === "listen").length === 1 &&
    accepts.length === 3 && accepts.every((e, i) => e.fd === listener && e.result >= 0 && e.session === i + 1);

  const alice = accepts[0]?.result;
  const bob = index("accept", 2);
  const watch = events.findLastIndex((e, i) => i < bob && e.session === 1 && e.call === "send");
  const wait = index("epoll_wait", 0, watch);
  const open = index("open", 2);
  const file = events[open]?.result;
  const sync = index("fsync", 2);
  const close = index("close", 2);
  const rename = index("rename", 2);
  const commit = index("storage.sync", 2);
  const writes = events.slice(open + 1, sync).filter(e => e.fd === file && e.call === "write");
  const publish = bob >= 0 && bob < open && events[open].path === "next" && total(writes) === bytes &&
    open < sync && events[sync].fd === file && sync < close && events[close].fd === file &&
    close < rename && events[rename].path === "next" && events[rename].to === "page" &&
    rename < commit && commit < index("send", 2);

  // Use the actual send(s) to Alice, not the writer's acknowledgement. Verify
  // that her only inbound bytes before the update were the complete WATCH.
  const quit = index("read", 1, watch);
  const outgoing = events.slice(watch + 1, quit).filter(e => e.call === "send" && e.fd === alice);
  // UPDATE, its payload and the trailing LF can be separate sends. Locate
  // the one carrying the last byte of the payload, even after a short write.
  const payloadEnd = encoder.encode("UPDATE ").length + bytes;
  let sent = 0;
  const payload = outgoing.find(e => {
    sent += e.result;
    return sent >= payloadEnd;
  });
  const notify = payload ? events.indexOf(payload) : -1;
  const subscription = watch >= 0 && events[watch].fd === alice &&
    total(events.slice(0, watch).filter(e => e.call === "read" && e.fd === alice)) === encoder.encode("WATCH\n").length &&
    watch < wait && wait < bob && events.slice(wait + 1, bob).some(e => e.call === "ready" && e.result > 0);
  const push = commit >= 0 && commit < events.indexOf(outgoing[0]) && commit < notify && notify < quit &&
    total(outgoing) === payloadEnd + 1;

  const left = events.findIndex(e => e.call === "close" && e.fd === alice && e.session === 1);
  const right = events.findIndex(e => e.call === "close" && e.fd === accepts[1]?.result && e.session === 2);
  const idle = index("epoll_wait", 0, Math.max(left, right));
  const charlie = index("accept", 3);
  const page = index("open", 3);
  const reads = events.slice(page + 1).filter(e => e.call === "read" && e.fd === events[page]?.result);
  const last = reads.findLast(e => e.result > 0);
  const reopen = last ? events.indexOf(last) : -1;
  const persisted = left > notify && right > notify && idle > Math.max(left, right) &&
    idle < charlie && charlie < page && events[page].path === "page" && page < reopen &&
    reads.at(-1)?.result === 0 && total(reads) === bytes && reopen < index("send", 3);

  return {
    milestones: { watch, commit, notify, idle, reopen },
    checks: { server, subscription, publish, push, persisted },
  };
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
      replies: replies.watch === "WATCHING\n" && replies.publish === "OK\nBYE\n" &&
        replies.update === "UPDATE " + message + "\n" && replies.quit === "BYE\n" && replies.reopen === expected,
    };
    const passed = Object.values(checks).every(Boolean);
    return Response.json({
      passed, checks, bytes: input.length, events, replies, milestones: passed ? milestones : undefined,
    }, { headers });
  } catch {
    return new Response("TCP experiment interrupted. Please try again.", { status: 502 });
  }
}
