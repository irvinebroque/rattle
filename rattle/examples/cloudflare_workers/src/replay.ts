import { Buffer } from "node:buffer";
import fixtures from "../build/suite/fixtures.json";
import { fingerprint, seed } from "../scripts/fixture.mjs";
import { runFiles } from "./files";

const modules = import.meta.glob<WebAssembly.Module>("../build/suite/*.wasm", { eager: true, import: "default" });
const batchSize = 5;

async function runFixture({ program, file, args, variables, stdin, status, digest }: typeof fixtures[number]) {
  const wasm = modules[`../build/suite/${file}`];
  if (!wasm) throw new Error(`Missing replay module for ${program}. Rebuild the suite.`);
  try {
    const result = await runFiles(wasm, {
      args, variables, stdin: Buffer.from(stdin, "base64"), files: seed(program.split("/").at(-1)),
    });
    const same = digest === fingerprint(result.output, result.stderr, result.files);
    const match = same && status === result.status;
    return { program, result: status === null ? "runtime" : match ? "match" : "different",
      detail: `Linux ${status ?? "signal"}, Workers ${result.status}${same || !digest ? "" : " · output or files differ"}` };
  } catch (error) {
    return { program, result: "runtime", detail: error instanceof Error ? error.message.slice(0, 120) : "Worker trap" };
  }
}

export async function replay(request: Request) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const start = Number(new URL(request.url).searchParams.get("start"));
  if (!Number.isInteger(start) || start < 0 || start >= fixtures.length || start % batchSize !== 0) {
    return Response.json({ error: "Invalid batch. Start at 0 and use the next cursor from each response." }, { status: 400 });
  }
  const rows = [];
  for (const fixture of fixtures.slice(start, start + batchSize)) rows.push(await runFixture(fixture));
  const next = start + rows.length;
  return Response.json({ rows, total: fixtures.length, next: next < fixtures.length ? next : null, colo: request.cf?.colo ?? "Local" },
    { headers: { "Cache-Control": "no-store" } });
}
