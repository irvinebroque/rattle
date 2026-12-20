# One Rattle server per Durable Object

All TCP clients in a room reach a single [Rattle program](src/main.rt). It keeps a listener, a table of connected clients and their subscriptions in memory. Rattle decides who receives each update. The [Worker](worker.ts) supplies sockets and a SQLite-backed working directory. The same program also runs as a Linux process.

## Try it live

[Open the homepage](https://rattle-wasm-echo.roundtrip.workers.dev/) and choose **Open second tab**. Send a message in one tab and watch it arrive in the other. To try the separate public room, open two terminals and run this command in each.

```sh
nc rattle.roundtrip.cloud 7000
```

1. In the first terminal, type `WATCH` and wait for `WATCHING`. Leave the connection open.
2. In the second terminal, type `PUT hello`. The first terminal receives `UPDATE hello` automatically. The second receives `OK`.
3. Type `QUIT` in both. Connect again and type `GET` to read `VALUE hello`, provided nobody else has changed it.

**This file is public, anyone can replace it, and TCP is unencrypted.** You can also publish from the homepage’s **Browser terminal**. It opens a short connection per command, so use an interactive TCP client to keep watching.

## Live rooms

Each [homepage](../src/web/server.html) tab opens a WebSocket at `/api/live`. The room key comes from the URL fragment and travels in the WebSocket handshake. A browser stores its default key locally so opening the homepage twice joins the same room. **Copy room link** invites another browser. Anyone with the link can read or replace the message. **New room** creates a new key.

The [WebSocket bridge](live.ts) opens a dedicated TCP connection per tab via the Durable Object binding. It sends `WATCH` and `GET` on connect. Submitting a line of up to 640 UTF-8 bytes sends `PUT`. Rattle writes the file, waits for a commit, pushes `UPDATE` to the other subscribers and replies `OK` to the writer. Each subscriber receives the bytes from its own TCP stream. The bridge shares the client list and call observations across tabs.

The [diagram](../src/web/server-trace.js) updates when the server returns to `epoll_wait`. Select an activity to inspect the call in **Trace**, then open **main.rt** to see the relevant Rattle code. Each tab retains the latest 200 calls. Closing a tab closes its TCP connection and removes it from the diagram. After a disconnect the browser reconnects, subscribes again and reads the latest message from SQLite. It never automatically resends a write. A Durable Object alarm clears the room after a day with no connected tabs.

## Repeatable TCP checks

The separate [`POST /api/posix` test](../src/experiment.ts) opens three TCP connections through the same Durable Object binding that receives public traffic. Each run gets an isolated room. Its SQLite storage is cleared afterward.

1. Alice sends a complete `WATCH` command. Rattle registers her subscription, sends `WATCHING` and goes back to `epoll_wait`.
2. Bob sends `PUT`. Rattle writes `next`, calls `fsync`, closes the file and renames it to `page`. The host waits for `storage.sync()` before any reply or notification goes out.
3. Rattle sends `UPDATE` and the message down Alice’s open socket. Her client sends no further input until the whole update arrives.
4. Alice and Bob disconnect. Rattle closes both descriptors and waits for the next event on the same listener.
5. Charlie sends `GET`. Rattle opens `page` and reads the message from SQLite. The check compares the actual replies to the supplied UTF-8 bytes.

The [runtime](../../../compiler/backend/codegen/emscripten/runtime.h) records operations at the Emscripten libc boundary. The room tracks accepted sockets until close, so a reused descriptor gets a new session ID. Session 0 refers to the server. The trace checks require a single Wasm startup, one listener, three accepts and a server push on the original socket after the storage commit. The push must precede Alice’s next input.

On success, `milestones` contains zero-based indices into `events` for the subscription acknowledgement, commit, payload send, idle wait and file read. The demo covers a POSIX subset plus Linux epoll. It runs in one active object. A separate test below checks recovery after a restart.

**Replay Linux tests** uses `POST /api/posix/linux` to replay [the fixtures](cases.json) in another isolated room. The [native test](../scripts/native-server.mjs) checks the same bytes over Linux loopback in CI. Only the Workers side runs on demand.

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
- `npm run test:native` keeps one Linux process running through [five loopback transcripts](cases.json), two simultaneous watchers, a rejected update and a reconnect.
- `npm test` checks the same transcripts and multi-client behavior in workerd. It also tests fragmented commands, room isolation, protocol limits and a workerd restart with the same SQLite directory. A test-only HTTP entrypoint drives TCP connections through the Worker and object.
- `npm run build` builds the standalone TCP-only entrypoint. `npm run verify` runs all four steps in order. The dry run checks the production bundle locally.

## Protocol

Terminate each command with LF or CRLF. The server rejects ASCII control characters in stored values. An empty value differs from an absent page.

| Request | Reply |
| --- | --- |
| `PING` | `PONG` |
| `GET` | `EMPTY` or `VALUE <bytes>` |
| `WATCH` | `WATCHING`, then `UPDATE <bytes>` on each successful `PUT` by another client |
| `PUT <bytes>` | `OK`, `ERR text` or `ERR storage` |
| `QUIT` | `BYE` and EOF |
| Unknown command | `ERR command` |

A connection stops after 64 commands. A line longer than 1,024 bytes excluding LF gets `ERR length` and EOF. The room admits up to eight clients. The public service closes idle connections after 60 seconds. Live rooms hold their TCP connections open while the WebSockets are connected, subject to the same command limit. The server drops a slow subscriber if a nonblocking write fails. Reconnect and use `GET` to catch up, then `WATCH` to subscribe again. Public TCP clients share the page in room `main`. For a trusted private binding named `RATTLE`, a caller can use `env.RATTLE.connect("server.internal:7000", { allowHalfOpen: true })`.

The [demo Worker](../src/index.ts) exports this TCP handler alongside the website. [Each public terminal command](../src/tcp.ts) uses the Worker's own TCP service binding. External clients reach the same handler through a [Spectrum application](https://developers.cloudflare.com/spectrum/how-to/route-traffic-to-a-worker/). [Deploy the combined site](../README.md#deploy-observe-and-benchmark) from the parent directory. The standalone build and tests here do not configure public ingress.

## How the Minecraft design maps to Rattle

[Guy Bedford and Mitch Foley's post](https://blog.cloudflare.com/rust-workers-emscripten-target/) describes Emscripten's Node socket layer, cooperative scheduling, and the Pumpkin server's persistent world. This example follows the JSPI design in that article.

1. **Compilation.** The [in-tree backend](../../../compiler/backend/codegen/emscripten) decodes Rattle's checked MIR verdict, resolves the reachable generic functions with the compiler's layout library, and emits C. Emscripten links the guest and libc into one Wasm memory and generates an ES module. A small [host hook](../../../compiler/backend/codegen/emscripten/mount.js) handles the bindings that a Rust application might generate with wasm-bindgen.
2. **TCP ingress.** The [Worker](worker.ts) forwards each socket to the named object's [connect handler](https://developers.cloudflare.com/durable-objects/api/base/). The first connection starts the server. Concurrent arrivals await the same listener. `handleAsNodeConnection` dispatches to a `node:net` server registered once per isolate. AsyncLocalStorage directs the stream to the room’s Emscripten `NODERAWSOCKETS` listener.
3. **Cooperative work.** One Wasm instance per active room has an 8 MiB memory cap. Rattle registers the listener and each client with epoll. The [runtime](../../../compiler/backend/codegen/emscripten/runtime.h) translates packed Linux events for Emscripten. JSPI suspends the stack in `epoll_wait` until a socket becomes ready. Each turn handles an accept or a bounded read. Rattle retains partial commands and handles notifications itself. The host yields every eight sends even if sockets stay ready.
4. **Persistence.** Emscripten’s NODEFS mounts the room's working directory. [worker-fs-mount and durable-object-fs](mount.ts) store files in SQLite. Creating, writing, syncing and renaming the file happen synchronously in one turn. The host awaits `storage.sync()` before sending. The server keeps listening after the last disconnect while the object stays resident. [Eviction](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) discards its memory. The next connection starts a server on the same files.

## Trust boundary

The guest goes through `bodies`, `theorem`, and `verdict --mir`. The separate Linux verdict is the reference for behavior. The new emitter is built with `--unproved`. Rattle's native proof does not extend to the C translation, Emscripten, Worker glue, or storage. This backend preserves the 64-bit Linux MIR layout within 32-bit Wasm memory. It implements a subset of MIR and Linux I/O, with single-threaded atomics, IPv4 TCP, and flat filenames. Unsupported operations can fail during lowering or linking. Use trusted programs only.
