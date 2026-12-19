import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { run } from "../src/runtime.ts";
import { copy } from "../src/files.ts";

if (process.argv[2] === "execute") {
  const module = new WebAssembly.Module(readFileSync("program.wasm"));
  const stderr = (bytes) => process.stderr.write(bytes);
  const inputs = process.argv[4] ? JSON.parse(process.argv[4]) : { args: [], variables: {} };
  const result = process.argv[3] === "cp" ? copy(module, readFileSync("in"))
    : run(module, readFileSync(0), 1024 * 1024, undefined, stderr, (exports) => initialize(exports, inputs));
  if (result.output) process.stdout.write(result.output);
  process.exitCode = result.status;
} else {
  const rows = [];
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
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  }
  for (const name of selected) {
    if (!rows.some((row) => row.program === name)) throw new Error(`No upstream program named ${name}. Check the suite and path.`);
  }
  for (const name of [
    "programs/head", "programs/cat", "programs/cat/vectored", "programs/allowing/logs",
    "programs/cp", "programs/inputs/echo", "programs/inputs/variable", "first_programs/bank",
    "first_programs/generic_search_tree",
  ]) {
    if (selected.size && !selected.has(name)) continue;
    if (!rows.some((row) => row.program === name && row.result === "match")) {
      throw new Error(`${name} no longer matches Linux. Inspect the matrix log.`);
    }
  }
  writeFileSync("/out/compatibility.json", JSON.stringify(rows, null, 2) + "\n");
}

function initialize(exports, { args, variables }) {
  if (!exports.rattle_inputs) return;
  const argv = ["./program.verdict", ...args];
  const envp = Object.entries(variables).map(([key, value]) => `${key}=${value}`);
  const texts = [...argv, ...envp].map((value) => Buffer.from(value + "\0"));
  const bytes = texts.reduce((sum, text) => sum + text.length, 0);
  const aligned = Math.ceil(bytes / 8) * 8;
  const size = aligned + 8 * (texts.length + 2);
  const base = Number(exports.rattle_map(BigInt(size)));
  if (!base) throw new Error("Could not map program inputs");
  const memory = Buffer.from(exports.memory.buffer);
  const pointers = base + aligned;
  const environment = pointers + (argv.length + 1) * 8;
  let cursor = base;
  let argsEnd = base;
  memory.fill(0, pointers, base + size);
  for (const [index, text] of texts.entries()) {
    const slot = pointers + (index + Number(index >= argv.length)) * 8;
    memory.writeBigUInt64LE(BigInt(cursor), slot);
    cursor += text.copy(memory, cursor);
    if (index < argv.length) argsEnd = cursor;
  }
  const bounds = [base, argsEnd, cursor, pointers, environment, base + size];
  bounds.forEach((address, index) => memory.writeBigUInt64LE(BigInt(address), exports.rattle_inputs.value + index * 8));
}

function probe(dir, cwd) {
  const name = basename(dir);
  const build = existsSync(`${dir}/BUILD.bazel`) ? readFileSync(`${dir}/BUILD.bazel`, "utf8") : "";
  const blocked = (detail) => ({ result: "excluded", detail });
  if (/deps\s*=\s*\[[^\]]*"(?:\/\/tests\/|:)/.test(build)) {
    return blocked("Additional Bazel targets");
  }
  if (dir.includes("/linux/") || name === "endless") return blocked("OS-specific or nonterminating fixture");
  const fixture = (key) => build.match(new RegExp(`^\\s*${key} = "([^"]+)"`, "m"))?.[1];
  const input = fixture("input");
  if (input && !existsSync(`${dir}/${input}`)) return blocked("Generated input fixture");
  const compile = spawnSync("bash", ["/project/scripts/compile.sh", "1", name], {
    cwd, timeout: 120000, killSignal: "SIGKILL", env: { ...process.env, MATRIX_CRATE: dir },
  });
  if (compile.status !== 0) {
    const log = compile.stderr.toString();
    if (compile.error || compile.signal || !existsSync("/tmp/emit") && log.includes("Building the unproved")) {
      throw compile.error || new Error(log);
    }
    const stage = existsSync(`${cwd}/program.mir`) ? "emit" : "check";
    const detail = log.split("\n").find((line) => line.startsWith("  ") && line.includes("::") && line.includes(": "))?.trim()
      || log.split("\n").find((line) => /error:|Error:|unsupported/.test(line)) || "See compiler log";
    console.error(log.slice(-600));
    return { result: stage, detail: detail.replaceAll(cwd, "").slice(0, 120) };
  }
  const wasm = readFileSync(`${cwd}/program.wasm`);
  const bytes = wasm.length;
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasm))
    .filter((entry) => entry.module === "sys" && !["read", "write", "readv", "writev", "report"].includes(entry.name))
    .map((entry) => entry.name).sort();
  if (imports.length && name !== "cp") return { bytes, result: "host", detail: imports.join(", ") };
  const options = { cwd, timeout: 5000, killSignal: "SIGKILL", input: input ? readFileSync(`${dir}/${input}`) : Buffer.alloc(0) };
  if (name === "cp") writeFileSync(`${cwd}/in`, Buffer.alloc(8193, 42));
  const argumentList = build.match(/^\s*arguments = (\[[^\]]*\])/m)?.[1];
  const variableMap = build.match(/^\s*variables = (\{[^}]*\})/m)?.[1];
  const args = argumentList ? JSON.parse(argumentList.replace(/,\s*\]/, "]")) : [];
  const variables = variableMap ? JSON.parse(variableMap.replace(/,\s*\}/, "}")) : {};
  const native = spawnSync("./program.verdict", args, { ...options, env: variables });
  if (name === "cp" && native.status === 0) native.stdout = readFileSync(`${cwd}/out`);
  const actual = spawnSync(process.execPath, [import.meta.filename, "execute", name, JSON.stringify({ args, variables })], options);
  if (actual.error || native.error) return { bytes, result: "runtime", detail: actual.error?.code || native.error.code };
  const trapped = actual.stderr.includes("/project/src/runtime.ts:") || actual.stderr.includes("RuntimeError:");
  if (trapped || actual.signal || native.signal) {
    return { bytes, result: "runtime", detail: `Linux ${native.signal || native.status}, Wasm ${actual.signal || (trapped ? "trap" : actual.status)}` };
  }
  const expected = fixture("output");
  const fixtureMatches = !expected || (existsSync(`${dir}/${expected}`) && readFileSync(`${dir}/${expected}`).equals(native.stdout));
  const sameOutput = actual.stdout.equals(native.stdout) && actual.stderr.equals(native.stderr);
  const matches = native.status === actual.status && sameOutput && fixtureMatches;
  const message = !fixtureMatches ? "fixture differs" : !sameOutput ? "output differs" : name === "cp" ? "file bytes" : "stdout";
  return { bytes, result: matches ? "match" : "different", detail: `Linux ${native.status}, Wasm ${actual.status} · ${actual.stdout.length} B ${message}` };
}
