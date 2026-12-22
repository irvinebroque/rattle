import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fingerprint } from "./fixture.mjs";

const cases = [["maximum"]];
const integers = [0, 1, 2, 42, 65535, 65536, 0x7fffffff, 0x80000000, 0x80000001, 0xfffffffe, 0xffffffff];
for (const left of integers) {
  for (const right of integers) {
    cases.push(["add", left, right], ["gcd", left, right], ["lesser", left | 0, right | 0]);
  }
}
for (let count = 0; count <= 128; count++) cases.push(["fib", count]);
const wide = [0n, 1n, 2n, 1n << 32n, (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n];
for (const left of wide) {
  cases.push(["offset", BigInt.asIntN(64, left)]);
  for (const right of wide) cases.push(["mul64", left, right]);
}
const names = [...new Set(cases.map(([name]) => name))];

function build(out, ...options) {
  const result = spawnSync("../../../bin/rattle", [
    "build", "--target", "wasm32-unknown-unknown", "--out-dir", out, ...options, "programs/math",
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

function compare(stage) {
  const out = `${stage}/out`;
  mkdirSync(out);
  const buildResult = build(out, "--native", "--backend", "both", ...names.flatMap(name => ["--export", name]));
  assert.equal(buildResult.status, 0, buildResult.stderr);
  const native = spawnSync("bash", [
    "scripts/container.sh", stage, "-c", 'exec /out/math.native "$@"', "math", ...cases.flat().map(String),
  ], { encoding: "utf8", timeout: 30000 });
  if (native.error) throw native.error;
  assert.equal(native.status, 0, native.stderr);
  const expected = native.stdout.trimEnd().split("\n");
  assert.equal(expected.length, cases.length);
  const engines = [];
  for (const [backend, filename] of [["llvm", "math.wasm"], ["direct", "math.direct.wasm"]]) {
    const bytes = readFileSync(`${out}/${filename}`);
    const module = new WebAssembly.Module(bytes);
    assert.deepEqual(WebAssembly.Module.imports(module), []);
    const functions = new WebAssembly.Instance(module).exports;
    assert.deepEqual(Object.keys(functions).filter(name => name !== "memory").sort(), [...names].sort());
    const actual = cases.map(([name, ...args], index) => {
      const raw = functions[name](...args);
      const result = name === "mul64" ? BigInt.asUintN(64, raw)
        : ["add", "gcd", "fib", "maximum"].includes(name) ? raw >>> 0 : raw;
      assert.equal(String(result), expected[index], `${backend} ${name}(${args})`);
      return result;
    });
    assert.equal(fingerprint(actual.join("\n") + "\n", "", {}), fingerprint(native.stdout, "", {}));
    engines.push({ backend, bytes: bytes.length, functions, samples: [] });
  }
  console.log(`${cases.length} calls across ${names.length} exports matched Linux on both backends.`);
  benchmark(engines);
}

function benchmark(engines) {
  const iterations = 100000;
  for (let trial = 0; trial < 12; trial++) {
    const checksums = [];
    for (const engine of engines.reverse()) {
      const { add, gcd, fib } = engine.functions;
      let sum = 0;
      const start = performance.now();
      for (let index = 0; index < iterations; index++) {
        sum = add(sum, gcd(index, 65537) ^ fib(index & 63));
      }
      const elapsed = performance.now() - start;
      if (trial >= 3) engine.samples.push(elapsed);
      checksums.push(sum);
    }
    assert.equal(checksums[0], checksums[1]);
  }
  for (const { backend, bytes, samples } of engines) {
    const median = samples.sort((left, right) => left - right)[4];
    console.log(`${backend}: ${bytes} bytes; median ${median.toFixed(2)} ms per ${iterations} add/gcd/fib iterations`);
  }
}

mkdirSync(".tools", { recursive: true });
const stage = mkdtempSync(resolve(".tools/exports."));
try {
  for (const [name, backend, message] of [
    ["quotient", "llvm", /quotient-requires/],
    ["flag", "llvm", /unsupported Wasm export type/],
    ["hidden", "direct", /nothing named `hidden` is in scope/],
    ["saturate", "both", /unsupported direct Wasm operation/],
  ]) {
    const result = build(stage, "--backend", backend, "--export", name);
    assert.notEqual(result.status, 0, `${name} should be rejected`);
    assert.match(result.stderr, message);
    for (const suffix of [".wasm", ".direct.wasm", ".mir"]) assert.ok(!existsSync(`${stage}/math${suffix}`));
    console.log(`Rejected ${name} before publishing any output.`);
  }
  compare(stage);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
