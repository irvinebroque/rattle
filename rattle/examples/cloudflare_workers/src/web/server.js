const el = id => document.getElementById(id);
const art = document.querySelector(".tcp-art");
const traffic = el("traffic");
const status = el("tcp-online");
const input = el("tcp-input");
const terminal = el("show-log");
const source = el("show-source");
let count = 0;
let busy = false;

function append(parent, tag, text, className) {
  const line = document.createElement(tag);
  line.className = className;
  line.textContent = text;
  parent.append(line);
  return line;
}

function panel(code) {
  el("tcp-console").hidden = code;
  el("tcp-code").hidden = !code;
  terminal.setAttribute("aria-pressed", String(!code));
  source.setAttribute("aria-pressed", String(code));
  if (!code) traffic.scrollTop = traffic.scrollHeight;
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
  art.classList.remove("sending", "file");
  // Restart the packet animation when two connections run back-to-back.
  art.getBoundingClientRect();
  art.classList.toggle("file", line === "GET" || line.startsWith("PUT "));
  art.classList.add("sending");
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

async function run(line, { reconnect = false, initial = false } = {}) {
  if (busy) return;
  busy = true;
  const controls = [el("write-message"), el("read-message"), el("tcp-command").querySelector("button")];
  for (const button of controls) button.disabled = true;
  if (!initial) {
    panel(false);
    if (matchMedia("(max-width: 880px)").matches) {
      document.querySelector(".tcp-right").scrollIntoView({ block: "nearest" });
    }
  }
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
  terminal.onclick = () => panel(false);
  source.onclick = () => panel(true);
  renderSource(el("tcp-source"));
  el("message-form").onsubmit = event => {
    event.preventDefault();
    void run("PUT " + el("message").value, { reconnect: true });
  };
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
