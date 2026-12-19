import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const dir = process.argv[2];
const rejected = readFileSync(`${dir}/rejected`, "utf8").split("\n");
const diagnostics = rejected
  .filter((line) => /Writes [01] /.test(line))
  .slice(0, 2)
  .map((line) => line.trim());
if (!diagnostics[0]?.includes("Writes 0") || !diagnostics[1]?.includes("Writes 1")) {
  throw new Error("The checker diagnostic changed. Inspect the rejected build before updating evidence.");
}
const programs = {};
for (const name of ["cat", "head", "adler32", "inflate", "scene", "cp", "frames", "durable"]) {
  const read = (extension) => readFileSync(`${dir}/out/${name}.${extension}`);
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  const wasm = read("wasm");
  programs[name] = { bytes: wasm.length, sha256: digest(wasm), mir: digest(read("mir")) };
}
writeFileSync(`${dir}/out/evidence.json`, JSON.stringify({ programs, diagnostics }, null, 2) + "\n");
