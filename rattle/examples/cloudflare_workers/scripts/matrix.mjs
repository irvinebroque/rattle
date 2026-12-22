import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { planCrates } from "./crates.mjs";
import { compareDirect } from "./compare-direct.mjs";
import { missing, runFiles } from "./platform.mjs";
import { checkSocket } from "./socket.mjs";
import { fingerprint, seed, snapshot } from "./fixture.mjs";

const libraries = new Set();
const sdk = Object.fromEntries(readFileSync("/project/.tools/sdk/toolchain/steps/layout", "utf8")
  .trim().split("\n").map(line => line.split("=")));
const fixtures = process.env.WORKER_FIXTURES === "1" ? [] : null;

if (process.argv[2] === "execute") {
  const module = new WebAssembly.Module(readFileSync("program.wasm"));
  const inputs = JSON.parse(process.argv[4]);
  const result = await runFiles(module, { stdin: readFileSync(0), files: seed(process.argv[3]), ...inputs });
  if (inputs.checkSocket) await checkSocket(module);
  process.stderr.write(result.stderr);
  process.stdout.write(result.output);
  writeFileSync("wasm-files.json", snapshot(result.files));
  process.exitCode = result.status;
} else {
  const rows = [];
  if (fixtures) mkdirSync("/out/suite");
  const selected = new Set(process.argv.slice(2));
  for (const suite of ["first_programs", "programs"]) {
    const root = `/rattle/tests/${suite}`;
    for (const file of readdirSync(root, { recursive: true }).sort()) {
      if (!file.match(/\/src\/main\.(rt|rs)$/)) continue;
      const path = dirname(dirname(file));
      if (selected.size && !selected.has(`${suite}/${path}`)) continue;
      if (!existsSync(`${root}/${file}`)) throw new Error(`Missing source for ${suite}/${path}. Check the read-only source mounts.`);
      const cwd = mkdtempSync("/tmp/probe-");
      try {
        const result = probe(`${root}/${path}`, cwd);
        const row = { program: `${suite}/${path}`, ...result };
        rows.push(row);
        console.log(row.program, row.result, row.detail || "");
        if (row.direct) console.log("  direct:", row.direct.result, row.direct.detail || "");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  }
  for (const name of selected) {
    if (!rows.some((row) => row.program === name)) throw new Error(`No upstream program named ${name}. Check the suite and path.`);
  }
  // Compare by program so a new match cannot hide a regression.
  const required = JSON.parse(readFileSync(new URL("./required-matches.json", import.meta.url)));
  const matched = new Set(rows.filter(row => row.result === "match").map(row => row.program));
  const regressions = required.filter(name => (!selected.size || selected.has(name)) && !matched.has(name));
  if (regressions.length) throw new Error(`Programs no longer matching Linux: ${regressions.join(", ")}`);
  if (process.env.COMPARE_DIRECT === "1") {
    const requiredDirect = ["programs/levels/claim", "programs/allowing/frugal"];
    const failed = rows.filter(row => (requiredDirect.includes(row.program) && row.direct?.result !== "match")
      || ["different", "runtime"].includes(row.direct?.result));
    if (failed.length) throw new Error(`Direct Wasm regressions: ${failed.map(row => row.program).join(", ")}`);
  }
  writeFileSync("/out/compatibility.json", JSON.stringify(rows, null, 2) + "\n");
  if (fixtures) writeFileSync("/out/suite/fixtures.json", JSON.stringify(fixtures, null, 2) + "\n");
}

function doubles(...values) {
  const bytes = Buffer.alloc(8 * values.length);
  values.forEach((value, i) => bytes.writeDoubleLE(value, 8 * i));
  return bytes;
}

function probe(dir, cwd) {
  const name = basename(dir);
  const build = existsSync(`${dir}/BUILD.bazel`) ? readFileSync(`${dir}/BUILD.bazel`, "utf8") : "";
  const blocked = (detail) => ({ result: "excluded", detail });
  if (dir.includes("/linux/") && name !== "exists") {
    return blocked("Linux-specific fixture");
  }
  const { crates, excluded } = planCrates(dir, build, "/rattle", sdk);
  if (excluded) return blocked(excluded);
  const fixture = (key) => build.match(new RegExp(`^\\s*${key} = "([^"]+)"`, "m"))?.[1];
  const input = fixture("input");
  const expected = fixture("output");
  // Reproduce the little-endian genrule for x² - 5x + 6 without executing Starlark or shell commands.
  const quadratic = dir.endsWith("/programs/quadratic/solve");
  if (input && !quadratic && !existsSync(`${dir}/${input}`)) return blocked("Generated input fixture");
  for (const crate of crates) {
    const library = crate.path !== dir;
    if (libraries.has(crate.path)) continue;
    const work = library ? dirname(crate.output) : cwd;
    if (library) mkdirSync(work, { recursive: true });
    const compile = spawnSync("bash", ["/project/scripts/compile.sh", library ? "library" : "1", basename(crate.path)], {
      cwd: work, timeout: 120000, killSignal: "SIGKILL", env: {
        ...process.env, MATRIX_CRATE: crate.path, MATRIX_CONST_EVAL: crate.constEval ? "1" : "0",
        MATRIX_DIRECT: crate.direct.join(" "), MATRIX_BELOW: crate.below.join(" "),
      },
    });
    if (compile.status === 0) {
      if (library) libraries.add(crate.path);
      continue;
    }
    const log = compile.stderr.toString();
    if (compile.error || compile.signal || !existsSync("/tmp/emit") && log.includes("Building the unproved")) {
      throw compile.error || new Error(log);
    }
    const stage = existsSync(`${cwd}/program.mir`) ? "emit" : "check";
    const detail = log.split("\n").find((line) => line.startsWith("  ") && line.includes("::") && line.includes(": "))?.trim()
      || log.split("\n").find((line) => /error:|Error:|unsupported/.test(line)) || "See compiler log";
    console.error(log.slice(-600));
    const context = library ? `${basename(crate.path)}: ` : "";
    return { result: stage, detail: context + detail.replaceAll(work, "").slice(0, 120) };
  }
  const wasm = readFileSync(`${cwd}/program.wasm`);
  const bytes = wasm.length;
  const module = new WebAssembly.Module(wasm);
  const unsupported = missing(module);
  if (unsupported.length) return { bytes, result: "host", detail: unsupported.join(", ") };
  const options = { cwd, timeout: 5000, killSignal: "SIGKILL", input: quadratic ? doubles(1, -5, 6) : input ? readFileSync(`${dir}/${input}`) : Buffer.alloc(0) };
  if (name === "save") options.input = Buffer.alloc(8193, 37);
  const original = new Set(readdirSync(cwd));
  for (const [path, data] of Object.entries(seed(name))) writeFileSync(`${cwd}/${path}`, data);
  const argumentList = build.match(/^\s*arguments = (\[[^\]]*\])/m)?.[1];
  const variableMap = build.match(/^\s*variables = (\{[^}]*\})/m)?.[1];
  const args = argumentList ? JSON.parse(argumentList.replace(/,\s*\]/, "]")) : [];
  if (dir.endsWith("/programs/cp/named")) args.push("in", "out");
  const variables = variableMap ? JSON.parse(variableMap.replace(/,\s*\}/, "}")) : {};
  const native = spawnSync("./program.verdict", args, { ...options, env: variables });
  const files = Object.fromEntries(readdirSync(cwd).filter((path) => !original.has(path))
    .map((path) => [path, readFileSync(`${cwd}/${path}`)]));
  if (fixtures) {
    if (native.error) throw native.error;
    const program = dir.slice("/rattle/tests/".length);
    const file = program.replaceAll("/", "__") + ".wasm";
    writeFileSync(`/out/suite/${file}`, wasm, { flag: "wx" });
    fixtures.push({ program, file, args, variables, stdin: options.input.toString("base64"),
      status: native.status, digest: native.signal ? null : fingerprint(native.stdout, native.stderr, files) });
  }
  const checkSocket = dir.endsWith("/programs/allowing/system");
  const actual = spawnSync(process.execPath, [import.meta.filename, "execute", name, JSON.stringify({ args, variables, checkSocket })], options);
  if (actual.error || native.error) return { bytes, result: "runtime", detail: actual.error?.code || native.error.code };
  const trapped = !existsSync(`${cwd}/wasm-files.json`);
  if (trapped || actual.signal || native.signal) {
    if (trapped) console.error(actual.stderr.toString().slice(-800));
    // A deliberate Linux panic is still a stop. A Wasm trap alone cannot
    // establish that the same instruction failed or the same text was printed.
    const panicTest = /\bstatus\s*=\s*PANICKED\b/.test(build) || dir.endsWith("/programs/reports");
    const prefix = panicTest && native.signal === "SIGILL" ? "Expected panic · " : "";
    return { bytes, result: "runtime", detail: `${prefix}Linux ${native.signal || native.status}, Wasm ${actual.signal || (trapped ? "trap" : actual.status)}` };
  }
  const fixtureMatches = quadratic ? doubles(3).equals(native.stdout) : !expected || (existsSync(`${dir}/${expected}`) && readFileSync(`${dir}/${expected}`).equals(native.stdout));
  const sameOutput = actual.stdout.equals(native.stdout) && actual.stderr.equals(native.stderr);
  const sameFiles = snapshot(files) === readFileSync(`${cwd}/wasm-files.json`, "utf8");
  const matches = native.status === actual.status && sameOutput && fixtureMatches && sameFiles;
  const message = !fixtureMatches ? "fixture differs" : !sameOutput ? "output differs" : !sameFiles ? "files differ" :
    files.out ? `${files.out.length} B out` : `${actual.stdout.length} B stdout`;
  const row = { bytes, result: matches ? "match" : "different", detail: `Linux ${native.status}, Wasm ${actual.status} · ${message}` };
  if (matches && process.env.COMPARE_DIRECT === "1") row.direct = compareDirect(cwd, native, files);
  return row;
}
