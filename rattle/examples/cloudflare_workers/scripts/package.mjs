import { readFileSync } from "node:fs";
import { missing } from "./platform.mjs";

const [directory, ...names] = process.argv.slice(2);
for (const name of names) {
  const program = new WebAssembly.Module(readFileSync(`${directory}/${name}.wasm`));
  const unsupported = missing(program);
  if (unsupported.length) throw new Error(`${name} needs ${unsupported.join(", ")}. Use --target wasm32 and supply those imports.`);
}
