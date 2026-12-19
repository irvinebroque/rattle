import { describeEvent, names, traceFrames } from "./server-trace.js";

const el = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
const views = all(".tcp-views button");
const steps = all(".trace-step");
const clients = all(".tcp-client");
const diagram = el("show-diagram");
const trace = el("show-trace");
const source = el("show-source");
const replay = el("replay-trace");
const note = el("demo-note");
const initialNote = note.textContent;
const explanations = [
  "Rattle adds Alice’s socket to its list of watchers.",
  "Bob writes the file. SQLite commits it while Alice stays connected.",
  "Rattle sends the update to Alice over her open socket. She sends no GET.",
  "Both sockets close. The same server waits for another connection.",
  "Charlie joins later. Rattle opens the file in SQLite and reads Bob’s message.",
];
const form = el("message-form");
const outcome = document.querySelector(".tcp-outcome");
const message = el("message");
const rows = el("trace-body");
const sourceCode = el("tcp-source");
let playback;
let cursor = 0;
let timer;
let nextStep = 0;

function append(parent, tag, text, className = "") {
  const line = document.createElement(tag);
  line.className = className;
  line.textContent = text;
  parent.append(line);
  return line;
}

function panel(selected) {
  pauseReplay();
  for (const button of views) {
    el(button.getAttribute("aria-controls")).hidden = button !== selected;
    button.setAttribute("aria-pressed", String(button === selected));
  }
  if (playback) selectEvent(cursor);
}

function renderTable(events) {
  const fragment = document.createDocumentFragment();
  for (const [index, event] of events.entries()) {
    const [call, result] = describeEvent(event);
    const row = append(fragment, "tr", "");
    append(row, "td", String(index + 1).padStart(2, "0"));
    append(row, "td", names[event.session]);
    const select = append(append(row, "td", ""), "button", call);
    select.setAttribute("aria-label", `Inspect event ${index + 1}, ${call}`);
    append(row, "td", result);
  }
  rows.replaceChildren(fragment);
  el("event-count").textContent = events.length;
  trace.disabled = false;
}

function center(container, row) {
  container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientHeight / 2;
}

function selectEvent(index) {
  const { frames, events, milestones } = playback;
  cursor = index;
  const frame = frames[index];
  const [call, result] = describeEvent(events[index]);
  el("event-label").textContent = `${index + 1}/${events.length} · ${names[events[index].session]} · ${call} → ${result}`;
  el("event-prev").disabled = index === 0;
  el("event-next").disabled = index === events.length - 1;
  steps.forEach((step, i) => step.setAttribute("aria-pressed", String(i === frame.phase)));
  clients.forEach((node, i) => {
    node.classList.toggle("current", frame.connected && "ABC"[i] === frame.client);
    el("wire-" + "ABC"[i]).classList.toggle("connected", frame.active.includes("ABC"[i]));
    node.querySelector(".cmd").textContent = frame.labels[i];
  });
  if (!frame.connected) el("tcp-flow").removeAttribute("d");
  else el("tcp-flow").setAttribute("d", el("wire-" + frame.client).getAttribute("d"));
  el("tcp-diagram").classList.toggle("kept", index >= milestones.commit);
  el("trace-result").classList.toggle("pending", index < milestones.commit);
  el("result-label").textContent = index < milestones.commit ? "Your message"
    : index < milestones.notify ? "Saved in SQLite"
    : index < milestones.reopen ? "Delivered to Alice"
    : "Alice and Charlie got the same message";
  el("tcp-clients").textContent = frame.active.length === 1 ? "1 client" : frame.active.length + " clients";
  note.textContent = explanations[frame.phase];
  el("tcp-diagram").classList.toggle("returning", frame.returning);
  el("tcp-storage").classList.toggle("active", !!frame.op);
  el("tcp-op").textContent = frame.op;
  el("tcp-file").textContent = frame.file;
  rows.querySelector("[aria-current]")?.removeAttribute("aria-current");
  const row = rows.children[index];
  row.setAttribute("aria-current", "true");
  if (!el("tcp-trace").hidden) center(el("tcp-trace"), row);
  sourceCode.querySelector("[aria-current]")?.removeAttribute("aria-current");
  if (frame.source) {
    const line = [...sourceCode.children].find(node => node.textContent.includes(frame.source));
    if (line) {
      line.setAttribute("aria-current", "true");
      if (!el("tcp-code").hidden) center(sourceCode, line);
    }
  }
}

function playLabel(text) {
  replay.querySelector("span").textContent = text;
  replay.classList.toggle("playing", !!timer);
}

export function pauseReplay() {
  if (!timer) return;
  clearTimeout(timer);
  timer = undefined;
  playLabel("Resume");
}

function inspect(index) {
  pauseReplay();
  nextStep = 0;
  playLabel("Replay run");
  selectEvent(index);
}

// The pauses are reading time. The positions come from this run's
// verified observations, including the send on Alice's open socket.
function advance() {
  selectEvent(playback.positions[nextStep++]);
  if (nextStep === playback.positions.length) {
    nextStep = 0;
    timer = undefined;
    playLabel("Replay run");
  } else {
    timer = setTimeout(advance, cursor === playback.milestones.notify ? 2450 : 1650);
    playLabel("Pause");
  }
}

function reset(renderSource) {
  pauseReplay();
  playback = undefined;
  nextStep = 0;
  playLabel("Replay run");
  panel(diagram);
  el("event-step").hidden = outcome.hidden = trace.disabled = true;
  form.hidden = false;
  note.textContent = initialNote;
  note.className = "";
  el("trace-result").className = "";
  el("saved-value").textContent = "";
  el("saved-count").textContent = "";
  el("event-label").textContent = "";
  el("event-count").textContent = "";
  rows.replaceChildren();
  el("tcp-diagram").classList.remove("returning", "kept");
  el("tcp-clients").textContent = "WebAssembly";
  for (const wire of all(".wire")) wire.classList.remove("connected");
  el("tcp-flow").removeAttribute("d");
  el("tcp-storage").classList.remove("active");
  el("tcp-op").textContent = "";
  el("tcp-file").textContent = "page";
  clients.forEach((node, i) => {
    node.classList.remove("current");
    node.querySelector(".cmd").textContent = ["WATCH", "PUT", "GET"][i];
  });
  steps.forEach(step => {
    step.disabled = true;
    step.removeAttribute("aria-pressed");
    if (step.hasAttribute("data-read")) step.querySelector("code").textContent = "open → read";
  });
  renderSource(sourceCode);
}

async function experiment(renderSource) {
  reset(renderSource);
  const value = message.value;
  const submit = el("run-posix");
  submit.disabled = message.readOnly = true;
  note.textContent = "Opening three TCP connections in an isolated Durable Object…";
  try {
    const response = await fetch("/api/posix", { method: "POST", body: value, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("Run failed");
    const { passed, checks, events, bytes, replies, milestones } = await response.json();
    renderTable(events);
    if (!passed) {
      note.className = "failure";
      note.textContent = "Couldn’t verify " + Object.keys(checks).filter(key => !checks[key]).join(", ") + ". Inspect the trace or retry.";
      panel(trace);
      return;
    }
    const { frames, positions } = traceFrames(events, milestones);
    renderSource(sourceCode, true);
    cursor = positions[0];
    playback = { frames, positions, events, milestones };
    steps.forEach((step, i) => {
      step.disabled = false;
      if (step.hasAttribute("data-read")) step.querySelector("code").textContent = "read → " + frames[positions[i]].bytes + " B";
    });
    el("saved-value").textContent = replies.reopen.slice("VALUE ".length, -"\nBYE\n".length);
    el("saved-count").textContent = bytes === 1 ? "· 1 byte" : "· " + bytes + " bytes";
    el("trace-result").className = "verified";
    form.hidden = true;
    outcome.hidden = el("event-step").hidden = false;
    panel(diagram);
    if (document.hidden || el("server").hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      inspect(positions.at(-1));
    } else {
      advance();
    }
    if (!el("server").hidden && !document.hidden) {
      replay.focus({ preventScroll: true });
      if (matchMedia("(max-width: 880px)").matches) {
        document.querySelector(".tcp-demo").scrollIntoView({ block: "nearest" });
      }
    }
  } catch {
    reset(renderSource);
    note.className = "failure";
    note.textContent = "Couldn’t complete the run. Try again with a single line of text.";
  } finally {
    submit.disabled = message.readOnly = false;
  }
}

function mountExperiment(renderSource) {
  renderSource(sourceCode);
  for (const button of views) button.onclick = () => panel(button);
  steps.forEach((step, i) => {
    step.onclick = () => inspect(playback.positions[i]);
  });
  el("event-prev").onclick = () => inspect(cursor - 1);
  el("event-next").onclick = () => inspect(cursor + 1);
  rows.onclick = event => {
    const row = event.target.closest("tr");
    if (row && playback) inspect(row.sectionRowIndex);
  };
  replay.onclick = () => {
    if (timer) return pauseReplay();
    panel(diagram);
    advance();
  };
  el("new-run").onclick = () => {
    reset(renderSource);
    message.focus();
    message.select();
  };
  message.oninput = () => {
    const bytes = new TextEncoder().encode(message.value);
    message.setCustomValidity(bytes.length > 640 ? "Use at most 640 UTF-8 bytes." :
      bytes.some(b => b < 32 || b === 127) ? "Use a single line without control characters." : "");
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!el("run-posix").disabled) void experiment(renderSource);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pauseReplay();
  });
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

export function mountServer(renderSource) {
  if (count) return;
  mountExperiment(renderSource);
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
}
