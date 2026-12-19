const element = id => document.getElementById(id);
const stages = [
  ["save", "Write the draft to a staging file."],
  ["cp/named", "Copy the text to a new revision."],
  ["replace/durable", "Sync and rename the publication marker."],
];

function trace(entries = []) {
  element("trace").replaceChildren(...stages.map(([program, description], index) => {
    const entry = entries[index];
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.href = `https://github.com/irvinebroque/rattle/blob/main/rattle/tests/programs/${program}/src/main.rt`;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = `${program} ↗`;
    const status = document.createElement("span");
    status.textContent = entry ? `exit ${entry.exit}` : `0${index + 1}`;
    const detail = document.createElement("div");
    detail.textContent = entry ? entry.calls.join(" → ") : description;
    if (entry) item.className = entry.exit ? "stopped" : "passed";
    item.append(status, link, detail);
    return item;
  }));
}

export function mountEditions() {
  const key = location.hash.match(/^#editions\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/)?.[1] ?? crypto.randomUUID();
  history.replaceState(null, "", `#editions/${key}`);
  element("notes").href = location.hash;
  const draft = element("draft");
  const message = element("publication");
  const presence = element("presence");
  const controller = new AbortController();
  const { signal } = controller;
  const headers = { "X-Notebook": key };
  let latest = -1;
  let announced = -1;
  let original = "";
  let conflict = false;
  let publishing = false;
  let preview = 0;
  let socket, retry;
  draft.value = "";
  element("history").hidden = element("previous").hidden = true;
  element("share-note").textContent = "Copy link ↗";
  message.textContent = "Opening notebook…";
  trace();

  function update() {
    const bytes = new TextEncoder().encode(draft.value).length;
    const busy = latest < 0 || publishing;
    draft.disabled = busy;
    element("publish").disabled = element("simulate").disabled = busy || conflict || bytes > 16384;
    element("download-note").disabled = element("restore").disabled = busy;
    element("revision").textContent = latest > 0 ? `Revision ${latest}${draft.value !== original ? " · edited" : ""}` : "No published revisions";
    element("draft-size").textContent = `${bytes.toLocaleString()} / 16,384 B`;
    element("draft-size").classList.toggle("over", bytes > 16384);
  }

  function show(data) {
    preview = data.version;
    element("previous").hidden = false;
    element("saved").textContent = data.text || "(empty revision)";
    element("restore").textContent = `Use revision ${preview}`;
    element("review").textContent = conflict ? "Another editor published first. Choose which text to keep." : "This only changes your draft.";
    element("keep").hidden = !conflict;
    element("restore").onclick = () => {
      draft.value = data.text;
      resolve();
    };
    for (const button of element("revisions").children) button.setAttribute("aria-pressed", button.value === String(preview));
  }

  function resolve() {
    conflict = false;
    preview = 0;
    element("previous").hidden = true;
    for (const button of element("revisions").children) button.setAttribute("aria-pressed", "false");
    message.textContent = "Review your draft before publishing.";
    update();
    draft.focus();
  }

  function revisions(versions) {
    preview = 0;
    element("previous").hidden = true;
    element("history").hidden = !versions.length;
    element("revisions").replaceChildren(...versions.map(version => {
      const button = document.createElement("button");
      button.value = String(version);
      button.textContent = version === latest ? `v${version} · latest` : `v${version}`;
      button.setAttribute("aria-pressed", "false");
      button.onclick = async () => {
        if (publishing || (conflict && version !== latest)) return;
        preview = version;
        try {
          const response = await fetch(`/api/editions?revision=${version}`, { headers, signal });
          if (!response.ok) throw new Error();
          const data = await response.json();
          if (preview === version && !signal.aborted) show(data);
        } catch {
          if (!signal.aborted) message.textContent = "Couldn’t open this revision. Try the latest one.";
        }
      };
      return button;
    }));
  }

  async function refresh() {
    try {
      const response = await fetch("/api/editions", { headers, signal });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (signal.aborted || publishing || data.latest <= latest) return;
      conflict = latest >= 0 && draft.value !== original;
      latest = data.latest;
      original = data.text;
      revisions(data.revisions);
      trace();
      if (conflict) {
        show(data);
        message.textContent = `Review revision ${latest} below. Your draft hasn’t changed.`;
      } else {
        draft.value = original;
        message.textContent = latest ? `Loaded revision ${latest}.` : "Publish to see the filesystem calls.";
      }
      update();
    } catch {
      if (!signal.aborted) message.textContent = "Couldn’t load the notebook. Reload to reconnect.";
    }
  }

  async function publish(fault) {
    publishing = true;
    update();
    message.textContent = "Running on Workers…";
    try {
      const response = await fetch(`/api/editions${fault ? "?fault=sync" : ""}`, {
        method: "POST", signal, headers: { ...headers, "If-Match": `"${latest}"` }, body: draft.value,
      });
      const data = await response.json();
      if (signal.aborted) return;
      trace(data.trace);
      if (response.ok) {
        original = draft.value;
        latest = data.latest;
        revisions(data.revisions);
        message.textContent = `✓ Published revision ${latest}.`;
      } else {
        if (response.status === 409) announced = data.latest;
        message.textContent = data.error;
      }
    } catch {
      if (!signal.aborted) message.textContent = "No confirmation. Check the latest revision before retrying.";
    } finally {
      publishing = false;
      if (!signal.aborted) {
        update();
        if (announced > latest) void refresh();
      }
    }
  }

  function connect() {
    presence.textContent = "Connecting";
    presence.classList.remove("live");
    socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/editions`, ["editions", `room.${key}`]);
    socket.onmessage = event => {
      if (signal.aborted) return;
      presence.textContent = "Live";
      presence.classList.add("live");
      announced = Number(event.data);
      if (!publishing && announced > latest) void refresh();
    };
    socket.onclose = event => {
      if (signal.aborted) return;
      presence.classList.remove("live");
      presence.textContent = event.code === 1000 ? "Expired" : "Reconnecting…";
      if (event.code !== 1000) retry = setTimeout(connect, 3000);
    };
  }

  draft.oninput = update;
  element("publish").onclick = () => publish(false);
  element("simulate").onclick = () => publish(true);
  element("keep").onclick = resolve;
  element("share-note").onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      element("share-note").textContent = "Link copied ✓";
    } catch {
      message.textContent = "Copy the full address from your browser to share this notebook.";
    }
  };
  element("download-note").onclick = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([draft.value], { type: "text/plain" }));
    link.download = `notebook-v${latest}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  update();
  void refresh();
  connect();
  return { dispose() { controller.abort(); clearTimeout(retry); socket.close(); } };
}
