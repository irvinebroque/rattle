const byId = (id) => document.getElementById(id);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const repo = "https://github.com/irvinebroque/rattle/blob/main/rattle/";
const examples = {
  scene: {
    title: "Ray tracer",
    file: "examples/cloudflare_workers/programs/scene.rt",
    start: "fn sphere",
    coverage:
      "Rattle checks this single-threaded renderer for safety. It does not prove the image is physically correct. Native Linux and Wasm produce identical pixels for four light positions.",
    command: "printf '\\044' | curl -sS --data-binary @- $URL > frame.rgb",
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
    title: "First line",
    file: "tests/programs/head/src/main.rt",
    start: "fn head",
    sample: "First line, including the newline.\nSecond line stays here.\nSo does the third.",
    hint: "Returns bytes up to and including the first newline.",
    coverage:
      "If head exits successfully, it prints the first line of its input. If the line has no newline, the program must have reached the end of input.",
    command: `printf 'first\\nsecond\\n' | curl -sS --data-binary @- $URL`,
  },
  cat: {
    title: "Echo",
    file: "tests/programs/cat/src/main.rt",
    start: "fn copy",
    sample: "Hello from Rattle!",
    hint: "Echoes up to 65,536 input bytes through a 4 KiB buffer.",
    coverage:
      "On success, cat reaches the end of input and writes exactly the bytes it read to stdout. Rattle checks this at the MIR level, before the Wasm translation.",
    command: `printf 'Hello from Rattle!' | curl -sS --data-binary @- $URL`,
  },
};
let catalog;
let selected;
let pending;
const formatBytes = (size) => `${size.toLocaleString("en-US")} B`;
const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

function renderCode(text, start) {
  const panel = byId("source");
  panel.replaceChildren();
  const tokens =
    /(\/\/.*|\b(?:fn|use|pub|mod|let|mut|return|if|else|for|in|while|loop|match|break|const|type|as|ensures|requires|always|ghost)\b|\b(?:f64|i32|u8|u32|usize|bool|[A-Z]\w*)\b|\b\d+(?:\.\d+)?\b|\b\w+(?=\())/g;
  let first;
  for (const [index, line] of text.split("\n").entries()) {
    const row = document.createElement("span");
    row.className = "line";
    row.dataset.line = index + 1;
    if (line.startsWith(start)) first = row;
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
  };
}

async function run() {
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
    let body =
      name === "scene"
        ? Uint8Array.of(Number(byId("direction").value))
        : encoder.encode(byId("input").value);
    if (body.length > 65536) throw new Error("Enter at most 65,536 bytes.");
    if (name === "inflate") {
      const stream = new Blob([body]).stream().pipeThrough(new CompressionStream("deflate"));
      body = new Uint8Array(await new Response(stream).arrayBuffer());
      if (body.length > 256) throw new Error("Compressed input exceeds 256 bytes. Shorten the text.");
    }
    const { bytes, ms, writes } = await post(name, body, signal);
    if (signal.aborted) return;
    if (name === "scene") {
      const context = byId("frame").getContext("2d");
      const pixels = context.createImageData(160, 100);
      for (let pixel = 0; pixel < 16000; pixel++) {
        pixels.data[pixel * 4] = bytes[pixel * 3];
        pixels.data[pixel * 4 + 1] = bytes[pixel * 3 + 1];
        pixels.data[pixel * 4 + 2] = bytes[pixel * 3 + 2];
        pixels.data[pixel * 4 + 3] = 255;
      }
      context.putImageData(pixels, 0, 0);
    } else {
      byId("output").textContent = name === "adler32" ? "0x" + hex(bytes) : decoder.decode(bytes);
      byId("dimensions").textContent = `${formatBytes(body.length)} in → ${formatBytes(bytes.length)} out`;
    }
    byId("network").classList.add("live");
    byId("network").textContent = "Worker online";
    byId("state").textContent = `✓ 200 OK · ${ms} ms`;
    byId("measurement").textContent =
      `${formatBytes(bytes.length)} · ${writes} write${writes === "1" ? "" : "s"}`;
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

function route() {
  pending?.abort();
  const hash = location.hash.slice(1);
  const section = ["proof", "benchmarks"].includes(hash) ? hash : "playground";
  for (const [id, tab] of [
    ["playground", "play"],
    ["proof", "proofs"],
    ["benchmarks", "results"],
  ]) {
    byId(id).hidden = id !== section;
    byId(tab).classList.toggle("active", id === section);
  }
  if (section !== "playground") {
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
  byId("picture").hidden = byId("sun").hidden = !image;
  byId("console").hidden = byId("hint").hidden = image;
  byId("input").value = program.sample || "";
  byId("file").textContent = program.file.split("/").slice(-2).join("/");
  byId("view").href = repo + program.file;
  byId("size").textContent = `${formatBytes(catalog.programs[selected].bytes)} module`;
  byId("hint").textContent = program.hint || "";
  byId("coverage").textContent = program.coverage;
  byId("output-title").textContent = image ? "Render" : program.title;
  byId("dimensions").textContent = image ? "160 × 100 · RGB" : "";
  byId("command").textContent = program.command.replace("$URL", `${location.origin}/api/${selected}`);
  renderCode(catalog.source[selected], program.start);
  run();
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

const engines = { rattle: "Rattle → Wasm", rust: "Rust → Wasm", js: "JavaScript" };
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
  note.textContent = `${date} · ${region} · ${count} requests per implementation. Worker CPU times use whole milliseconds, so 0 ms doesn’t mean zero work. Linear memory measures Wasm capacity after execution, not peak RAM. Code size counts the raw Wasm file or JS function, excluding the HTTP wrapper. Rattle includes its I/O runtime; Rust exposes a direct function.`;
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
      "✓ All three returned 0x" +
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
  byId("direction").onchange = run;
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
  mutation(false);
  results();
  route();
} catch {
  byId("failure").hidden = false;
  byId("failure").textContent = "Could not load the build report. Reload to reconnect to the Worker.";
}
