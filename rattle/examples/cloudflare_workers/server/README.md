# Persistent Rattle TCP server

A named SQLite Durable Object owns one file called `page`. A client can replace it, reconnect, and read the same bytes after the object restarts. [The server](server.rt) uses Rattle's `TcpListener`, `TcpStream`, and `std::fs` on both Linux and Workers. The Worker has no command parser or copy of the page.

## Try it live

Open the [Workers demo](https://rattle-wasm-echo.roundtrip.workers.dev/) and choose **Run POSIX demo** for an isolated experiment. To try the public TCP endpoint, expand **Browser terminal**, enter a public message and select **Save & reconnect**. Then run this command to read the same file over a third connection.

```sh
printf 'PING\nGET\nQUIT\n' | nc rattle.roundtrip.cloud 7000
```

For an interactive session, run `nc rattle.roundtrip.cloud 7000` and type one command per line. Try `PUT hello`, then use **Read file** in the browser. **The file is public, the TCP connection is unencrypted and anyone can replace the message.**

## What the experiment measures

The [homepage](../src/web/server.html) sends your message to [`POST /api/posix`](../src/experiment.ts). The Worker opens three TCP connections through the same Durable Object binding that receives public traffic. A fresh room keeps each run separate. The Worker clears the room’s SQLite storage at the end.

1. A sends `GET` and the first byte of another `GET`. Rattle sees `ENOENT`, answers `EMPTY`, then waits for more bytes.
2. B sends `PUT`. Rattle opens `next`, writes the bytes, calls `fsync`, closes the file and renames it to `page`. The host waits for `storage.sync()` before Rattle sends `OK`.
3. A finishes its command after B replies. A opens `page` and reads the new value.
4. Both programs return successfully from `main()`. At this point no Rattle program is running in the room. The Durable Object stays up and the file stays in its SQLite storage.
5. C sends only `GET` and `QUIT`. Its copy of the program opens the file in a new Wasm instance. The check requires both file reads to return the original message.

The [room](worker.ts) records `wasm.start` with an ID for each distinct, non-shared `WebAssembly.Memory` object and `wasm.exit` when the guest returns. The check requires three distinct memories and both earlier exits before C starts. This verifies that C can read the file without access to the earlier programs’ private memory. It makes no assumption about when garbage collection runs.

The [runtime](../../../compiler/backend/codegen/emscripten/runtime.h) records the calls at the Emscripten libc boundary. The checker tracks the accepted socket so it can distinguish a suspended read from the listener waiting for a connection. It checks that B’s update took place during that suspension, along with the byte counts, file operations and acknowledgement order. The trace shows a POSIX subset, a Linux readiness call (`epoll_wait`) and a Workers storage barrier (`storage.sync()`). It does not establish full POSIX conformance or crash consistency. The restart test below reopens the SQLite directory in a new workerd process.

For a successful run, `milestones` gives zero-based indices into the returned `events` array. They locate A’s wait, B’s storage commit, A’s file read, the point when both programs have exited, and C’s file read. The [diagram](../src/web/server-trace.js) tracks the descriptors of each Wasm instance separately. It can show any event and highlight related calls in the original Rattle source. The five-step replay uses a slower presentation speed. It makes no additional TCP requests and measures no latency.

**Replay Linux tests** uses `POST /api/posix/linux` to replay [the fixtures](cases.json) in another isolated room. The [native test](../scripts/native-server.mjs) checks the same expected bytes over Linux loopback in CI. Only the Workers side runs on demand.

```sh
curl -fsS --data-binary 'Hello from Rattle!' https://rattle-wasm-echo.roundtrip.workers.dev/api/posix
curl -fsS -X POST https://rattle-wasm-echo.roundtrip.workers.dev/api/posix/linux
```

## Run the proof, build, and tests

From this directory, use Node 24 or newer, Bash, curl, shasum, zstd, tar, Docker with Linux amd64 support and 6 GiB of memory, and [Emscripten](https://emscripten.org/docs/getting_started/downloads.html) 7.0.5. The first build downloads a checksum-pinned Linux Rattle compiler and its library proofs. Allow at least 6 GiB of scratch space in addition to the SDK.

```sh
source /path/to/emsdk/emsdk_env.sh
npm ci
npm run verify
npx cf deploy --prebuilt --dry-run
```

On an ARM host with an older Docker emulator, set `RATTLE_QEMU` to an absolute path to a static Linux `qemu-x86_64` binary for the VM's architecture. The build and native checks both use it. The compiler container runs offline.

- `npm run guest` produces `build/server.mir`, `server.native`, `server.wasm`, and `server.mjs`. It builds from source without the playground binaries.
- `npm run test:native` runs the Linux executable against [five loopback transcripts](cases.json) in a temporary directory.
- `npm test` checks the same transcripts in workerd. It also parks a partial command while a second connection commits a change, starts a new workerd with the same SQLite directory, checks room isolation, and exercises protocol limits. A test-only HTTP entrypoint drives private TCP connections through the Worker and object. The test directory is disposable.
- `npm run build` builds the standalone TCP-only entrypoint. `npm run verify` runs all four steps in order. The dry run checks the production bundle locally.

## Protocol

Terminate each command with LF or CRLF. The server rejects ASCII control characters in stored values. An empty value differs from an absent page.

| Request | Reply |
| --- | --- |
| `PING` | `PONG` |
| `GET` | `EMPTY` or `VALUE <bytes>` |
| `PUT <bytes>` | `OK`, `ERR text` or `ERR storage` |
| `QUIT` | `BYE` and EOF |
| Unknown command | `ERR command` |

A connection stops after 64 commands. A line longer than 1,024 bytes excluding LF gets `ERR length` and EOF. The object admits up to eight sessions. A blocked descriptor has a 15-second readiness timeout. Public TCP clients share the page in room `main`. For a trusted private binding named `RATTLE`, a caller can use `env.RATTLE.connect("server.internal:7000", { allowHalfOpen: true })`.

The [demo Worker](../src/index.ts) exports this TCP handler alongside the website. [Each public terminal command](../src/tcp.ts) uses the Worker's own TCP service binding. External clients reach the same handler through a [Spectrum application](https://developers.cloudflare.com/spectrum/how-to/route-traffic-to-a-worker/). [Deploy the combined site](../README.md#deploy-observe-and-benchmark) from the parent directory. The standalone build and tests here do not configure public ingress.

## How the Minecraft design maps to Rattle

[Guy Bedford and Mitch Foley's post](https://blog.cloudflare.com/rust-workers-emscripten-target/) describes Emscripten's Node socket layer, cooperative scheduling, and the Pumpkin server's persistent world. This example follows the JSPI design in that article.

1. **Compilation.** The [in-tree backend](../../../compiler/backend/codegen/emscripten) decodes Rattle's checked MIR verdict, resolves the reachable generic functions with the compiler's layout library, and emits C. Emscripten links the guest and libc into one Wasm memory and generates an ES module. A small [host hook](../../../compiler/backend/codegen/emscripten/mount.js) handles the bindings that a Rust application might generate with wasm-bindgen.
2. **TCP ingress.** The [Worker](worker.ts) forwards both directions of the socket to the named object's [connect handler](https://developers.cloudflare.com/durable-objects/api/base/). `handleAsNodeConnection` dispatches to a `node:net` server registered once per isolate. AsyncLocalStorage directs the accepted stream to that invocation's Emscripten `NODERAWSOCKETS` listener. Rattle itself calls bind, listen, accept, read and send.
3. **Cooperative work.** Each connection gets a fresh Wasm instance with an 8 MiB cap. That isolates stacks, thread locals, descriptors and guest memory when JSPI suspends a call. The [runtime](../../../compiler/backend/codegen/emscripten/runtime.h) parks in `epoll_wait` on unavailable I/O. The host yields to the event loop every eight sends even if sockets stay ready. This uses one event loop with bounded sessions, without a Tokio runtime or OS threads.
4. **Persistence.** Emscripten's NODEFS mounts only the room's working directory. [worker-fs-mount and durable-object-fs](mount.ts) store its files in SQLite. The Rattle command writes `next`, syncs, closes and renames it to `page`. These file operations run synchronously with no scheduling point between them. The host waits for `storage.sync()` before sending a reply. A restart creates new Wasm instances and mounts the same files. Only the files persist, so clients reconnect after a restart.

## Trust boundary

The guest goes through `bodies`, `theorem`, and `verdict --mir`. The separate Linux verdict is the reference for behavior. The new emitter is built with `--unproved`. Rattle's native proof does not extend to the C translation, Emscripten, Worker glue, or storage. This backend preserves the 64-bit Linux MIR layout within 32-bit Wasm memory. It implements a subset of MIR and Linux I/O, with single-threaded atomics, IPv4 TCP, and flat filenames. Unsupported operations can fail during lowering or linking. Use trusted programs only.
