import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

const [path, ...names] = process.argv.slice(2);
const module = new WebAssembly.Module(readFileSync(path));
assert.deepEqual(WebAssembly.Module.imports(module), [], `${path}: unexpected host imports`);
const exports = WebAssembly.Module.exports(module).filter(({ kind, name }) => kind !== "memory" || name !== "memory");
assert.deepEqual(exports.map(({ kind, name }) => `${kind}:${name}`).sort(), names.map(name => `function:${name}`).sort());
