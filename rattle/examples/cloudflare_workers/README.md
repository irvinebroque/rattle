# Run Rattle on Cloudflare Workers

This Worker runs the [Rattle `cat` example](../../tests/programs/cat/src/main.rt). Send up to 65,536 bytes in a POST. The Worker passes those bytes to `cat` as standard input and returns only what `cat` writes to standard output. Each request gets its own Wasm instance and memory.

## Run locally

Use Node.js 24 or newer. The project includes `build/cat.wasm`, so you don't need Docker or the Rattle compiler to try it.

```sh
cd rattle/examples/cloudflare_workers
npm ci
npm test
npm run dev -- --host 127.0.0.1 --port 8787 --strictPort
```

From another terminal:

```sh
curl -i --data-binary 'Hello from Rattle' http://127.0.0.1:8787/
```

Expect `200 OK`, `X-Rattle-Writes: 1`, and `Hello from Rattle`. Try 4,097 bytes to see `cat` make two writes through its 4 KiB buffer:

```sh
head -c 4097 /dev/zero | curl -sS -D - -o /dev/null --data-binary @- http://127.0.0.1:8787/
```

`npm test` builds the Worker with `cf`, checks TypeScript and sends 22 requests to the local Workers runtime. The tests check exact bytes and write counts, concurrent requests, streamed and fixed-length uploads at and above the size limit, and GET.

## Deploy and verify

Run `npm test` first. Check the target account and Worker name before you deploy the bundle you tested:

```sh
npx cf auth whoami
npx cf deploy --prebuilt --dry-run
npx cf deploy --prebuilt
npx cf observability tail --worker rattle-wasm-echo
```

In another terminal, set `RATTLE_WORKER_URL` to the URL that `cf deploy` printed. Run the same checks over HTTPS:

```sh
RATTLE_WORKER_URL=https://rattle-wasm-echo.YOUR-SUBDOMAIN.workers.dev node --test test/worker.test.mjs
```

Expect 19 successful POSTs, two `413` responses for oversized bodies and one `405` for GET. The live tail may show only a sample. The Worker enables invocation logs and redacts query strings. It never logs request bodies.

## Rebuild from Rattle

After you change [main.rt](../../tests/programs/cat/src/main.rt), the [spec](../../tests/programs/cat/specs/Lib.antt), the [proofs](../../tests/programs/cat/proofs/Lib.antt) or the [MIR reader](scripts/emit.rs), run `npm run wasm` before `npm test`. The regular Worker build uses the last successful Wasm file.

You need Bash, curl, tar, zstd, shasum and Docker with support for Linux amd64 and AVX2. Allow 6 GiB of container memory and about 5 GiB of free disk. The first build downloads about 1 GiB into `.tools/`. You can remove that cache after the build.

On an Apple Silicon Mac with Colima and Rosetta, start a stopped VM like this:

```sh
colima start --save-config=false --activate=false --ssh-config=false --memory 8 --cpus 4 --vz-rosetta
DOCKER_CONTEXT=colima npm run wasm
npm test
```

On a Linux amd64 Docker host, use `npm run wasm` with your usual Docker context.

## What the proof covers

1. [compile.sh](scripts/compile.sh) runs Rattle's `bodies`, `theorem` and `verdict --mir` steps. The verdict writes the whole program to `build/cat.mir`. The contract says that on success, `cat` writes exactly the bytes it read and reaches end of input. Changing the write descriptor from stdout to stdin makes the proof fail.
2. [emit.rs](scripts/emit.rs) reads that exact verdict, including its entrypoint, compiler limits, functions and declarations. It uses Rattle's decoder to check the file checksum and parse the [whole-program format](../../compiler/cli/src/mir_file.rt). It ignores native optimization hints. It does not recompile `cat` from source or use hand-written MIR.
3. [emit.sh](scripts/emit.sh) builds the emitter itself with `--unproved` and the [unofficial Wasm backend](https://github.com/mikamika06/rattle-wasm/tree/fda055a59168e31fc217a5ccb04dc79df0d388e4). The emitter refuses to save a module if the backend reports any unsupported operation. [index.ts](src/index.ts) provides `sys.read` and `sys.write` and calls `_start`.

The proof stops at MIR. It does **not** establish that the emitter, Wasm engine or TypeScript host preserves the contract. This prototype also trusts the [unofficial Rattle compiler and cached library proofs](https://github.com/mikamika06/rattleup/releases/tag/rattle-3237c1496). [build.sh](scripts/build.sh) uses this checkout's compiler sources, pins the two downloads by SHA-256 and runs the tools offline in a container. The checksums identify the downloads; they don't independently verify the toolchain.

Two clean runs produced the same 3,716-byte `cat.wasm` (SHA-256 `811b28a533634708a345a538395d650a285751194c17802d9dee27aaf764f010`).
