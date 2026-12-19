// Each frame is the state after a single observation. The listener and
// epoll belong to the room (session 0). A later accept can reuse an fd.
export const names = ["Server", "Alice", "Bob", "Charlie"];

export function traceFrames(events, { watch, commit, notify, idle, reopen }) {
  const positions = [watch, commit, notify, idle, reopen];
  if (!positions.every((index, n) => Number.isInteger(index) && events[index] && index > (positions[n - 1] ?? -1))) {
    throw new Error("Incomplete trace");
  }
  const clients = ["A", "B", "C"].map(name => ({ name, label: "Idle", bytes: 0 }));
  let file = "No file";
  let phase = 0;
  const frames = events.map(({ session, call, fd, result, path }, index) => {
    const client = clients[session - 1];
    const socket = client?.socket === fd;
    const disk = client?.file === fd;
    let op = "";
    let source = "";
    let returning = false;
    if (session === 2 && phase === 0) phase = 1;
    if (index > commit && index <= notify && session === 1 && call === "send") phase = 2;
    if (index > notify && call === "close" && socket) phase = 3;
    if (session === 3) phase = 4;
    switch (call) {
      case "wasm.start":
        source = "fn main(";
        break;
      case "socket":
      case "bind":
      case "listen":
        source = "TcpListener::bind";
        break;
      case "epoll_create1":
        source = "linux::epoll_create1";
        break;
      case "epoll_ctl":
        source = "linux::epoll_ctl_add";
        break;
      case "epoll_wait":
      case "ready":
        source = "linux::epoll_wait";
        break;
      case "accept":
        client.socket = result;
        client.label = "TCP";
        source = "listener.accept";
        break;
      case "open":
        if (result >= 0) client.file = result;
        op = "open";
        source = path === "next" ? "File::create(" : "File::open(";
        break;
      case "read":
        if (disk) {
          client.bytes += result;
          op = "read";
          source = "file.read(";
          returning = true;
        } else if (socket) {
          client.label = session === 1 ? (index < watch ? "WATCH" : "QUIT") : session === 2 ? "PUT" : "GET";
          source = "client.socket.read(";
        }
        break;
      case "write":
        if (disk) {
          client.bytes += result;
          file = "next · " + client.bytes + " B";
          op = "write";
          source = "file.write_all(";
        }
        break;
      case "fsync":
        source = "file.sync_all(";
        op = "fsync";
        break;
      case "close":
        if (disk) {
          client.file = undefined;
          op = "close";
          if (session === 2) source = "file.close(";
        } else if (socket) {
          client.socket = undefined;
          client.label = "Closed";
          source = "receive(&mut client";
        }
        break;
      case "rename":
        file = "page · " + client.bytes + " B";
        op = "rename";
        source = "std::fs::rename(";
        break;
      case "storage.sync":
        op = "sync";
        source = "notify(others, value)";
        break;
      case "send":
        returning = true;
        if (session === 1 && index <= watch) {
          client.label = "Watching";
          source = 'write_all(b"WATCHING';
        } else if (session === 1 && client.label !== "QUIT") {
          client.label = "UPDATE";
          source = index === notify ? "socket.write_all(value)" : "update(&mut peer.socket";
        } else if (session === 2 && client.label === "PUT") {
          client.label = "OK";
          source = 'write_all(b"OK';
        } else if (session === 3 && client.file !== undefined) {
          client.label = "VALUE";
          source = "show(&mut client.socket";
        } else {
          client.label = "BYE";
          source = 'write_all(b"BYE';
        }
        break;
    }
    const active = clients.filter(c => c.socket !== undefined).map(c => c.name);
    return {
      client: client?.name, labels: clients.map(c => c.label), bytes: client?.bytes, op, source,
      returning, file, phase, active, connected: client?.socket !== undefined,
    };
  });
  return { frames, positions };
}

export function describeEvent({ call, result, fd, path, to }) {
  if (call === "wasm.start") return ["wasm.start", "server started"];
  if (call === "wasm.exit") return ["wasm.exit", "exit " + result];
  if (call === "epoll_wait") return [`epoll_wait · fd ${fd}`, "waiting"];
  if (call === "ready") return [`epoll_wait · fd ${fd}`, result + " ready"];
  if (call === "storage.sync") return ["storage.sync()", "committed"];
  const args = path ? [path, to].filter(Boolean).join(", ") : fd < 0 ? "" : fd;
  return [`${call}(${args})`, call === "open" && result === -2 ? "ENOENT" : String(result)];
}
