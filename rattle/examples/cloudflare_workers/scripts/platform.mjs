import { readFileSync } from "node:fs";
import { bindPlatform } from "../build/platform.mjs";

const compiled = new WebAssembly.Module(readFileSync(new URL("../build/platform.wasm", import.meta.url)));
export const { copy, runFiles, missing } = bindPlatform(compiled);
