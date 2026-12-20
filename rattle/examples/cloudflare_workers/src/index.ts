import ingress from "../server/worker";
import { tcpExchange } from "./tcp";
import { runExperiment } from "./experiment";
import { livePrefix } from "../server/live";
import cat from "../build/cat.wasm";
import head from "../build/head.wasm";
import adler32 from "../build/adler32.wasm";
import inflate from "../build/inflate.wasm";
import scene from "../build/scene.wasm";
import sceneUrl from "../build/scene.wasm?url&inline";
import { Buffer } from "node:buffer";
import { png } from "./png";
import rust from "../build/rust.wasm";
import stdio from "../build/stdio.wasm";
import cp from "../build/cp.wasm";
import frames from "../build/frames.wasm";
import { copy, PlatformOutputLimit, replace, runFiles, stream } from "./files";
import { frameOrigin } from "./origin";
import { checkHost } from "./checks";
import { firstLine } from "./duplex";
import { sceneSocket } from "./scene";
import { editions } from "./editions";
import { replay } from "./replay";
import { network } from "./network";
import { readInput } from "./input";
import { ProgramExit, StreamLimit } from "./streams";
import { checksum } from "./baseline.js";
import { emscripten, OutputLimit, run } from "./runtime";
import { catalog } from "./catalog";
import compatibility from "../build/compatibility.json";
import serverPage from "./web/server.html?raw";
import serverScript from "./web/server.js?raw";
import traceScript from "./web/server-trace.js?raw";
import serverStyles from "./web/server.css?raw";
import page from "./web/index.html?raw";
import styles from "./web/style.css?raw";
import script from "./web/app.js?raw";
import preview from "./web/preview.js?raw";
import controls from "./web/scene.js?raw";
import notebook from "./web/editions.js?raw";

export { Room } from "../server/worker";
export { RattleVolume } from "./volume";
export { RayTracer } from "./scene";
export { Editions } from "./editions";
export { Greeting } from "./network";

const maxBytes = 65536;
const frame = { width: 1280, height: 800 };
const programs = { cat, head, adler32, inflate, scene };
type Program = keyof typeof programs;
const pages = new Map([
  ["/", [page.replace("<!-- server -->", serverPage), "text/html"]],
  ["/lab.css", [styles + serverStyles, "text/css"]],
  ["/server.js", [serverScript, "text/javascript"]],
  ["/server-trace.js", [traceScript, "text/javascript"]],
  ["/lab.js", [script, "text/javascript"]],
  ["/preview.js", [preview, "text/javascript"]],
  ["/scene.js", [controls, "text/javascript"]],
  ["/editions.js", [notebook, "text/javascript"]],
  ["/rattle.svg", ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><path fill="#ff6227" d="M2 4h25l10 9-9 10H17l14 13H18L2 20h21l5-6H2zM2 27l10 9H2z"/></svg>', "image/svg+xml"]],
  ["/api/build", [JSON.stringify(catalog), "application/json"]],
  ["/api/compatibility", [JSON.stringify(compatibility), "application/json"]],
]);

function asset([body, type]: string[], method: string, path: string) {
  return new Response(method === "HEAD" ? null : body, {
    headers: {
      "Content-Type": `${type}; charset=utf-8`,
      "Content-Security-Policy":
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'" +
        (path === "/preview.js" ? "; script-src 'self' 'wasm-unsafe-eval'" : ""),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function reference(engine: string, input: Uint8Array) {
  let value: number;
  let memory = 0;
  if (engine === "rust") {
    const exports = new WebAssembly.Instance(rust).exports;
    const heap = (exports.memory as WebAssembly.Memory).buffer;
    new Uint8Array(heap, (exports.input as () => number)(), input.length).set(input);
    value = (exports.checksum as (size: number) => number)(input.length);
    memory = heap.byteLength;
  } else {
    value = checksum(input);
  }
  const output = new Uint8Array(4);
  new DataView(output.buffer).setUint32(0, value);
  return { status: 0, read: input.length, output, memory, writes: 0 };
}

async function execute(name: Program, engine: string, input: Uint8Array, hd: boolean) {
  if (hd) input = Uint8Array.of(input[0] ?? 36, 2);
  const capacity = { cat: input.length, head: input.length, adler32: 4, inflate: maxBytes, scene: hd ? frame.width * frame.height * 3 : 48000 }[
    name
  ];
  const result = engine === "platform" ? await runFiles(programs[name], { stdin: input, outputLimit: capacity })
    : engine === "emscripten" ? emscripten(stdio, input)
    : engine === "rattle-emscripten" ? run(programs[name], input, capacity, stdio)
    : engine === "rattle" ? run(programs[name], input, capacity) : reference(engine, input);
  const { status, output, writes, read, memory } = result;
  if (name === "inflate" && status === 2) {
    return new Response("Invalid zlib stream. Send a complete RFC 1950 stream with its checksum.\n", {
      status: 422,
    });
  }
  if (
    status !== 0 ||
    (name !== "head" && read !== input.length) ||
    (name !== "head" && name !== "inflate" && output.length !== capacity)
  ) {
    throw new Error(
      `${name}: exit ${status}, read ${read}/${input.length}, wrote ${output.length}/${capacity}`,
    );
  }
  return new Response(hd ? png(output, frame.width, frame.height) : output, {
    headers: {
      "Content-Type": hd ? "image/png" : "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Engine": engine,
      ...(engine !== "js" && { "X-Wasm-Memory": String(memory) }),
      ...(engine === "platform" && { "X-Rattle-IO": "Emscripten" }),
      ...(["platform", "rattle"].includes(engine) && { "X-Rattle-Writes": String(writes), "X-Rattle-Program": name }),
    },
  });
}

export default {
  connect: ingress.connect,
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/live") {
      if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket required", { status: 426 });
      }
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) return new Response(null, { status: 403 });
      const key = request.headers.get("Sec-WebSocket-Protocol")?.match(
        /^rattle,\s*room\.([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/,
      )?.[1];
      if (!key) return new Response("Room link required", { status: 400 });
      return ctx.exports.Room.getByName(livePrefix + key).fetch(request);
    }
    if (path === "/api/posix") return runExperiment(request, ctx, "trace");
    if (path === "/api/posix/linux") return runExperiment(request, ctx, "linux");
    if (path === "/api/tcp") return tcpExchange(request, ctx);
    if (path === "/api/editions") return editions(request, ctx);
    if (path === "/api/compatibility/workers") return replay(request);
    if (path === "/api/network") return network(request, ctx);
    if (path === "/scene.wasm" && (request.method === "GET" || request.method === "HEAD")) {
      const bytes = Buffer.from(sceneUrl.slice(sceneUrl.indexOf(",") + 1), "base64");
      return new Response(request.method === "HEAD" ? null : bytes, {
        headers: { "Content-Type": "application/wasm", "Cache-Control": "no-cache" },
      });
    }
    if (path === "/api/stream/scene" && request.method === "GET") return sceneSocket(request, ctx);
    if (path === "/api/stream/head" && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return firstLine(head, ctx, maxBytes);
    }
    if (path === "/api/conformance" && request.method === "POST") {
      const report = await checkHost(cat, head, cp);
      return Response.json(report, { status: report.ok ? 200 : 500 });
    }
    const entry = pages.get(path);
    if (entry && (request.method === "GET" || request.method === "HEAD"))
      return asset(entry, request.method, path);
    const route = /^\/api\/(cat|head|scene|inflate|adler32)(?:\/(js|rust|rattle|emscripten|rattle-emscripten))?$/.exec(path);
    const proxy = path === "/api/proxy";
    const live = proxy ? "inflate" : /^\/api\/stream\/(cat|head|inflate)$/.exec(path)?.[1];
    const replacing = path === "/api/replace/durable";
    if (path !== "/" && path !== "/api/cp" && !replacing && !live && (!route || (route[2] && route[1] !== "adler32"))) {
      if (entry)
        return new Response("Use GET to read this resource.\n", {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        });
      return new Response("Unknown program. Open / to see the available programs.\n", { status: 404 });
    }
    if (proxy && request.method !== "GET") return new Response("Use GET for the configured origin.\n", { status: 405, headers: { Allow: "GET" } });
    if (!proxy && request.method !== "POST") {
      return new Response("Send a POST with the program input.\n", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }
    const name = (route?.[1] ?? "cat") as Program;
    const limit = name === "inflate" ? 256 : name === "scene" ? 1 : maxBytes;
    try {
      if (live) {
        const program = live === "cat" ? "cat" : live === "head" ? "head" : "frames";
        const budget = { cat: 8 * 1024 * 1024, head: maxBytes, frames: 1024 * 1024 }[program];
        if (program === "cat" && Number(request.headers.get("Content-Length")) > budget)
          throw new StreamLimit(`Read limit: ${budget} bytes.`);
        let body = request.body;
        if (proxy) {
          body = env.FRAME_ORIGIN
            ? await frameOrigin(new URL(env.FRAME_ORIGIN))
            : new Response(await ctx.exports.RattleVolume.getByName("fixture-v1").fixture()).body;
        }
        const task = stream(program === "frames" ? frames : programs[program], body, { limit: budget });
        await task.ready;
        ctx.waitUntil(task.done.then(
          (stats) => console.log({ program, ...stats }),
          (error) => console.warn({ program, error: String(error) }),
        ));
        return new Response(task.readable, { headers: {
          "Content-Type": "application/octet-stream", "Cache-Control": "no-store, no-transform",
          "X-Content-Type-Options": "nosniff", "X-Rattle-Program": program, "X-Rattle-IO": "jspi",
        } });
      }
      const input = await readInput(request, limit);
      if (!input)
        return new Response(
          `Input exceeds ${limit.toLocaleString("en-US")} bytes. Send a smaller body.\n`,
          { status: 413 },
        );
      if (path === "/api/cp" || replacing) {
        const fault = replacing && url.searchParams.get("fault") === "sync";
        const result = replacing ? await replace(input, fault) : await copy(cp, input);
        if (result.status !== Number(fault) || !result.truncated || (fault && result.calls.includes("renameat2")))
          throw new Error(`${path} exited ${result.status} after ${result.calls.join(", ")}.`);
        return new Response(result.files.out, { headers: {
          "Content-Type": "application/octet-stream", "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff", "X-Rattle-Program": replacing ? "replace/durable" : "cp",
          "X-Rattle-IO": "Emscripten NODEFS", "X-Rattle-Exit": String(result.status),
          "X-Rattle-Calls": result.calls.join(","),
        } });
      }
      return await execute(name, route?.[2] ?? "platform", input, name === "scene" && url.searchParams.get("format") === "png");
    } catch (error) {
      if (proxy) {
        console.warn({ program: "proxy", failure: error instanceof Error ? error.name : "origin" });
        return new Response("The frame origin failed or sent invalid data. Retry later.\n", { status: 502 });
      }
      if (live === "inflate" && error instanceof ProgramExit && error.status === 2)
        return new Response("Invalid frame or expanded size. Send a two-byte length and a complete zlib member that expands to at most 64 KiB.\n", { status: 422 });
      if (live === "inflate" && error instanceof ProgramExit && error.status === 3)
        return new Response("Frame limit exceeded. Send up to 16 members of at most 4096 compressed bytes each.\n", { status: 413 });
      if (error instanceof StreamLimit) return new Response(`${error.message} Send a shorter stream.\n`, { status: 413 });
      if (error instanceof OutputLimit || error instanceof PlatformOutputLimit)
        return new Response("Output exceeds 65,536 bytes. Compress a smaller payload.\n", { status: 413 });
      console.error({ program: live ?? (replacing ? "replace/durable" : path === "/api/cp" ? "cp" : name), error: error instanceof Error ? error.message : String(error) });
      return new Response("The program failed. Retry with a smaller input or report the CF-Ray ID.\n", {
        status: 500,
      });
    }
  },
} satisfies ExportedHandler<Env>;
