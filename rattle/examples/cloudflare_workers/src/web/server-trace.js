// Descriptors are local to a Wasm instance. Keep the socket, file and
// listener separate even when all three clients receive the same fd numbers.
export function traceFrames(events, { wait, commit, resume, idle, reopen }) {
  const positions = [wait, commit, resume, idle, reopen];
  if (!positions.every((index, n) => Number.isInteger(index) && events[index] && index > (positions[n - 1] ?? -1))) {
    throw new Error("Incomplete trace");
  }
  const clients = ["A", "B", "C"].map(name => ({ name, label: "Idle", bytes: 0 }));
  let file = "No file";
  const running = new Set();
  const frames = events.map(({ session, call, fd, result, path }, index) => {
    const client = clients[session - 1];
    const socket = fd === client.socket;
    const disk = fd === client.file;
    let op = "";
    let source = "";
    let returning = false;
    switch (call) {
      case "wasm.start":
        client.memory = result;
        client.label = "Start";
        running.add(client);
        source = "fn main(";
        break;
      case "wasm.exit":
        client.label = "Closed";
        running.delete(client);
        source = "if run().is_ok()";
        break;
      case "socket":
      case "bind":
      case "listen":
        client.label = "Listen";
        source = "TcpListener::bind";
        break;
      case "accept":
        client.socket = result;
        client.label = "TCP";
        source = "listener.accept";
        break;
      case "epoll_wait":
      case "ready":
        client.label = call === "ready" ? "Ready" : "Waiting";
        source = socket ? "client.read(" : "listener.accept";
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
          client.label = session === 2 ? "PUT" : "GET";
          source = "client.read(";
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
          client.label = "Closed";
        }
        break;
      case "rename":
        file = "page · " + client.bytes + " B";
        op = "rename";
        source = "std::fs::rename(";
        break;
      case "storage.sync":
        op = "sync";
        // The host waits for this barrier before sending Rattle's OK.
        source = 'client.write_all(b"OK';
        break;
      case "send":
        returning = true;
        client.label = "Reply";
        break;
    }
    const phase = session === 3 ? 4 : index === idle ? 3 : session === 2 ? 1 : index > commit ? 2 : 0;
    const memory = running.has(client) ? client.memory : running.values().next().value?.memory;
    return {
      client: client.name, labels: clients.map(c => c.label), bytes: client.bytes, op, source,
      returning, file, phase, memory, active: running.size, exited: call === "wasm.exit",
    };
  });
  return { frames, positions };
}

export function describeEvent({ call, result, fd, path, to }) {
  if (call === "wasm.start") return ["wasm.start", "memory #" + result];
  if (call === "wasm.exit") return ["wasm.exit", "exit " + result];
  if (call === "epoll_wait") return [`epoll_wait · fd ${fd}`, "waiting"];
  if (call === "ready") return [`epoll_wait · fd ${fd}`, result + " ready"];
  if (call === "storage.sync") return ["storage.sync()", "committed"];
  const args = path ? [path, to].filter(Boolean).join(", ") : fd < 0 ? "" : fd;
  return [`${call}(${args})`, call === "open" && result === -2 ? "ENOENT" : String(result)];
}
