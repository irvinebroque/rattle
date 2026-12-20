// Consume the observations from each turn of Rattle's epoll loop. Keep the
// raw calls accessible even after the activity list has moved on.
export function activity(events) {
  const lines = [];
  let flow;
  const opened = events.find(e => e.call === "open" && e.path === "page");
  if (opened) {
    const reads = events.filter(e => e.call === "read" && e.fd === opened.result && e.result > 0);
    const bytes = reads.reduce((n, e) => n + e.result, 0);
    const id = opened.session;
    const subscribed = events.find(e => e.session === id && e.call === "send" && e.result > 0);
    if (subscribed) lines.push(["WATCH", `Tab ${id} subscribed`, subscribed]);
    lines.push(["GET", opened.result === -2 ? `Tab ${id} found no file` : `Tab ${id} read ${bytes} B`, reads.at(-1) || opened]);
    flow = { reader: id, bytes, empty: opened.result === -2 };
  }
  const commit = events.find(e => e.call === "storage.sync");
  if (commit) {
    const writes = events.filter(e => e.call === "write" && e.result > 0);
    const bytes = writes.reduce((n, e) => n + e.result, 0);
    const writer = commit.session;
    const updates = new Map();
    for (const event of events.slice(events.indexOf(commit) + 1)) {
      if (event.call === "send" && event.session !== writer && event.result > 0) {
        if (!updates.has(event.session)) updates.set(event.session, []);
        updates.get(event.session).push(event);
      }
    }
    lines.push(["PUT", `Tab ${writer} wrote ${bytes} B`, writes.at(-1) || commit]);
    lines.push(["SYNC", "SQLite committed the file", commit]);
    for (const [id, sends] of updates) {
      lines.push(["UPDATE", `Rattle pushed to Tab ${id}`, sends.at(-2) || sends[0]]);
    }
    flow = { writer, bytes, updates };
  }
  return { flow, lines };
}

const svgNS = "http://www.w3.org/2000/svg";
function svg(parent, tag, attrs, text) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}

export function draw(clients, me, flow) {
  const peers = document.getElementById("tcp-peers");
  peers.replaceChildren();
  const count = clients.length;
  document.getElementById("tcp-clients").textContent = count === 1 ? "1 connection" : count + " connections";
  const storage = document.getElementById("tcp-storage");
  storage.setAttribute("class", flow?.writer ? "saving" : flow?.reader && !flow.empty ? "reading" : "");
  document.getElementById("tcp-op").textContent = flow?.writer ? "sync" : flow?.reader ? "open" : "";
  if (flow) {
    document.getElementById("tcp-file").textContent = flow.empty ? "No file" : "page · " + flow.bytes + " B";
    document.getElementById("tcp-diagram").classList.toggle("kept", !flow.empty);
  }
  const compact = count > 3;
  const spacing = count === 2 ? 152 : Math.min(112, 314 / count);
  clients.forEach((id, i) => {
    const y = 171 + (i - (count - 1) / 2) * spacing - (compact ? 0 : 8);
    const from = compact ? 108 : 134;
    const to = 171 + (i - (count - 1) / 2) * Math.min(18, 52 / count);
    const path = `M${from} ${y} H204 C244 ${y} 226 ${to} 270 ${to} H303`;
    const writing = flow?.writer === id;
    const pushed = flow?.updates?.has(id);
    const reading = flow?.reader === id && !flow.empty;
    const cmd = writing ? "PUT" : pushed ? "UPDATE" : reading ? "GET" : "WATCH";
    const group = svg(peers, "g", { class: "tcp-client", "data-id": id, "data-command": cmd });
    svg(group, "path", { class: "wire " + (writing ? "out" : pushed || reading ? "in" : ""), d: path });
    if (writing || pushed || reading) {
      // A brief pulse marks an observed transfer. Its direction and endpoints
      // come from the socket calls, regardless of when another message arrives.
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const pulse = svg(group, "circle", { r: 4, fill: writing ? "#e75116" : "#16724e", stroke: "white" });
        const motion = svg(pulse, "animateMotion", {
          path, begin: "indefinite", dur: "0.65s", keyPoints: writing ? "0;1" : "1;0", keyTimes: "0;1", calcMode: "linear",
        });
        motion.addEventListener("endEvent", () => pulse.remove(), { once: true });
        motion.beginElement();
      }
    }
    if (!compact) {
      svg(group, "use", { href: "#laptop", transform: `translate(84 ${y}) scale(${count === 1 ? 1 : .79})` });
    }
    svg(group, "text", { x: compact ? 58 : 84, y: compact ? y+5 : y+(count === 1 ? 62 : 48), class: "tcp-name" + (me === id ? " mine" : "") },
      "Tab " + id + (me === id ? " · you" : ""));
    svg(group, "text", { x: 174, y: y-10, class: "cmd" }, cmd);
  });
}

export function sourceLine(event, batch) {
  const { call, fd, path, session } = event;
  const file = batch.find(e => e.call === "open" && e.result === fd);
  if (call === "read") return file ? "file.read(" : "client.socket.read(";
  if (call === "open") return path === "page" ? "File::open(" : "File::create(";
  if (call === "close") return file?.path === "next" ? "file.close(" : "receive(&mut client";
  if (call === "send") {
    const publisher = batch.find(e => e.call === "storage.sync");
    if (publisher) return session === publisher.session ? 'write_all(b"OK' : "update(&mut peer.socket";
    const opened = batch.findIndex(e => e.call === "open" && e.path === "page");
    return opened < 0 || batch.indexOf(event) < opened ? 'write_all(b"WATCHING' : "show(&mut client.socket";
  }
  return {
    "wasm.start": "fn main(", socket: "TcpListener::bind", bind: "TcpListener::bind", listen: "TcpListener::bind",
    epoll_create1: "linux::epoll_create1", epoll_ctl: "linux::epoll_ctl_add", epoll_wait: "linux::epoll_wait",
    ready: "linux::epoll_wait", accept: "listener.accept", write: "file.write_all(", fsync: "file.sync_all(",
    rename: "std::fs::rename(", "storage.sync": "notify(others, value)",
  }[call];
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
