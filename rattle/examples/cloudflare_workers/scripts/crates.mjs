import { readFileSync } from "node:fs";
import { basename } from "node:path";

// Only the static crate labels used by the upstream suites. Never execute a
// BUILD file or treat a foreign dependency as a Rattle library.
export function planCrates(dir, build, root, sdk) {
  const crates = new Map();
  const visiting = new Set();
  function visit(path, source) {
    if (crates.has(path)) return crates.get(path);
    if (visiting.has(path)) throw new Error(`Cyclic crate dependency at ${path}`);
    visiting.add(path);

    const rule = source.replace(/#.*$/gm, "").match(/\b(?:program_test|rattle_binary|rattle_library)\s*\(([^)]*)\)/)?.[1] ?? "";
    if (/\b(?:cc|rust)_deps\s*=\s*\[\s*"/.test(rule)) return { excluded: `Foreign dependency in ${basename(path)}` };
    if (/\bdeps\s*=\s*(?!\s*\[)/.test(rule)) return { excluded: "Computed Bazel dependencies" };
    const labels = rule.match(/\bdeps\s*=\s*\[([^\]]*)\]/)?.[1] ?? "";
    const direct = [];
    const below = new Set();
    for (const token of labels.split(",").map(x => x.trim()).filter(Boolean)) {
      const label = token.match(/^"\/\/(library\/\w+|tests\/(?:\w+\/)*\w+)"$/)?.[1];
      if (!label) return { excluded: `Unsupported Bazel target ${token}` };
      let prefix;
      if (label.startsWith("library/")) {
        // The SDK templates already include these direct dependencies.
        if (sdk.DEPS.split(",").includes(basename(label))) continue;
        prefix = `${sdk.BIN}/${label}/${basename(label)}`;
      } else {
        const child = `${root}/${label}`;
        const dep = visit(child, readFileSync(`${child}/BUILD.bazel`, "utf8"));
        if (dep.excluded) return dep;
        for (const item of dep.below) below.add(item);
        prefix = dep.output;
      }
      direct.push(prefix);
      below.add(prefix);
    }
    visiting.delete(path);
    const crate = {
      path, direct, below: [...below], constEval: /\bconst_eval\s*=\s*True/.test(rule),
      output: `/tmp/crates/${path.slice(root.length + 1)}/${basename(path)}`,
    };
    crates.set(path, crate);
    return crate;
  }
  const main = visit(dir, build);
  if (main.excluded) return main;
  return { crates: [...crates.values()] };
}
