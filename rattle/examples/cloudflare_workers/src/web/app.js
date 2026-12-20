import { mountServer } from "/server.js";
import { mountScene } from "/scene.js";
import { mountEditions } from "/editions.js";

const byId = (id) => document.getElementById(id);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const repo = "https://github.com/irvinebroque/rattle/blob/main/rattle/";
const examples = {
  scene: {
    title: "Ray tracer",
    file: "examples/cloudflare_workers/programs/scene.rt",
    start: "fn main",
    endpoint: "scene?format=png",
    coverage:
      "Rattle checks this single-threaded renderer for safety, not physical accuracy. Native Linux and Wasm produce identical pixels for four light positions. Workers runs the Wasm through Emscripten. Choose Browser to run the same module locally.",
    command: "printf '\\$LIGHT' | curl -fsS --data-binary @- '$URL' > frame.png",
  },
  adler32: {
    title: "Adler-32",
    file: "examples/zlib/format/src/adler32.rt",
    start: "//! Adler",
    sample: "Wikipedia",
    hint: "Four output bytes, shown in hexadecimal.",
    coverage:
      "The checksum function matches the mathematical Adler-32 definition. Its contract does not cover the input and output adapter.",
    command: "printf Wikipedia | curl -sS --data-binary @- $URL | od -An -tx1",
  },
  inflate: {
    title: "zlib",
    file: "examples/zlib/format/src/zlib.rt",
    start: "pub fn decode",
    sample: "Rattle on Workers. ".repeat(8),
    hint: "Your browser compresses the text. Rattle decompresses it and checks the checksum.",
    coverage:
      "The reference decoder matches its AnTT definition, including the header and checksum checks. The proof covers the decoder, not the I/O adapter. The demo accepts 256 compressed bytes and returns up to 64 KiB.",
    command: `node -e 'process.stdout.write(require("node:zlib").deflateSync("Hello from Rattle"))' | curl -sS --data-binary @- $URL`,
  },
  head: {
    endpoint: "stream/head",
    title: "First line",
    file: "tests/programs/head/src/main.rt",
    start: "fn head",
    sample: "First line, including the newline.\nSecond line stays here.\nSo does the third.",
    hint: "Send a newline and head replies over WebSocket before the browser signals EOF.",
    coverage:
      "If head exits successfully, it prints the first line of its input. If the line has no newline, the program must have reached the end of input.",
    command: `printf 'first\\nsecond\\n' | curl -sS --data-binary @- $URL`,
  },
  cat: {
    endpoint: "stream/cat",
    title: "Echo",
    file: "tests/programs/cat/src/main.rt",
    start: "fn copy",
    sample: "Hello from Rattle!",
    hint: "JSPI streams bytes through a 4 KiB buffer. The editor accepts 64 KiB; the endpoint accepts 8 MiB.",
    coverage:
      "On success, cat reaches the end of input and writes exactly the bytes it read to stdout. Rattle checks this at the MIR level, before the Wasm translation.",
    command: `printf 'Hello from Rattle!' | curl -sS --data-binary @- $URL`,
  },
  cp: {
    title: "Copy file", file: "tests/programs/cp/src/main.rt", start: "fn copy_all",
    sample: "Copy these bytes into a new file.\n",
    hint: "The Worker creates private files named in and out. Rattle copies one to the other, then the Worker removes both.",
    coverage: "The program checks file identity before truncation and handles partial writes. Emscripten’s NODEFS implements file operations through node:fs. The proofs don’t cover that mapping.",
    command: `printf 'Copy me' | curl -sS --data-binary @- $URL`,
  },
  durable: {
    title: "Replace file", file: "tests/programs/replace/durable/src/main.rt", start: "fn replace",
    endpoint: "replace/durable", sample: "Keep this text if the sync fails.",
    hint: "Check Fail fsync to simulate a disk error. Each run starts with a fresh file in the Worker’s temporary directory.",
    coverage: "Rattle checks that the program resizes, syncs and closes new before it renames new to out. Linux and Wasm use the same source and proofs. The proof doesn’t cover Emscripten, and the Worker deletes the files after each run.",
    command: `printf 'original' | curl -sS -D - -o /dev/null --data-binary @- $URL`,
  },
  frames: {
    title: "Stream zlib", file: "examples/cloudflare_workers/programs/frames.rt", start: "fn bounded",
    endpoint: "stream/inflate", sample: "One frame at a time.\n".repeat(240),
    hint: "The browser compresses separate chunks. Each frame starts with a two-byte length. Rattle checks its checksum before writing output.",
    coverage: "Rattle checks each accepted frame against the zlib specification, up to 64 KiB of output per frame. A loop invariant bounds the total across 16 frames. This is a framed protocol, not a single streaming DEFLATE member.",
    command: `node -e 'const data=require("node:zlib").deflateSync("hello");process.stdout.write(Buffer.concat([Buffer.from([0,data.length]),data]))' | curl -sS --data-binary @- $URL`,
  },
};
let catalog;
let selected;
let pending;
let scene;
let notebook;
const formatBytes = (size) => `${size.toLocaleString("en-US")} B`;
const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

function renderCode(text, start, panel = byId("source"), include = () => true) {
  panel.replaceChildren();
  const tokens =
    /(\/\/.*|\b(?:fn|use|pub|mod|let|mut|return|if|else|for|in|while|loop|match|break|const|type|as|ensures|requires|always|ghost)\b|\b(?:f64|i32|u8|u32|usize|bool|[A-Z]\w*)\b|\b\d+(?:\.\d+)?\b|\b\w+(?=\())/g;
  let first;
  for (const [index, line] of text.split("\n").entries()) {
    if (!include(line)) continue;
    const row = document.createElement("span");
    row.className = "line";
    if (line.startsWith("fn ")) row.classList.add("function");
    row.dataset.line = index + 1;
    if (start && line.startsWith(start)) first = row;
    let cursor = 0;
    for (const match of line.matchAll(tokens)) {
      const word = match[0];
      row.append(line.slice(cursor, match.index));
      const span = document.createElement("span");
      span.className = word.startsWith("//")
        ? "comment"
        : /^\d/.test(word)
          ? "number"
          : /^(?:f64|i32|u8|u32|usize|bool|[A-Z])/.test(word)
            ? "type"
            : line[match.index + word.length] === "("
              ? "func"
              : "keyword";
      span.textContent = word;
      row.append(span);
      cursor = match.index + word.length;
    }
    row.append(line.slice(cursor));
    panel.append(row);
  }
  panel.scrollLeft = 0;
  panel.scrollTop = first ? first.offsetTop - panel.firstChild.offsetTop : 0;
}

async function post(name, body, signal) {
  const start = performance.now();
  const response = await fetch(`/api/${name}`, { method: "POST", body, signal });
  if (!response.ok) throw new Error(await response.text());
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    bytes,
    ms: Math.round(performance.now() - start),
    writes: response.headers.get("X-Rattle-Writes"),
    io: response.headers.get("X-Rattle-IO"),
    calls: response.headers.get("X-Rattle-Calls"),
    exit: response.headers.get("X-Rattle-Exit"),
  };
}

function firstLine(body, signal) {
  const start = performance.now();
  const eof = !body.includes(10);
  const endpoint = new URL("/api/stream/head", location.href);
  endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint);
    socket.binaryType = "arraybuffer";
    const cancel = () => socket.close();
    signal.addEventListener("abort", cancel, { once: true });
    socket.onopen = () => {
      if (body.length) socket.send(body);
      if (eof) socket.send("");
    };
    socket.onmessage = ({ data }) => resolve({
      bytes: new Uint8Array(data), ms: Math.round(performance.now() - start),
      io: eof ? "WebSocket · EOF" : "WebSocket · before EOF",
    });
    socket.onclose = ({ reason }) => {
      signal.removeEventListener("abort", cancel);
      reject(new Error(reason || "No WebSocket reply. Retry or use the HTTP example below."));
    };
  });
}

async function run() {
  if (scene) return scene.render();
  pending?.abort();
  pending = new AbortController();
  const signal = pending.signal;
  const name = selected;
  byId("run").disabled = true;
  byId("state").className = "";
  byId("state").textContent = "Running…";
  byId("measurement").textContent = "";
  byId("output").textContent = "";
  try {
    let body = encoder.encode(byId("input").value);
    if (body.length > 65536) throw new Error("Enter at most 65,536 bytes.");
    if (name === "inflate") {
      const stream = new Blob([body]).stream().pipeThrough(new CompressionStream("deflate"));
      body = new Uint8Array(await new Response(stream).arrayBuffer());
      if (body.length > 256) throw new Error("Compressed input exceeds 256 bytes. Shorten the text.");
    }
    if (name === "frames") {
      const parts = [];
      for (let offset = 0; offset < Math.max(1, body.length); offset += 4096) {
        const member = new Blob([body.slice(offset, offset + 4096)]).stream().pipeThrough(new CompressionStream("deflate"));
        const compressed = new Uint8Array(await new Response(member).arrayBuffer());
        if (compressed.length > 4096) throw new Error("This chunk exceeds 4 KiB after compression. Try shorter text.");
        parts.push(Uint8Array.of(compressed.length >> 8, compressed.length & 255), compressed);
      }
      body = new Uint8Array(await new Blob(parts).arrayBuffer());
    }
    const fault = name === "durable" && byId("fail-sync").checked;
    const endpoint = (examples[name].endpoint ?? name) + (fault ? "?fault=sync" : "");
    const { bytes, ms, writes, io, calls, exit } = name === "head"
      ? await firstLine(body, signal) : await post(endpoint, body, signal);
    if (signal.aborted) return;
    if (name === "durable") {
      const intact = bytes.length === body.length && bytes.every((byte, index) => byte === body[index]);
      const zeros = bytes.length === 4096 && bytes.every((byte) => byte === 0);
      if (fault ? !intact || exit !== "1" : !zeros || exit !== "0") throw new Error("Unexpected file contents. Run again to check the trace.");
      const summary = fault ? `Sync failed. Original file intact:\n${decoder.decode(bytes)}` : "Replaced out with 4,096 zero bytes.";
      byId("output").textContent = `${summary}\n\n${calls.split(",").join(" → ")}`;
      byId("dimensions").textContent = `Exit ${exit} · ${formatBytes(body.length)} → ${formatBytes(bytes.length)}`;
    } else {
      byId("output").textContent = name === "adler32" ? "0x" + hex(bytes) : decoder.decode(bytes);
      byId("dimensions").textContent = `${formatBytes(body.length)} in → ${formatBytes(bytes.length)} out`;
    }
    byId("network").classList.add("live");
    byId("network").textContent = "Worker online";
    byId("state").textContent = `✓ ${name === "head" ? "101 WS" : "200 OK"} · ${ms} ms`;
    byId("measurement").textContent =
      `${formatBytes(bytes.length)} · ${io ?? `${writes} write${writes === "1" ? "" : "s"}`}`;
  } catch (error) {
    if (signal.aborted) return;
    byId("state").className = "error";
    byId("state").textContent = error.message;
    byId("network").textContent = "Check input or connection";
    byId("network").classList.remove("live");
  } finally {
    if (!signal.aborted) byId("run").disabled = false;
  }
}

// Select whole functions from the same source the guest is built from.
// Preserve original line numbers so readers can find them in the full file.
function renderServer(panel, full = false) {
  let inside = false;
  if (full) return renderCode(catalog.source.server, null, panel);
  renderCode(catalog.source.server, null, panel, line => {
    if (/^fn (update|notify)\(/.test(line)) inside = true;
    if (!inside) return false;
    if (line === "}") inside = false;
    return true;
  });
}

const menu = byId("menu");
menu.onclick = () => menu.setAttribute("aria-expanded", String(menu.getAttribute("aria-expanded") !== "true"));
byId("navigation").onclick = () => menu.setAttribute("aria-expanded", "false");

let room;
function route() {
  room?.dispose();
  room = null;
  menu.setAttribute("aria-expanded", "false");
  pending?.abort();
  scene?.dispose();
  scene = null;
  notebook?.dispose();
  notebook = null;
  const hash = location.hash.slice(1);
  const section = !hash || hash === "server" || hash.startsWith("server/") ? "server" : /^editions(?:\/|$)/.test(hash) ? "editions" : ["proof", "benchmarks", "compatibility"].includes(hash) ? hash : "playground";
  for (const [id, tab] of [
    ["server", "tcp-link"],
    ["playground", "play"],
    ["editions", "notes"],
    ["proof", "proofs"],
    ["benchmarks", "results"],
    ["compatibility", "suite"],
  ]) {
    byId(id).hidden = id !== section;
    byId(tab).classList.toggle("active", id === section);
  }
  if (section !== "playground") {
    if (section === "server") room = mountServer(renderServer, hash);
    if (section === "editions") notebook = mountEditions();
    window.scrollTo(0, 0);
    return;
  }
  selected = Object.hasOwn(examples, hash) ? hash : "scene";
  const program = examples[selected];
  const image = selected === "scene";
  for (const link of document.querySelectorAll(".tabs a")) {
    const active = link.hash === `#${selected}`;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  byId("play").href = `#${selected}`;
  byId("picture").hidden = byId("sun").hidden = byId("tools").hidden = byId("renderer").hidden = !image;
  byId("console").hidden = byId("hint").hidden = byId("run").hidden = image;
  byId("input").value = program.sample || "";
  byId("input-label").textContent = selected === "durable" ? "Original file · out" : "Input";
  byId("fault").hidden = selected !== "durable";
  byId("fail-sync").checked = false;
  byId("file").textContent = program.file.split("/").slice(-2).join("/");
  byId("view").href = repo + program.file;
  byId("size").textContent = `${formatBytes(catalog.programs[selected].bytes)} module`;
  byId("hint").textContent = program.hint || "";
  byId("coverage").textContent = program.coverage;
  byId("output-title").hidden = image;
  byId("output-title").textContent = program.title;
  byId("dimensions").textContent = "";
  const command = program.command.replace("$URL", `${location.origin}/api/${program.endpoint ?? selected}`);
  byId("command").textContent = command;
  renderCode(catalog.source[selected], program.start);
  if (image) scene = mountScene(command);
  else run();
}

function mutation(broken) {
  byId("correct").setAttribute("aria-pressed", String(!broken));
  byId("broken").setAttribute("aria-pressed", String(broken));
  byId("mutation").textContent = `const OUTPUT: u32 = ${broken ? 0 : 1};`;
  byId("verdict").className = broken ? "bad" : "";
  byId("verdict").textContent = broken ? "✕ Proof rejected" : "✓ Proof accepted";
  byId("explanation").textContent = broken
    ? "The proof describes Writes 1, but the program now does Writes 0. No Wasm module was emitted."
    : "The proof matches stdout. The build exports the checked MIR for the Wasm backend.";
  byId("diagnostic").textContent = broken
    ? catalog.diagnostics.join("\n")
    : `cat.wasm · ${formatBytes(catalog.programs.cat.bytes)}\nMIR SHA-256\n${catalog.programs.cat.mir}`;
}

function matrix() {
  for (const [name, info] of Object.entries(catalog.programs)) {
    const row = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `${examples[name].title} · ${formatBytes(info.bytes)} · ✓ native match`;
    const hashes = document.createElement("pre");
    hashes.textContent = `MIR    ${info.mir}\nWasm   ${info.sha256}`;
    const description = document.createElement("p");
    description.textContent = examples[name].coverage;
    const link = document.createElement("a");
    link.href = `#${name}`;
    link.textContent = "Run this program →";
    row.append(summary, hashes, description, link);
    byId("matrix").append(row);
  }
}

const reasons = {
  assembly: ["x86 assembly", "Rattle can run the machine code on Linux, but cannot include it in the checked MIR file that feeds the Wasm backend."],
  linux: ["Linux system calls", "These fixtures use Linux signals, socket options or process and device APIs outside the Worker host."],
  panic: ["Expected panic", "The upstream test expects a panic. A Linux signal and a Wasm trap count as stops, even when both are intentional."],
  proofs: ["Missing proofs", "These examples leave proof obligations open. The checker stops before Wasm generation."],
  foreign: ["External C code", "This program calls C functions that the Rattle library build cannot link."],
  float: ["Floating point", "The backend cannot translate a floating-point operation in this program."],
  order: ["Output order", "Two threads print without a lock. The comparison requires the same byte order as the Linux run."],
  other: ["Other stops", "See the table for the first failure in each program."],
};

function reason({ program, detail, result }) {
  if (result === "match") return null;
  if (detail.includes("machine code")) return "assembly";
  if (detail.includes("goals that proofs/")) return "proofs";
  if (detail.startsWith("Linux-specific")) return "linux";
  if (detail.startsWith("Expected panic")) return "panic";
  if (detail.startsWith("Foreign dependency")) return "foreign";
  if (detail.includes("unsupported floating point")) return "float";
  if (program === "programs/printers" && detail.includes("output differs")) return "order";
  return "other";
}

async function compatibility() {
  const rows = await (await fetch("/api/compatibility")).json();
  const labels = { match: "Match", different: "Mismatch", runtime: "Exit / trap", host: "Missing host calls", emit: "Wasm build", check: "MIR check", excluded: "Excluded" };
  const passed = rows.filter((row) => row.result === "match").length;
  const built = rows.filter((row) => row.bytes).length;
  byId("totals").textContent = `Node: ${passed} matches · ${built} Wasm builds · ${rows.length} programs`;
  const live = new Map();
  const differences = byId("differences");
  const state = byId("replay-state");
  const replay = byId("replay");
  const filter = byId("outcome");
  const query = byId("find");
  filter.add(new Option("All Node results", ""));
  for (const [key, label] of Object.entries(labels)) {
    const count = rows.filter((row) => row.result === key).length;
    if (!count) continue;
    filter.add(new Option(`${label} (${count})`, key));
    const segment = document.createElement("span");
    segment.className = key;
    segment.title = `${count} · ${label}`;
    segment.style.flexGrow = count;
    byId("distribution").append(segment);
  }
  const causes = byId("causes");
  const counts = new Map();
  for (const row of rows) {
    const key = reason(row);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size) {
    causes.hidden = false;
    causes.querySelector("summary").textContent = `Why ${rows.length - passed} programs didn’t match`;
    const group = document.createElement("optgroup");
    group.label = "Reason";
    filter.append(group);
    for (const [key, count] of [...counts].sort((a, b) => b[1] - a[1])) {
      const [title, description] = reasons[key];
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.value = key;
      button.textContent = `${title} (${count})`;
      group.append(new Option(button.textContent, key));
      button.onclick = () => {
        filter.value = filter.value === key ? "" : key;
        query.value = "";
        differences.checked = false;
        render();
      };
      item.append(button, description);
      causes.querySelector("ul").append(item);
    }
  }
  function render() {
    for (const button of causes.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.value === filter.value));
    }
    const body = byId("program-list");
    body.replaceChildren();
    for (const { program, result, bytes, detail } of rows) {
      if (filter.value && filter.value !== result && filter.value !== reason({ program, result, detail })) continue;
      if (!program.includes(query.value.toLowerCase().trim())) continue;
      const worker = live.get(program);
      if (differences.checked && (!worker || worker.result === result)) continue;
      const row = body.insertRow();
      const link = document.createElement("a");
      link.textContent = program;
      link.href = `https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/tests/${program}`;
      row.insertCell().append(link);
      const badge = row.insertCell();
      badge.textContent = labels[result];
      badge.className = result;
      const current = row.insertCell();
      current.textContent = worker ? labels[worker.result] : bytes ? "Not run" : "—";
      current.className = worker?.result ?? "excluded";
      row.insertCell().textContent = bytes ? formatBytes(bytes) : "—";
      row.insertCell().textContent = worker && worker.result !== "match" ? `${detail} · Workers: ${worker.detail}` : detail;
    }
    byId("shown").textContent = `${body.rows.length} of ${rows.length}`;
  }
  filter.onchange = query.oninput = differences.onchange = render;
  replay.disabled = false;
  replay.onclick = async () => {
    replay.disabled = true;
    differences.checked = false;
    differences.disabled = true;
    live.clear();
    render();
    let start = 0;
    let matches = 0;
    state.textContent = `Starting ${built} programs…`;
    try {
      do {
        const response = await fetch(`/api/compatibility/workers?start=${start}`, { method: "POST", signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error();
        const batch = await response.json();
        for (const row of batch.rows) {
          live.set(row.program, row);
          if (row.result === "match") matches++;
        }
        start = batch.next;
        state.textContent = `Workers · ${batch.colo} · ${live.size} of ${batch.total} run · ${matches} match Linux`;
        render();
      } while (start !== null);
      const changed = rows.filter(row => live.has(row.program) && live.get(row.program).result !== row.result).length;
      state.textContent += ` · ${changed} differ from Node`;
    } catch {
      state.textContent = `Stopped after ${live.size} runs. Retry to get a complete report.`;
    } finally {
      replay.disabled = false;
      differences.disabled = !live.size;
    }
  };
  render();
}

const engines = { rattle: "Rattle → Wasm", rust: "Rust → Wasm", js: "JavaScript", emscripten: "Rust + Emscripten", "rattle-emscripten": "Rattle + libc" };
function results() {
  const { rows, date, count, region } = catalog.benchmarks;
  const panel = byId("numbers");
  if (!rows || catalog.benchmarks.module !== catalog.programs.adler32.sha256) {
    panel.textContent = "Run the live comparison below.";
    return;
  }
  const table = document.createElement("table");
  const header = table.createTHead().insertRow();
  for (const label of [
    "Implementation",
    "CPU p50",
    "CPU p95",
    "Round trip p50",
    "Round trip p95",
    "Linear memory",
    "Code size",
  ]) {
    const cell = document.createElement("th");
    cell.textContent = label;
    header.append(cell);
  }
  const body = table.createTBody();
  for (const [id, stats] of Object.entries(rows)) {
    const row = body.insertRow();
    for (const value of [
      engines[id],
      `${stats.cpu50} ms`,
      `${stats.cpu95} ms`,
      `${stats.p50} ms`,
      `${stats.p95} ms`,
      stats.memory ? formatBytes(stats.memory) : "N/A",
      formatBytes(stats.size),
    ]) {
      row.insertCell().textContent = value;
    }
  }
  const note = document.createElement("p");
  note.textContent = `${date} UTC · ${region} · ${count} requests per implementation. CPU uses whole milliseconds; 0 ms doesn’t mean zero work. Memory counts Wasm capacity, not peak RAM. Size counts modules or JS source without the HTTP wrapper. Rust → Wasm exposes a direct function. Rattle + libc uses a second module for Emscripten I/O.`;
  panel.append(table, note);
}

async function race() {
  byId("race").disabled = true;
  const output = byId("race-output");
  output.textContent = "Comparing checksums…";
  try {
    const body = crypto.getRandomValues(new Uint8Array(65536));
    const responses = await Promise.all(Object.keys(engines).map((name) => post(`adler32/${name}`, body)));
    if (!responses.every((result) => hex(result.bytes) === hex(responses[0].bytes)))
      throw new Error("Checksum mismatch.");
    output.textContent =
      "✓ All five returned 0x" +
      hex(responses[0].bytes) +
      "\n" +
      responses
        .map((result, index) => `${Object.values(engines)[index].padEnd(18)} ${result.ms} ms`)
        .join("\n");
  } catch (error) {
    output.textContent = error.message;
  } finally {
    byId("race").disabled = false;
  }
}

try {
  catalog = await (await fetch("/api/build")).json();
  byId("run").onclick = run;
  byId("fail-sync").onchange = run;
  byId("input").oninput = () => {
    pending?.abort();
    byId("run").disabled = false;
    byId("state").textContent = "Input changed · Run to update";
    byId("state").className = "";
    byId("output").textContent = "";
    byId("measurement").textContent = "";
    byId("dimensions").textContent = formatBytes(encoder.encode(byId("input").value).length);
  };
  byId("correct").onclick = () => mutation(false);
  byId("broken").onclick = () => mutation(true);
  byId("race").onclick = race;
  byId("check-network").onclick = async () => {
    const state = byId("network-state");
    byId("check-network").disabled = true;
    state.textContent = "Waiting for the echo…";
    try {
      const response = await fetch("/api/network", { method: "POST", signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error();
      const { received, calls } = await response.json();
      state.textContent = `✓ Echoed ${JSON.stringify(received)} · ${calls.join(" → ")}`;
    } catch {
      state.textContent = "No echo from the TCP service. Try the greeting again.";
    } finally {
      byId("check-network").disabled = false;
    }
  };
  byId("check-host").onclick = async () => {
    const state = byId("host-state");
    byId("check-host").disabled = true;
    state.textContent = "Checking the live Worker…";
    try {
      const response = await fetch("/api/conformance", { method: "POST", signal: AbortSignal.timeout(10000) });
      const { checks, ok } = await response.json();
      state.textContent = ok ? `✓ ${Object.keys(checks).length} checks passed · streams, files and sync failures`
        : `Failed: ${Object.keys(checks).filter((name) => !checks[name]).join(", ")}`;
    } catch {
      state.textContent = "The Worker didn’t return a report. Retry the checks.";
    } finally {
      byId("check-host").disabled = false;
    }
  };
  byId("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(byId("output").textContent);
      byId("copy").textContent = "Copied";
    } catch {
      byId("copy").textContent = "Select text to copy";
    }
    setTimeout(() => {
      byId("copy").textContent = "Copy";
    }, 1600);
  };
  window.addEventListener("hashchange", route);
  window.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !byId("playground").hidden) run();
  });
  matrix();
  void compatibility().catch(() => { byId("totals").textContent = "Could not load the suite. Reload to retry."; });
  mutation(false);
  results();
  route();
} catch {
  byId("failure").hidden = false;
  byId("failure").textContent = "Could not load the build report. Reload to reconnect to the Worker.";
}
