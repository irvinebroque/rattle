import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { checksum } from "../src/baseline.js";

function cf(...args) {
  const result = execFileSync("cf", args, { encoding: "utf8", maxBuffer: 12 * 1024 * 1024 });
  return JSON.parse(result);
}

const worker = "rattle-wasm-echo";
const url = cf("workers", "get", worker).subdomain.url;
assert.equal(
  process.env.RATTLE_WORKER_URL,
  url,
  `Set RATTLE_WORKER_URL to the deployed workers.dev origin (${url}) to confirm the benchmark target.`,
);
const moduleHash = createHash("sha256").update(readFileSync("build/adler32.wasm")).digest("hex");
for (const delay of [0, 1000, 3000, 6000, 10000]) {
  await wait(delay);
  const response = await fetch(`${url}/api/build`, { redirect: "error", signal: AbortSignal.timeout(10000) });
  const { programs } = await response.json();
  if (programs.adler32.sha256 === moduleHash) break;
  if (delay === 10000) throw new Error("The live checksum module still differs. Deploy this build first.");
  console.log("Waiting for the current Wasm build to reach this location…");
}
const engines = ["rattle", "rust", "js", "emscripten", "rattle-emscripten"];
const count = 40;
const warmup = 3;
const start = Date.now() - 2000;
const samples = [];
const regions = new Set();
for (let round = 0; round < count + warmup; round++) {
  const payload = Uint8Array.from(
    { length: 65536 },
    (_, index) => (index * 37 + round * 193 + (index >> 9)) & 255,
  );
  const expected = checksum(payload);
  for (let slot = 0; slot < engines.length; slot++) {
    const name = engines[(round + slot) % engines.length];
    const before = performance.now();
    const response = await fetch(`${url}/api/adler32/${name}`, {
      method: "POST",
      body: payload,
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    const answer = await response.arrayBuffer();
    const ms = performance.now() - before;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Engine"), name);
    assert.equal(answer.byteLength, 4);
    assert.equal(new DataView(answer).getUint32(0), expected);
    const [ray, region] = response.headers.get("CF-Ray").split("-");
    const memory = Number(response.headers.get("X-Wasm-Memory"));
    if (round >= warmup) {
      samples.push({ name, ray, ms, memory });
      regions.add(region);
    }
    await wait(60);
  }
}

const end = Date.now();
const filters = [{ key: "$workers.scriptName", type: "string", operation: "eq", value: worker }];
let events;
for (const delay of [3000, 6000, 12000]) {
  await wait(delay);
  const query = cf(
    "o11y",
    "telemetry",
    "query",
    "--view",
    "events",
    "--query-id",
    "rattle-bench",
    "--timeframe-from",
    String(start),
    "--timeframe-to",
    String(end + 1500),
    "--parameters-filters",
    JSON.stringify(filters),
    "--limit",
    "1000",
  );
  events = new Map(
    query.events.events
      .filter((event) => event.$workers?.event?.response)
      .map((event) => [event.$metadata.rayId, event.$workers]),
  );
  if (samples.every((sample) => events.has(sample.ray))) break;
}
const versions = new Set();
for (const sample of samples) {
  const event = events.get(sample.ray);
  assert.ok(event, "Worker logs did not include all requests. Check sampling and retry.");
  assert.equal(event.outcome, "ok");
  assert.equal(event.event.response.status, 200);
  assert.ok(Number.isFinite(event.cpuTimeMs));
  sample.cpu = event.cpuTimeMs;
  versions.add(event.scriptVersion.id);
}
assert.equal(versions.size, 1, "The deployment changed during the run. Retry on one version.");
const rows = {};
for (const name of engines) {
  const data = samples.filter((row) => row.name === name);
  const percentile = (key, fraction) => {
    const sorted = data.map((row) => row[key]).sort((left, right) => left - right);
    return Number(sorted[Math.ceil(count * fraction) - 1].toFixed(1));
  };
  const files = {
    rattle: ["build/adler32.wasm"], rust: ["build/rust.wasm"], js: ["src/baseline.js"],
    emscripten: ["build/stdio.wasm"], "rattle-emscripten": ["build/adler32.wasm", "build/stdio.wasm"],
  }[name];
  rows[name] = {
    cpu50: percentile("cpu", 0.5),
    cpu95: percentile("cpu", 0.95),
    p50: percentile("ms", 0.5),
    p95: percentile("ms", 0.95),
    memory: Math.max(...data.map((sample) => sample.memory)) || null,
    size: files.reduce((total, file) => total + statSync(file).size, 0),
  };
}
const report = {
  module: moduleHash,
  date: new Date(end).toISOString().slice(0, 10),
  version: [...versions][0],
  region: [...regions].join(", "),
  count,
  warmup,
  rows,
};
console.table(rows);
console.log(`Matched ${samples.length} checksums and Worker invocations, ${report.region}.`);
writeFileSync("benchmarks.json", JSON.stringify(report, null, 2) + "\n");
