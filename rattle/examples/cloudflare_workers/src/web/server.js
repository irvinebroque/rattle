import { activity, describeEvent, draw, sourceLine } from "./server-trace.js";

const el = id => document.getElementById(id);
const views = [...document.querySelectorAll(".tcp-views button")];
const rows = el("trace-body");
const events = el("live-events");
const trace = el("show-trace");
const source = el("tcp-source");
const note = el("demo-note");
const initialNote = note.textContent;
const fullNote = "This room has eight tabs. Wait for a space or start a new room.";
const message = el("message");
const submit = el("send-message");
const roomStatus = el("room-status");
const encoder = new TextEncoder();

function append(parent, tag, text, className = "") {
  const line = document.createElement(tag);
  line.className = className;
  line.textContent = text;
  parent.append(line);
  return line;
}

function panel(selected) {
  for (const button of views) {
    el(button.getAttribute("aria-controls")).hidden = button !== selected;
    button.setAttribute("aria-pressed", String(button === selected));
  }
  if (selected === trace) {
    const table = el("tcp-trace");
    const row = rows.querySelector("[aria-current]");
    table.scrollTop = row ? row.offsetTop - table.clientHeight / 2 : table.scrollHeight;
  }
  if (selected === el("show-source")) {
    const line = source.querySelector("[aria-current]");
    if (line) source.scrollTop = line.offsetTop - source.firstChild.offsetTop - source.clientHeight / 2;
  }
}

function roomId(hash) {
  const shared = hash.slice("server/".length);
  const valid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  if (valid.test(shared)) return shared;
  // Only the room key is shared locally. Every tab connects independently.
  const id = crypto.randomUUID();
  try {
    const saved = localStorage.getItem("rattle-room");
    if (valid.test(saved)) return saved;
    localStorage.setItem("rattle-room", id);
  } catch { /* The URL still works when browser storage is unavailable. */ }
  return id;
}

function showMessage(text, delivery) {
  const value = el("saved-value");
  value.classList.toggle("empty", text === null);
  value.textContent = text ?? "No message yet";
  value.scrollTop = 0;
  const n = text === null ? 0 : encoder.encode(text).length;
  el("saved-count").textContent = n ? n + (n === 1 ? " byte" : " bytes") : "";
  el("delivery").textContent = delivery;
}

function liveDemo(renderSource, hash) {
  const key = roomId(hash);
  const link = new URL("#server/" + key, location.href);
  history.replaceState(null, "", link);
  el("tcp-link").href = link.href;
  el("open-tab").href = link.href;
  el("copy-room").textContent = "Copy room link";
  el("copy-room").onclick = async () => {
    try {
      await navigator.clipboard.writeText(link.href);
      el("copy-room").textContent = "Link copied";
      setTimeout(() => el("copy-room").textContent = "Copy room link", 1800);
    } catch {
      note.textContent = "Copy this room’s URL from the address bar.";
    }
  };
  el("new-room").onclick = () => {
    const id = crypto.randomUUID();
    try { localStorage.setItem("rattle-room", id); } catch {}
    location.hash = "server/" + id;
  };
  let socket, retry, me, flow, pending;
  let clients = [];
  let delay = 700;
  let sequence = 0;
  const listeners = new AbortController();
  const { signal } = listeners;
  const file = el("tcp-file");

  function resetTrace() {
    sequence = 0;
    trace.disabled = true;
    el("event-count").textContent = "";
    rows.replaceChildren();
    events.replaceChildren();
    renderSource(source);
    panel(el("show-diagram"));
  }

  function inspect(row) {
    rows.querySelector("[aria-current]")?.removeAttribute("aria-current");
    row.setAttribute("aria-current", "true");
    renderSource(source, true);
    const hint = row.dataset.source;
    const line = hint && [...source.children].find(el => el.textContent.includes(hint));
    line?.setAttribute("aria-current", "true");
  }

  function record(batch) {
    const table = el("tcp-trace");
    const following = table.scrollHeight - table.scrollTop - table.clientHeight < 30;
    const entries = new Map();
    for (const event of batch) {
      const row = append(rows, "tr", "");
      const [call, result] = describeEvent(event);
      row.dataset.source = sourceLine(event, batch) || "";
      append(row, "td", String(++sequence));
      append(row, "td", event.session ? "Tab " + event.session : "Server");
      append(append(row, "td", ""), "button", call);
      append(row, "td", result);
      row.onclick = () => { inspect(row); panel(el("show-source")); };
      entries.set(event, row);
      if (rows.childElementCount > 200) rows.firstChild.remove();
    }
    trace.disabled = false;
    el("event-count").textContent = rows.childElementCount;
    if (following && !table.hidden) table.scrollTop = table.scrollHeight;
    const summary = activity(batch);
    for (const [name, text, event] of summary.lines) {
      const item = append(events, "li", "");
      const button = append(item, "button", "");
      append(button, "code", name);
      append(button, "span", text);
      button.onclick = () => { inspect(entries.get(event)); panel(trace); };
      if (events.childElementCount > 3) events.firstChild.remove();
    }
    if (summary.flow) {
      flow = summary.flow;
      draw(clients, me, flow);
    }
  }

  function connection(label, ready = false) {
    roomStatus.classList.toggle("connected", ready);
    roomStatus.textContent = label;
    submit.disabled = !ready || pending !== undefined;
    el("open-tab").hidden = clients.length >= 8;
    el("open-tab").textContent = clients.length > 1 ? "Open another tab ↗" : "Open second tab ↗";
  }

  function receive(frame) {
    if (frame.type === "events") record(frame.events);
    if (frame.type === "ready") {
      me = frame.id;
      if (note.textContent === fullNote) note.textContent = initialNote;
      delay = 700;
      showMessage(frame.page, frame.page === null ? "Send a message to create the file." : "Read from SQLite on connect");
    }
    if (frame.type === "presence") {
      const gone = clients.find(id => !frame.clients.includes(id));
      if (gone) {
        flow = undefined;
        const item = append(events, "li", "");
        append(item, "code", "CLOSE");
        append(item, "span", "Tab " + gone + " disconnected");
        if (events.childElementCount > 3) events.firstChild.remove();
      }
      clients = frame.clients;
      connection("Live · " + clients.length + (clients.length === 1 ? " tab" : " tabs"), true);
      draw(clients, me, flow);
    }
    if (frame.type === "message") {
      if (frame.via === "OK") {
        if (message.value === pending) message.value = "";
        pending = undefined;
        submit.disabled = false;
        note.textContent = initialNote;
      }
      const delivery = frame.via === "OK" ? "Saved by you · PUT" :
        frame.from ? "Received from Tab " + frame.from + " · UPDATE" : "Received from Rattle · UPDATE";
      showMessage(frame.text, delivery);
    }
  }

  function connect() {
    if (socket || signal.aborted) return;
    connection("Connecting…");
    const url = new URL("/api/live", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const current = socket = new WebSocket(url, ["rattle", "room." + key]);
    current.onmessage = event => {
      if (current === socket) receive(JSON.parse(event.data));
    };
    current.onclose = event => {
      if (current !== socket) return;
      socket = undefined;
      if (pending !== undefined) note.textContent = "Connection lost. Check the saved message before sending again.";
      pending = undefined;
      clients = [];
      flow = undefined;
      draw(clients);
      if (event.code === 1013) {
        note.textContent = fullNote;
        delay = 10000;
      }
      connection(event.code === 1013 ? "Room full" : "Reconnecting…");
      retry = setTimeout(connect, delay);
      delay = Math.min(10000, delay * 2);
    };
  }

  function disconnect() {
    clearTimeout(retry);
    const previous = socket;
    socket = undefined;
    pending = undefined;
    previous?.close();
  }

  resetTrace();
  message.value = "";
  message.setCustomValidity("");
  note.textContent = initialNote;
  file.textContent = "page";
  el("tcp-diagram").classList.remove("kept");
  draw([]);
  showMessage(null, "Connecting to Rattle…");
  for (const view of views) view.onclick = () => panel(view);
  message.oninput = () => {
    message.setCustomValidity(encoder.encode(message.value).length > 640 ? "Use at most 640 UTF-8 bytes." :
      /[\x00-\x1f\x7f]/.test(message.value) ? "Use a single line without control characters." : "");
  };
  el("message-form").onsubmit = event => {
    event.preventDefault();
    if (submit.disabled || socket?.readyState !== WebSocket.OPEN) return;
    pending = message.value;
    submit.disabled = true;
    socket.send(pending);
  };
  window.addEventListener("pagehide", disconnect, { signal });
  window.addEventListener("pageshow", connect, { signal });
  connect();
  return { dispose() { listeners.abort(); disconnect(); } };
}

async function replayLinux() {
  const button = el("run-linux");
  const status = el("linux-status");
  const results = el("linux-results");
  const titles = ["Create and read", "Replace the file", "Reject a control character", "Save an empty file", "Close mid-command"];
  button.disabled = true;
  status.className = "";
  status.textContent = "Running on Workers…";
  results.replaceChildren();
  try {
    const response = await fetch("/api/posix/linux", { method: "POST", signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("Replay failed");
    const cases = await response.json();
    const passed = cases.filter(row => row.passed).length;
    status.textContent = `${passed} of ${cases.length} matched`;
    status.classList.toggle("failure", passed !== cases.length);
    for (const [index, row] of cases.entries()) {
      const item = append(results, "details", "", "");
      const title = append(item, "summary", titles[index] || "Session " + (index + 1), "");
      append(title, "span", row.passed ? "Match" : "Mismatch", row.passed ? "" : "failure");
      append(item, "code", "Client → " + JSON.stringify(row.request), "");
      append(item, "code", "Linux ← " + JSON.stringify(row.expected), "");
      append(item, "code", "Workers ← " + JSON.stringify(row.actual), "");
    }
  } catch {
    status.className = "failure";
    status.textContent = "Replay failed. Please retry.";
  } finally {
    button.disabled = false;
  }
}

const traffic = el("traffic");
const status = el("tcp-online");
const input = el("tcp-input");
let count = 0;
let busy = false;

function state(label, kind) {
  status.className = kind;
  status.textContent = label;
}

async function exchange(line) {
  const session = append(traffic, "div", "", "exchange");
  if (traffic.childElementCount > 20) traffic.firstElementChild.remove();
  const heading = append(session, "div", "Connection " + String(++count).padStart(2, "0"), "tcp-connection");
  const duration = append(heading, "span", "Sending…", "duration");
  append(session, "div", line, "tcp-out");
  traffic.scrollTop = traffic.scrollHeight;
  state("Sending", "waiting");
  const start = performance.now();
  try {
    const response = await fetch("/api/tcp", { method: "POST", body: line, signal: AbortSignal.timeout(10000) });
    const text = await response.text();
    if (!response.ok) throw new Error(response.status === 413 ? "Command exceeds 1,024 bytes." : "No reply. Please try again.");
    const reply = text.replace(/\n$/, "");
    duration.textContent = Math.round(performance.now() - start) + " ms · closed";
    append(session, "div", reply, reply.startsWith("ERR ") ? "tcp-error" : "tcp-in");
    state("Online", "live");
    return reply;
  } catch (error) {
    duration.textContent = "Failed";
    state("Retry", "offline");
    append(session, "div", error.name === "TimeoutError" ? "Timed out. Please try again." : error.message, "tcp-error");
  } finally {
    traffic.scrollTop = traffic.scrollHeight;
  }
}

async function run(line, reconnect = false) {
  if (busy) return;
  busy = true;
  const controls = [el("write-message"), el("read-message"), el("tcp-command").querySelector("button")];
  for (const button of controls) button.disabled = true;
  try {
    const first = await exchange(line);
    if (reconnect && first === "OK") {
      const read = await exchange("GET");
      if (read !== undefined) {
        const same = read === "VALUE " + line.slice(4);
        append(traffic.lastElementChild, "div", same ? "✓  Message survived the reconnect" : "The shared file changed between connections.", same ? "tcp-saved" : "tcp-changed");
        traffic.scrollTop = traffic.scrollHeight;
      }
    }
  } finally {
    busy = false;
    for (const button of controls) button.disabled = false;
  }
}

export function mountServer(renderSource, hash) {
  const room = liveDemo(renderSource, hash);
  if (count) return room;
  el("public-form").onsubmit = event => {
    event.preventDefault();
    void run("PUT " + el("public-message").value, true);
  };
  el("run-linux").onclick = replayLinux;
  el("read-message").onclick = () => void run("GET");
  el("tcp-command").onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    const line = input.value;
    input.value = "";
    void run(line);
  };
  const copy = el("copy-tcp");
  copy.onclick = async () => {
    const code = copy.querySelector("code");
    try {
      await navigator.clipboard.writeText(code.textContent);
      copy.classList.add("copied");
      copy.setAttribute("aria-label", "Copied");
      setTimeout(() => {
        copy.classList.remove("copied");
        copy.setAttribute("aria-label", "Copy the netcat command");
      }, 1800);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };
  void run("PING");
  return room;
}
