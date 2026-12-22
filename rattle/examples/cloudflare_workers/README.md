# Rattle → WebAssembly on Cloudflare Workers

[Open the live Rattle server](https://rattle-wasm-echo.roundtrip.workers.dev/), choose **Open second tab** and send a message in either tab. Both diagrams follow the same Rattle server inside one Durable Object. Watch Rattle save the message to SQLite and push it to the other tab’s open TCP socket. Select an activity to inspect the call in **Trace**, then open **main.rt** to see the Rattle source.

Use **Copy room link** to try it in another browser. Anyone with that link can read and replace the latest message. The [live room](server/README.md#live-rooms) is separate from the public TCP service.

**Replay Linux tests** sends the same [five TCP conversations](server/cases.json) used by the native Linux test to the Worker. Both builds use [one Rattle program](server/src/main.rt). See the [repeatable TCP checks](server/README.md#repeatable-tcp-checks).

To watch the public room, run the following command and type `WATCH`. In the homepage’s **Browser terminal**, enter a public message and choose **Save & reconnect**. Your terminal receives `UPDATE` and the message.

```sh
nc rattle.roundtrip.cloud 7000
```

**Anyone can read or overwrite this public file.** The direct TCP connection is unencrypted. The [Rattle server](server/README.md) uses the fork’s [in-tree backend](../../compiler/backend/codegen/emscripten), JSPI and SQLite storage in one Durable Object. The same Worker hosts the playground below.

[Open the playground](https://rattle-wasm-echo.roundtrip.workers.dev/#scene) · [Publish a revision](https://rattle-wasm-echo.roundtrip.workers.dev/#editions) · [Check compatibility](https://rattle-wasm-echo.roundtrip.workers.dev/#compatibility) · [Build checks](../../../.github/workflows/wasm.yml)

The playground runs eight precompiled Rattle programs on Workers through Emscripten. It sends input bytes, never source code. Each run gets fresh Wasm memory and I/O state. The notebook shares files across runs through a SQLite-backed Durable Object.

```sh
curl -sS --data-binary Wikipedia https://rattle-wasm-echo.roundtrip.workers.dev/api/adler32 | od -An -tx1
# 11 e6 03 98
```

## Build a Rattle program

From the repository root, use the fork’s [build driver](../../../bin/rattle). It builds the emitter from this repository with the pinned Linux Rattle compiler. Activate Emscripten 7.0.5 first.

```sh
export PATH="$PWD/bin:$PATH"
rattle build --target wasm32 --out-dir dist rattle/tests/programs/head
rattle build --target wasm32 --out-dir dist rattle/examples/cloudflare_workers/programs/scene.rt
rattle build --target wasm32-unknown-emscripten --out-dir dist rattle/examples/cloudflare_workers/server
```

Pass a crate directory with `src/main.rt`, `proofs/` and `specs/`, or a standalone `.rt` file. A single invocation accepts several distinct crate names. You get `dist/<name>.wasm` and the checked `dist/<name>.mir`. Add `--native` for a separate Linux verdict, or `--memory-mib 16` to cap Wasm linear memory. Always check the exit status: a failed build leaves any previous outputs in place.

The driver supports single binary crates with the bundled standard library. The matrix runner also resolves static library dependencies. The `wasm32` backend uses 32-bit Wasm linear memory while preserving the compiler’s Linux x86-64 MIR layout and 64-bit syscall arguments. For a standalone module that only needs stdio you can use the [minimal TypeScript host](src/runtime.ts) instead of the playground’s Emscripten runtime:

```ts
import head from './dist/head.wasm';
import { run } from './rattle/examples/cloudflare_workers/src/runtime';

const bytes = new TextEncoder().encode('first\nsecond');
const result = run(head, bytes, bytes.length);
if (result.status !== 0) throw new Error(`head exited ${result.status}`);
console.log(new TextDecoder().decode(result.output)); // first
```

Use Bash, curl, shasum, zstd, tar, an active Emscripten 7.0.5 SDK, and Docker with Linux amd64 support. Give Docker at least 6 GiB of memory and allow at least 6 GiB of free disk space for the Rattle compiler, library proofs and temporary build files.

## Export functions without a host runtime

To call individual functions instead of running a program, select public functions from a single library (`src/lib.rt` with optional `specs/` and `proofs/`) or a standalone `.rt` file. From the repository root:

```sh
bin/rattle build --target wasm32-unknown-unknown --export gcd --export fib \
  --out-dir dist rattle/examples/cloudflare_workers/programs/math
```

In a Worker, import the compiled module and instantiate it once. There is no `_start`, JavaScript glue, or import object to supply.

```js
import math from './dist/math.wasm';

const { gcd, fib } = new WebAssembly.Instance(math).exports;
export default {
  fetch() {
    return Response.json({ gcd: gcd(48, 18) >>> 0, fib: fib(10) >>> 0 });
  },
};
```

The result is `{"gcd":6,"fib":55}`. Each export must be a non-generic top-level function with zero or more integer arguments and one integer result. Use JavaScript `Number` for `i32`/`u32` and `BigInt` for `i64`/`u64`. Wasm returns signed values; use `>>> 0` for `u32` and `BigInt.asUintN(64, value)` for `u64`.

The driver generates a Rattle caller in a separate crate, then checks it together with the library using `bodies`, `theorem`, and `verdict --mir`. The caller assumes nothing about its arguments. For example, exporting [quotient](programs/math/src/lib.rt) fails because JavaScript could pass a zero divisor. Export a function that handles zero first. Only the selected wrappers and their reachable code are lowered. The proofs cover the checked MIR, **not** either Wasm lowering.

Both backends use Docker and the pinned Rattle compiler, plus Node.js 24 to validate the module’s imports and exports. Each writes `dist/math.mir` and `dist/math.wasm`:

- `--backend llvm` (default) uses the existing C emitter, Clang and `wasm-ld` without libc. Activate the Emscripten SDK or set `RATTLE_CLANG` to a Wasm-capable Clang with `wasm-ld` available. This module also exports linear memory, capped by `--memory-mib`.
- `--backend direct` emits Wasm directly from the same checked MIR, without LLVM or linear memory. It supports a subset of integer operations, calls, conditionals and loops. Unsupported operations fail the build rather than falling back to LLVM.
- `--backend both` writes the LLVM module and a second `dist/math.direct.wasm`. Add `--native` for a Linux x86-64 reference executable: `dist/math.native gcd 48 18 fib 10` prints `6` and `55` on separate lines.

### Compare the backends

Run `npm run exports` in `rattle/examples/cloudflare_workers`. It checks four rejection cases and compares 549 calls across seven exports with the native Linux verdict, including signed and unsigned boundaries. This is a separate test from the upstream program matrix, which exercises process entry points and host calls.

One local run on Apple Silicon (Node.js 24.22.0, Clang 23.1.3) produced 369 bytes with LLVM and 534 bytes with direct emission. The median time for 100,000 iterations calling `add`, `gcd` and `fib` was 5.97 ms and 6.11 ms respectively (three warm-ups, nine measured trials). Both matched Linux. This small workload favors LLVM on size but does not establish a general speed difference. CI checks correctness, not timing thresholds.

On Linux x86-64 with the Emscripten SDK active, run the same upstream comparison as CI from the repository root:

```sh
bin/rattle matrix --compare-direct --out-dir results \
  programs/levels/claim programs/allowing/frugal programs/allowing/marked programs/importing
```

`results/compatibility-probe.json` keeps the normal LLVM result and adds a `direct` result for each LLVM match. Programs with observable output or files are excluded from the direct comparison. For the rest, the probe emits `_start` from the same checked MIR and compares the returned exit code with Linux. `claim` and `frugal` must match; `marked` and `importing` currently exercise unsupported shift and constant expressions. A mismatch or runtime failure fails the probe. Omit the program names to probe the entire suite without replacing the committed baseline.

## Use the Emscripten runtime

`wasm32-unknown-emscripten` links Rattle's program directly with Emscripten libc. It produces a matching `<name>.mjs` factory and `<name>.wasm` with JSPI support. See the [TCP Worker](server/worker.ts) for instantiation and the [server guide](server/README.md) for the runtime's supported operations.

The playground continues to use the standalone `wasm32` ABI with its own `build/platform.mjs` and `build/platform.wasm`. Its [ABI adapter](programs/platform.c) translates Linux arguments between two Wasm memories. The [playground host](programs/bind.mjs) supports stdin, files, arguments and environment variables. The [server](server) is built separately and has no dependency on these artifacts.

### See what the proof protects

Open [Replace file](https://rattle-wasm-echo.roundtrip.workers.dev/#durable) and toggle **Fail fsync**. The Worker runs the [original program](../../tests/programs/replace/durable/src/main.rt) in both cases:

```text
exit 0   openat → clock_gettime → ftruncate → fsync → close → renameat2   out = 4,096 zeros
exit 1   openat → clock_gettime → ftruncate → fsync → close               out = original bytes
```

`?fault=sync` injects `EIO` at the sync boundary. Both requests return HTTP 200 with the final `out` bytes, `X-Rattle-Exit` and `X-Rattle-Calls`. The [proof](../../tests/programs/replace/durable/specs/Lib.antt) constrains the operations before rename. It doesn’t guarantee crash recovery: the program never syncs the directory. Worker `/tmp` is temporary, and the runtime removes each directory after the run.

## Publish a revision on Workers

Open [Editions](https://rattle-wasm-echo.roundtrip.workers.dev/#editions), publish some text, then open the same link in a second tab. Edit the draft and select **Simulate sync failure**. The first tab shows `fsync → close` without `renameat2`. The second still shows the last published text. Publish successfully to see both tabs update. If both editors type at once, the notebook keeps the losing draft for review.

The [notebook](src/editions.ts) runs three existing programs without changing their sources or proofs:

1. [`save`](../../tests/programs/save/specs/Lib.antt) stages stdin in `out`. Its contract constrains what it writes, not whether it writes every byte.
2. [`cp/named`](../../tests/programs/cp/named/specs/Lib.antt) copies `out` to `page-N`. Its contract limits file operations. The Worker separately checks every archived byte against the request.
3. [`replace/durable`](../../tests/programs/replace/durable/specs/Lib.antt) creates a **separate marker**, resizes it to 4 KiB, syncs it, closes it and renames it to `vN/out`. Readers only see revisions with a marker. The proof covers the program’s call order, not SQLite, the Worker or the three-program transaction.

The [runtime linker](scripts/link-platform.mjs) exposes two per-instance hooks in the pinned Emscripten output. The [filesystem hook](src/mount.ts) routes NODEFS to `worker-fs-mount` and `durable-object-fs` instead of copying files into `/tmp`. The mount uses descriptor-based `fchmodSync` because the package routes path-based `chmodSync` to the unmounted filesystem. On `fsync`, the binding flushes the file and uses JSPI to wait for `storage.sync()` before the guest can rename the marker. No SDK or Workers changes are necessary.

```sh
origin=https://rattle-wasm-echo.roundtrip.workers.dev
key=$(node -p 'crypto.randomUUID()')
curl -sS -H "X-Notebook: $key" -H 'If-Match: "0"' --data-binary 'first' "$origin/api/editions"
curl -sS -H "X-Notebook: $key" -H 'If-Match: "1"' --data-binary 'second' "$origin/api/editions?fault=sync"
curl -sS -H "X-Notebook: $key" "$origin/api/editions?revision=1"
```

`POST` accepts up to 16 KiB of UTF-8. Expect `201` on publication, `409` for a stale revision and `422` for the simulated failure. A hibernating WebSocket announces revision numbers, not document contents. **Anyone with the link can read and edit.** The key lives in the URL fragment; the browser sends it in a request header or WebSocket subprotocol. Don’t use this demo for secrets. Each notebook keeps 12 revisions and expires seven days after the last publication attempt that passed the version check.

## Programs and HTTP contract

POST raw bytes to a program to receive raw bytes. `POST /` remains an alias for `/api/cat`. `GET /` serves the UI. `GET /api/build` returns source, hashes, proof diagnostics and the benchmark record.

| Route | Input → output | What Rattle checks at MIR | Native comparisons |
|---|---|---|---:|
| [`/api/cat`](../../tests/programs/cat/src/main.rt) | ≤64 KiB → identical bytes | A successful exit copies all input to stdout | 11 |
| [`/api/head`](../../tests/programs/head/src/main.rt) | ≤64 KiB → first line including LF | A successful exit prints exactly the first line | 14 |
| [`/api/adler32`](../zlib/format/src/adler32.rt) | ≤64 KiB → four big-endian bytes | The checksum matches the AnTT definition | 12 |
| [`/api/inflate`](../zlib/format/src/zlib.rt) | ≤256 bytes of zlib → ≤64 KiB | The reference decoder matches its mathematical twin | 36 |
| [`/api/scene`](programs/scene.rt) | Zero or one byte for the light → 160 × 100 RGB or 1280 × 800 PNG with `?format=png` | Rust-dialect safety checks, not image correctness | 4 |
| [`/api/cp`](../../tests/programs/cp/src/main.rt) | ≤64 KiB → contents of the copy | File identity, truncation and copy history | 4 |
| [`/api/replace/durable`](../../tests/programs/replace/durable/src/main.rt) | ≤64 KiB original → 4,096 zero bytes, or the original on sync failure | Successful resize and sync, then close before rename | 3 |
| [`/api/stream/inflate`](programs/frames.rt) | ≤16 framed zlib members → ≤1 MiB | Accepted member contents, per-frame limit and aggregate loop invariant | 8 |

The [adapter preparation step](scripts/prepare.mjs) reuses the zlib example’s code, specs, invariants and proofs with crate names adjusted. The original checksum and whole-file examples have no functional proof of their stdin/stdout adapters. The [renderer](programs/scene.rt) traces primary, shadow and reflection rays on one thread. It does not port the [upstream multi-threaded renderer](../ray_tracer/README.md) or its rendering-equation proof.

The buffered routes return `413` for input or output over the limit, `422` for an invalid zlib stream, and `405` for GET. The output cap on `/api/inflate` limits the response, not intermediate allocations. Treat this as a research preview. Do not compile untrusted source or rely on this demo to process sensitive data.

## Move the light

Open the [ray tracer](https://rattle-wasm-echo.roundtrip.workers.dev/#scene). By default, Cloudflare Workers renders every frame, including the first preview, dragging and animation. The Worker runs `scene.wasm` with Emscripten and sends a 320 × 200 preview, then a 1280 × 800 PNG when the light stops moving. Choose **Browser** to close the socket and run the same Wasm module locally instead. The page never switches to local rendering on its own.

Your browser sends two bytes over one WebSocket at `/api/stream/scene`: light (0–255) and quality (1 for preview, 2 for HD). It waits for each frame and keeps only the latest pending position. The Worker calls the `RayTracer` entrypoint for each frame, then replies with JSON (`light`, `quality`, `colo`) followed by the PNG.

**Ping** measures a `ping`/`pong` round trip on the same socket. The browser sends the ping immediately before each frame request. **Render** estimates the work between the pong and the frame-ready JSON, including Emscripten setup and PNG encoding. Network jitter can affect this estimate. It excludes the PNG download and does not report CPU time: [Workers clocks only advance after I/O](https://developers.cloudflare.com/workers/runtime-apis/performance/).

For a single HD frame, send one light byte to the HTTP endpoint:

```sh
printf '\044' | curl -fsS --data-binary @- 'https://rattle-wasm-echo.roundtrip.workers.dev/api/scene?format=png' > frame.png
```

## Stream a program

```sh
origin=https://rattle-wasm-echo.roundtrip.workers.dev
printf 'one\ntwo\n' | curl -sS --data-binary @- "$origin/api/stream/head"
curl -sS -X POST "$origin/api/conformance"
curl -sS "$origin/api/proxy"
```

The [binding](programs/bind.mjs) connects Emscripten’s stdin and stdout to [Web Streams](src/streams.ts). JSPI lets the guest suspend while libc waits for input or the response consumer. Reads don’t mistake a temporarily empty queue for EOF. Writes wait for downstream demand before returning a count. Cancellation releases the input reader. No Wasm instance handles two requests.

- `/api/stream/head` reads up to 64 KiB and can finish after the first newline without waiting for EOF. The program may read ahead within a buffer.
- `/api/stream/cat` echoes up to 8 MiB on the public route. `npm run stress` tests 1 GiB **locally**, checking every output byte and producer lead. It does not upload a gigabyte to Workers.
- `/api/cp` uses Emscripten NODEFS. The alias test points both names at one file and checks that the program refuses to truncate it.

### Get the first line before EOF

Local `workerd` returned the line while the HTTP upload stayed open. The public HTTP/1.1 and HTTP/2 paths we tested waited for the final byte. To reproduce the HTTP test against another deployment, set `RATTLE_REQUIRE_HTTP_DUPLEX=1` along with `RATTLE_WORKER_URL`.

The [playground](https://rattle-wasm-echo.roundtrip.workers.dev/#head) upgrades the same route to WebSocket for full duplex. The [socket adapter](src/duplex.ts) feeds the same unmodified `head.wasm` via JSPI. Send text or binary chunks, up to 64 KiB in 128 messages within 10 seconds. Send an empty message to signal EOF **only** if the line lacks a newline. The Worker replies with one binary message and closes the socket.

```js
const socket = new WebSocket("wss://rattle-wasm-echo.roundtrip.workers.dev/api/stream/head");
socket.binaryType = "arraybuffer";
socket.onopen = () => { socket.send("one"); socket.send("\ntwo"); };
socket.onmessage = ({ data }) => console.log(new TextDecoder().decode(data));
```

### Framed zlib

Each frame has a two-byte unsigned big-endian length followed by that many bytes of a complete RFC 1950 zlib member. No terminator. This protocol streams independent members, **not one continuous DEFLATE stream**. It lets [the original decoder](../zlib/format/src/zlib.rt) check a member’s Adler-32 before exposing its bytes. A client must discard the response on a stream error: after the first write, HTTP cannot replace `200` with a new status.

```sh
node -e 'for (const text of ["first\n", "second\n"]) {
  const data = require("node:zlib").deflateSync(text);
  const header = Buffer.alloc(2);
  header.writeUInt16BE(data.length);
  process.stdout.write(Buffer.concat([header, data]));
}' | curl -sS --no-buffer --data-binary @- "$origin/api/stream/inflate"
```

The [Rattle adapter](programs/frames.rt) accepts 1–16 members of up to 4,096 compressed bytes each. Its `bounded` contract ties every successful result to `Zlib.decode` and limits it to 65,536 bytes. [Loop invariants](programs/Frames.antt) bound the input offset and total decoded bytes by the number of completed frames times 65,536. The module caps linear memory at 16 MiB; decoding can exhaust that budget before the length check. Before any output, invalid or oversized decoded members return `422`; compressed-size and heap limits return `413`. The proof does not cover HTTP, complete I/O histories for this adapter, heap availability or CPU time.

`GET /api/proxy` reads a fixed two-frame demo file. A [SQLite-backed Durable Object](src/volume.ts) runs `cp` directly on the mounted filesystem on first access. It never persists a caller’s upload. Set `RATTLE_FRAME_ORIGIN` **at build time** to select a trusted HTTPS URL or a `tcp://host:port` producer instead. The [origin adapter](src/origin.ts) refuses HTTP redirects and never takes a destination from a request. TCP here supplies stdin through `node:net`.

## Connect from the guest

Run `curl -sS -X POST https://rattle-wasm-echo.roundtrip.workers.dev/api/network`. The unmodified [`allowing/system`](../../tests/programs/allowing/system/src/main.rt) program reads a line, opens a `TcpStream`, writes `hello\n`, closes it and sleeps. It exits 42 even when the connection fails, so the Worker also checks the bytes that come back.

Emscripten’s `-sNODERAWSOCKETS` handles the socket calls. The [network hook](src/network.ts) adapts its outbound write stream to a private Workers TCP service binding instead of using Node’s internal handle API. The receiving Worker dispatches the connection to a `node:net` echo server. JSPI suspends the guest for connect and sleep. The adapter only maps `127.0.0.1:7` to that service. It doesn’t expose a general TCP client or accept a host, port or payload from HTTP.

## Upstream compatibility

The [Linux comparison](https://github.com/irvinebroque/rattle/actions/runs/50542850690) tested 148 unmodified upstream programs. The independent backend produced **130 Wasm modules**. **123 matched Linux** on that run.

| Change | Additional matches | Evidence |
| --- | ---: | --- |
| Earlier independent backend | 71 total | [Baseline](https://github.com/irvinebroque/rattle/actions/runs/50539197347) |
| Check and link library dependencies | 21 | [92 matches](https://github.com/irvinebroque/rattle/actions/runs/50540513344) |
| Schedule Rattle threads, including the detached loop in `endless` | 28 including `printers` | [120 matches](https://github.com/irvinebroque/rattle/actions/runs/50541006951) |
| Route `open` through `openat` | 1 | [`linux/exists`](../../tests/programs/linux/exists/src/main.rt) |
| Resolve function pointers in constants and check exact float conversions | 2 | [`levels/instances`](../../tests/programs/levels/instances/src/main.rt) and [`quadratic`](../../tests/programs/quadratic/src/main.rt) |

The [required matches](scripts/required-matches.json) protect all 71 earlier matches and 51 new ones by name in both Node and workerd. One more program, [`printers`](../../tests/programs/printers/BUILD.bazel), lets two threads write to stdout without a lock. Linux printed `xyab` in the [thread run](https://github.com/irvinebroque/rattle/actions/runs/50541006951) and `xayb` in the [next run](https://github.com/irvinebroque/rattle/actions/runs/50541543721). The dashboard always compares exact bytes. A [separate test](test/streams.test.mjs) checks that both threads print their own bytes in order. The resulting stable total is 122. This suite measures general compiler compatibility. The TCP server above exercises the full Emscripten target.

| First blocker | Programs | What happens |
| --- | ---: | --- |
| x86 assembly | 8 | The checked MIR file format cannot carry the machine code for an [`asm fn`](../../tests/programs/assembly/src/main.rt). |
| Expected panic | 7 | Six examples in `first_programs` and [`reports`](../../tests/programs/reports/check.sh) deliberately abort. Linux raises SIGILL and Wasm traps. |
| Linux system calls | 6 | The host lacks the process, signal, IPC and socket controls used by the remaining [Linux fixtures](../../tests/programs/linux). |
| Missing proofs | 3 | [`destructors/chain`](../../tests/programs/destructors/chain/BUILD.bazel), [`destructors/late`](../../tests/programs/destructors/late/BUILD.bazel) and [`orders/scalars`](../../tests/programs/orders/scalars/BUILD.bazel) set `proved = False`. The checked build stops at their open proof goals. |
| Foreign code | 1 | [`assuming`](../../tests/programs/assuming/numbers/BUILD.bazel) depends on C functions outside the Rattle library graph. |

On the [dashboard](https://rattle-wasm-echo.roundtrip.workers.dev/#compatibility), **Node** shows the [in-tree compiler results](build/compatibility.json). **Run on Workers** executes every emitted module on the Worker. It never substitutes Node results for missing runs. The [replay endpoint](src/replay.ts) accepts `POST /api/compatibility/workers?start=0` and returns five rows at a time. Follow `next` until it returns `null`. Each row compares the exit code and a digest of stdout, stderr, filenames and file bytes with native Linux. Expand the list of reasons to filter the table by the first blocker each program hit. The difference filter compares outcome categories across hosts.

Run `npm run matrix -- --worker-fixtures --out-dir build` with an active Emscripten 7.0.5 SDK on x86-64 Linux to regenerate both the snapshot and [replay inputs](build/suite/fixtures.json), then `npm run build` to preview. CI repeats the sweep on each push to `main`, replays the new modules in workerd and attaches `upstream-compatibility` and `workers-replay`.

To rerun just one fixture without overwriting the full snapshot, use `npm run matrix -- --out-dir .tools first_programs/generic_search_tree`. Inspect `.tools/compatibility-probe.json` for the result. The runner stops if a source symlink points outside the mounted trees, rather than counting a missing file as a checker failure.

[The runner](scripts/matrix.mjs) discovers `src/main.rt` and `src/main.rs` under `tests/first_programs` and `tests/programs`, including nested programs. It uses one fixture per program. A match requires equal exit status, stdout, stderr and final file contents. The runner also checks the upstream stdout fixture when present. An expected panic still counts as a runtime stop. A signal on Linux and a trap in Wasm cannot establish that both failed for the same reason.

### Libraries and threads

The [matrix build](scripts/crates.mjs) reads the suites’ static `deps` lists. It reuses the SDK’s checked `bump` and `arena` libraries, then builds each test library’s interface, bodies, contracts and theorem once. The final Linux and MIR verdicts both check the full graph in dependency order, including shared dependencies. The regular `bin/rattle build` command still takes a single binary crate per input. Neither command evaluates arbitrary Starlark.

The [standalone backend](../../compiler/backend/codegen/emscripten/threads.h) lowers Rattle’s spawn, wait and wake operations. Each child has a separate linear-memory stack and zero-initialized thread-local storage. The [JSPI scheduler](programs/bind.mjs) runs one thread at a time in a shared Wasm instance. A blocking wait switches threads. Loops check for ready work every 1,024 iterations so a spinning receiver can let a sender run. A returning child releases its stack, and returning from main ends detached work. See [nested joins](../../tests/programs/forks/src/main.rt), [thread-local initializers](../../tests/programs/destructors/initial/src/main.rt) and [a detached sender](../../tests/programs/keyed/oneshot/src/main.rt).

Threaded modules need the standalone `wasm32` host in this demo. The separate `wasm32-unknown-emscripten` server build uses its own event loop. A match covers the observed execution only. The cooperative scheduler does not test every possible Linux interleaving.

### Inputs and host checks

Linux and the Emscripten host start from separate copies of the same inputs. The runner supplies filenames for `cp/named`, nonempty stdin for `save`, and a longer existing `out` for replacement. It also checks [vectored `cat`](../../tests/programs/cat/vectored/src/main.rt) with empty buffers and the original argument and environment fixtures.

`allowing/system` normally exits 42 without using a socket. A [second check](scripts/socket.mjs) sets its argument and environment, maps its fixed `127.0.0.1:7` destination to a private listener inside the offline Linux container, and checks the actual `hello` bytes. Emscripten uses `-sNODERAWSOCKETS` for `node:net` and JSPI to wait for the connection and sleep. No HTTP endpoint accepts a destination.

`POST /api/conformance` runs nine checks in the Worker, including sync success and failure. [Native comparisons](scripts/conformance.mjs) cover an open pipe, hard-linked files, missing input, truncation, replacement, exclusive creation and eight frame sequences. [Stream tests](test/streams.test.mjs) cover short writes, interruption, cancellation, pending reads, memory limits and the exact import list of every published Rattle module.

## Reproduce the proof and build

From this folder, use Node.js 24 or newer. The repository includes the Wasm files, so normal development requires neither Docker nor Rust.

```sh
npm ci
npm test
npx playwright install --only-shell chromium
npm run browser
npm run dev -- --host 127.0.0.1 --port 8787 --strictPort
```

For a complete rebuild install Rust 1.99.1 with `wasm32-unknown-unknown` and `wasm32-unknown-emscripten`, Emscripten 7.0.5 on `PATH`, and the Rattle build prerequisites above. Then run:

```sh
RUSTUP_TOOLCHAIN=1.99.1 npm run emscripten
RUSTUP_TOOLCHAIN=1.99.1 npm run wasm
npm run abi
npm test
```

1. [The suite](scripts/build.sh) changes `cat`’s stdout descriptor from 1 to 0 in a temporary copy. It requires the checker to report `Writes 0` versus `Writes 1` and no Wasm output. The playground replays this diagnostic; the browser does not run a prover.
2. [The compiler](scripts/compile.sh) runs `bodies`, `theorem`, then `verdict --mir`. [The emitter](../../compiler/backend/codegen/emscripten/main.rs) decodes that whole-program verdict and refuses to emit a module when the backend reports an unsupported operation. Only the emitter itself uses `--unproved`.
3. [The differential suite](scripts/compare.mjs) checks 77 native Linux and Wasm executions, including invalid zlib data, buffer boundaries and pixel equality. [The manifest](build/evidence.json) records the SHA-256 of each MIR and module. CI compares a fresh build against the committed files.

The [compiler distribution and cached library proofs](https://github.com/mikamika06/rattleup/releases/tag/rattle-3237c1496), [in-tree emitter](../../compiler/backend/codegen/emscripten), Emscripten, and host are trusted. CI checks the eight rebuilt programs against the committed binaries and MIR hashes, runs the differential suite and publishes a fresh compatibility report.

### Why keep the emitter experimental?

Rattle verifies the program through MIR. The C and Wasm lowering is unproved. The [rounding counterexample](programs/fused.rt) requires fused multiply-add semantics. The emitter rejects that operation until it can preserve the single rounding step.

### Emscripten comparison

`npm run abi` checks the same 64 KiB input and four-byte output using the direct host, Rattle through Emscripten libc, and Rust on `wasm32-unknown-emscripten`. It reports raw module sizes, memory and mean Node process CPU over 200 calls after warm-up, including instantiation and result checks. [The bridge](src/runtime.ts) copies between separate Rattle and [Rust/libc](programs/stdio.rs) memories, routing `read` and `write` through Emscripten’s WASI imports. This tests an ABI adapter, not a new Rattle code generator. The direct path avoids a second memory and extra copies. Neither route adds a MIR-to-Wasm proof.

## Deploy, observe and benchmark

Deploy from this directory to serve the site and TCP handler together. The checked-in `server/build/server.mjs` and `server/build/server.wasm` let you run the site without a compiler. After editing the guest or backend, [rebuild both artifacts](server/README.md) before building the site. Public TCP also requires a [Spectrum route to the Worker](https://developers.cloudflare.com/spectrum/how-to/route-traffic-to-a-worker/).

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

[The benchmark](scripts/benchmark.mjs) rotates `/api/adler32/{rattle,rust,js,emscripten,rattle-emscripten}` over identical 64 KiB bodies. It checks each checksum, discards three warm-ups per implementation and matches 40 measurements per implementation to stored invocation logs by Ray ID. It requires access to this deployment’s logs. Live tails can sample events. Rebuild the Worker to publish a new [report](benchmarks.json).

The first run exposed an expensive allocation. The original Adler-32 adapter grew a `Vec` as it read input. The [current adapter](programs/adler32.rt) reads directly into a 64 KiB array. [Two invariants](programs/Adapter.antt) bound its read and write offsets. This cut the Wasm module from 181,334 to 11,699 bytes and linear memory from 8 MiB to 1.125 MiB on a 64 KiB request, without changing the checksum function or its proof.

CPU includes the HTTP handler. Round-trip latency includes the network. Wasm memory means linear memory capacity after execution, not process RSS or JavaScript heap usage. Raw module size includes Rattle’s I/O runtime; the Rust module exports a direct function and the JavaScript figure counts only the checksum source. This measures these implementations, not a general language ranking.
