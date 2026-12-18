# Rattle → WebAssembly on Cloudflare Workers

[Open the playground](https://rattle-wasm-echo.roundtrip.workers.dev/) · [Break a proof](https://rattle-wasm-echo.roundtrip.workers.dev/#proof) · [Compare runtimes](https://rattle-wasm-echo.roundtrip.workers.dev/#benchmarks) · [Build checks](../../../.github/workflows/wasm.yml)

Run five precompiled Rattle programs on one Worker. No compiler runs on the server. The playground sends input bytes, never source code. Each request gets its own Wasm instance, memory and I/O buffers.

```sh
curl -sS --data-binary Wikipedia https://rattle-wasm-echo.roundtrip.workers.dev/api/adler32 | od -An -tx1
# 11 e6 03 98
```

## Build a Rattle program

From the repository root, use the fork’s [build driver](../../../bin/rattle). It wraps the pinned Linux compiler and Wasm emitter. It does not replace the upstream compiler or change its native targets.

```sh
export PATH="$PWD/bin:$PATH"
rattle build --target wasm32 --out-dir dist rattle/tests/programs/head
rattle build --target wasm32 --out-dir dist rattle/examples/cloudflare_workers/programs/scene.rt
```

Pass a crate directory with `src/main.rt`, `proofs/` and `specs/`, or a standalone `.rt` file. A single invocation accepts several distinct crate names. You get `dist/<name>.wasm` and the checked `dist/<name>.mir`. Add `--native` before the inputs for a Linux x86-64 executable from a separate native verdict. If a step fails, the driver exits before publishing any new outputs. Always check its exit status.

The driver supports single binary crates with the bundled standard library, not arbitrary Bazel graphs. `wasm32` names the output format: the backend uses 32-bit Wasm linear memory while preserving the compiler’s Linux x86-64 MIR layout and 64-bit syscall arguments. This is **not WASI**. The [TypeScript host](src/runtime.ts) provides `sys.read`, `sys.write`, `sys.report` and the Rattle runtime hooks. For example, inside a Worker:

```ts
import head from './dist/head.wasm';
import { run } from './rattle/examples/cloudflare_workers/src/runtime';

const bytes = new TextEncoder().encode('first\nsecond');
const result = run(head, bytes, bytes.length);
if (result.status !== 0) throw new Error(`head exited ${result.status}`);
console.log(new TextDecoder().decode(result.output)); // first
```

Use Bash, curl, shasum, zstd, tar and Docker with Linux amd64 and AVX2 support. Give Docker at least 6 GiB of memory and allow 6 GiB of free disk space. The first build downloads about 882 MiB into `.tools/`. On Apple Silicon, you can use Colima with Rosetta: `colima start --memory 8 --cpus 4 --vz-rosetta` and `export DOCKER_CONTEXT=colima`.

## Programs and HTTP contract

POST raw bytes. All successful responses contain raw bytes, not JSON. `POST /` remains an alias for `/api/cat`. `GET /` serves the UI. `GET /api/build` returns source, hashes, proof diagnostics and the benchmark record.

| Route | Input → output | What Rattle checks at MIR | Native comparisons |
|---|---|---|---:|
| [`/api/cat`](../../tests/programs/cat/src/main.rt) | ≤64 KiB → identical bytes | A successful exit copies all input to stdout | 11 |
| [`/api/head`](../../tests/programs/head/src/main.rt) | ≤64 KiB → first line including LF | A successful exit prints exactly the first line | 14 |
| [`/api/adler32`](../zlib/format/src/adler32.rt) | ≤64 KiB → four big-endian bytes | The checksum matches the AnTT definition | 12 |
| [`/api/inflate`](../zlib/format/src/zlib.rt) | ≤256 bytes of zlib → ≤64 KiB | The reference decoder matches its mathematical twin | 36 |
| [`/api/scene`](programs/scene.rt) | Zero or one byte for the light → 160 × 100 RGB | Rust-dialect safety checks, not image correctness | 4 |

The [adapter preparation step](scripts/prepare.mjs) reuses the zlib example’s code, specs, invariants and proofs with crate names adjusted. Its functional contracts cover the checksum and decoder, not the new stdin/stdout adapters. The [renderer](programs/scene.rt) traces primary, shadow and reflection rays on one thread. It does not port the [upstream multi-threaded renderer](../ray_tracer/README.md) or its rendering-equation proof.

The Worker returns `413` for input or output over the limit, `422` for an invalid zlib stream, and `405` for GET on a program route. The host buffers bounded input before it starts Wasm. The output cap limits the response, not intermediate decoder allocations. The host does not provide threads, files or sockets. Treat this as a research preview. Do not compile untrusted source or rely on this demo to process sensitive data.

## Reproduce the proof and build

From this folder, use Node.js 24 or newer. The repository includes the Wasm files, so normal development requires neither Docker nor Rust.

```sh
npm ci
npm test
npx playwright install --only-shell chromium
npm run browser
npm run dev -- --host 127.0.0.1 --port 8787 --strictPort
```

For a complete rebuild install Rust 1.99.1 with the `wasm32-unknown-unknown` target for the comparison module, plus the Rattle build prerequisites above. Then run:

```sh
RUSTUP_TOOLCHAIN=1.99.1 npm run wasm
git diff --exit-code -- build
npm test
```

1. [The suite](scripts/build.sh) changes `cat`’s stdout descriptor from 1 to 0 in a temporary copy. It requires the checker to report `Writes 0` versus `Writes 1` and no Wasm output. The playground replays this diagnostic; the browser does not run a prover.
2. [The compiler](scripts/compile.sh) runs `bodies`, `theorem`, then `verdict --mir`. [The emitter](scripts/emit.rs) decodes that whole-program verdict and refuses to emit a module when the backend reports an unsupported operation. Only the emitter itself uses `--unproved`.
3. [The differential suite](scripts/compare.mjs) checks 77 native Linux and Wasm executions, including invalid zlib data, buffer boundaries and pixel equality. [The manifest](build/evidence.json) records the SHA-256 of each MIR and module. CI compares a fresh build against the committed files.

You still trust the [unofficial compiler and cached library proofs](https://github.com/mikamika06/rattleup/releases/tag/rattle-3237c1496), [unverified backend](https://github.com/mikamika06/rattle-wasm/tree/fda055a59168e31fc217a5ccb04dc79df0d388e4), Wasm engine and host. The driver checks both downloads by SHA-256 and runs the compiler offline. Checksums identify artifacts. Neither matching hashes nor differential tests prove backend correctness.

## Deploy, observe and benchmark

Review the target account and Worker name in `cloudflare.config.ts` first. The Worker records invocation metadata, redacts query strings and never logs request bodies.

```sh
npx cf auth whoami
npm test
npx cf deploy --prebuilt --dry-run
npx cf deploy --prebuilt
npx cf observability tail --worker rattle-wasm-echo
```

In another terminal, set the origin that `cf deploy` printed, without a trailing slash:

```sh
export RATTLE_WORKER_URL=https://rattle-wasm-echo.YOUR-SUBDOMAIN.workers.dev
node --test test/worker.test.mjs
npm run browser
npm run bench
```

[The benchmark](scripts/benchmark.mjs) rotates `/api/adler32/{rattle,rust,js}` over identical 64 KiB bodies. It checks each checksum, discards three warm-ups per implementation and matches 40 measurements per implementation to stored invocation logs by Ray ID. It requires access to this deployment’s logs. Live tails can sample events. Rebuild the Worker to publish a new [report](benchmarks.json).

The first run exposed an expensive allocation. The original Adler-32 adapter grew a `Vec` as it read input. The [current adapter](programs/adler32.rt) reads directly into a 64 KiB array. [Two invariants](programs/Adapter.antt) bound its read and write offsets. This cut the Wasm module from 181,334 to 11,699 bytes and linear memory from 8 MiB to 1.125 MiB on a 64 KiB request, without changing the checksum function or its proof.

CPU includes the HTTP handler. Round-trip latency includes the network. Wasm memory means linear memory capacity after execution, not process RSS or JavaScript heap usage. Raw module size includes Rattle’s I/O runtime; the Rust module exports a direct function and the JavaScript figure counts only the checksum source. This measures these implementations, not a general language ranking.
