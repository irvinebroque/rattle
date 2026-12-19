const el = id => document.getElementById(id);
const art = document.querySelector(".tcp-art");
const traffic = el("traffic");
const status = el("tcp-online");
const input = el("tcp-input");
const terminal = el("show-log");
const source = el("show-source");
const trace = el("show-trace");
let count = 0;
let busy = false;

function append(parent, tag, text, className) {
  const line = document.createElement(tag);
  line.className = className;
  line.textContent = text;
  parent.append(line);
  return line;
}

function panel(selected) {
  for (const button of [terminal, source, trace]) {
    el(button.getAttribute("aria-controls")).hidden = button !== selected;
    button.setAttribute("aria-pressed", String(button === selected));
  }
  if (selected === terminal) traffic.scrollTop = traffic.scrollHeight;
}

function animate(file) {
  art.classList.remove("sending", "file");
  // Restart the packet animation when two connections run back-to-back.
  art.getBoundingClientRect();
  art.classList.toggle("file", file);
  art.classList.add("sending");
}

function formatCall(event) {
  if (event.call === "open" && event.result === -2) return `open(${event.path}) → ENOENT (-2)`;
  if (event.call === "storage.sync") return "storage.sync()  ·  Durable Object";
  if (event.call === "epoll_wait") return `epoll_wait  ·  waiting on fd ${event.fd}`;
  if (event.call === "ready") return `epoll_wait  ·  fd ${event.fd} → ${event.result}`;
  const args = event.path ? [event.path, event.to].filter(Boolean).join(", ") : event.fd < 0 ? "" : event.fd;
  return `${event.call}(${args}) → ${event.result}`;
}

function showReport({ passed, checks, events, bytes, replies }) {
  const result = el("trace-result");
  const body = el("trace-body");
  result.className = passed ? "verified" : "unverified";
  if (passed) {
    result.textContent = `✓  ${bytes} ${bytes === 1 ? "byte" : "bytes"} matched on both reads`;
    const step = (client, title, detail) => {
      const row = append(body, "div", "", "trace-step");
      append(row, "span", client, "client");
      append(row, "strong", title, "");
      append(row, "div", detail, "");
    };
    step("A", "Found no file, then waited", "open(page) → ENOENT · epoll_wait");
    step("B", "Saved the file while A waited", "open → write → fsync → close → rename");
    append(body.lastChild, "div", "storage.sync() → OK", "");
    step("A", "Resumed and read the file", replies.resume.split("\n")[0]);
    step("C", "Reopened it in a fresh Wasm instance", replies.reopen.split("\n")[0]);
  } else {
    const failures = Object.keys(checks).filter(key => !checks[key]);
    result.textContent = "Couldn’t verify " + failures.join(", ") + ". Inspect the calls below.";
  }
  const log = append(body, "details", "", "trace-log");
  append(log, "summary", `Inspect all ${events.length} events`, "");
  for (const event of events) {
    const line = append(log, "div", "", "");
    append(line, "span", "ABC"[event.session - 1], "");
    append(line, "code", formatCall(event), "");
  }
}

async function experiment(value) {
  const result = el("trace-result");
  result.className = "";
  result.textContent = "Opening an isolated Durable Object…";
  el("trace-body").replaceChildren();
  el("tcp-trace").scrollTop = 0;
  animate(true);
  try {
    const response = await fetch("/api/posix", { method: "POST", body: value, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("Request failed");
    showReport(await response.json());
  } catch {
    result.className = "unverified";
    result.textContent = "Couldn’t complete the run. Try again with a single line of text.";
  }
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
  animate(line === "GET" || line.startsWith("PUT "));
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

async function run(line, { reconnect = false, initial = false, demo = false } = {}) {
  if (busy) return;
  busy = true;
  const controls = [el("run-posix"), el("write-message"), el("read-message"), el("tcp-command").querySelector("button")];
  for (const button of controls) button.disabled = true;
  if (!initial) {
    panel(demo ? trace : terminal);
    if (matchMedia("(max-width: 880px)").matches) {
      document.querySelector(".tcp-right").scrollIntoView({ block: "nearest" });
    }
  }
  try {
    if (demo) return await experiment(line);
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
  for (const button of [terminal, source, trace]) button.onclick = () => panel(button);
  renderSource(el("tcp-source"));
  el("message-form").onsubmit = event => {
    event.preventDefault();
    void run(el("message").value, { demo: true });
  };
  el("write-message").onclick = () => {
    if (el("message-form").reportValidity()) void run("PUT " + el("message").value, { reconnect: true });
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
  void run("PING", { initial: true });
}
