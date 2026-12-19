import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

export function seed(name) {
  const out = Buffer.alloc(9001, 91);
  if (name === "cp" || name === "named") return { in: Buffer.alloc(8193, 42), out };
  if (["save", "replace", "durable"].includes(name)) return { out };
  return {};
}

export function snapshot(files) {
  return JSON.stringify(Object.keys(files).sort().map((name) => [name, Buffer.from(files[name]).toString("base64")]));
}

export function fingerprint(stdout, stderr, files) {
  const bytes = [Buffer.from(stdout).toString("base64"), Buffer.from(stderr).toString("base64"), snapshot(files)];
  return createHash("sha256").update(JSON.stringify(bytes)).digest("hex");
}
