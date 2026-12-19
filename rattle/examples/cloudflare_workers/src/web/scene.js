const byId = (id) => document.getElementById(id);

export function mountScene(command) {
  const canvas = byId("frame");
  const context = canvas.getContext("2d");
  const slider = byId("direction");
  const animate = byId("animate");
  const save = byId("save");
  const expand = byId("expand");
  const network = byId("network");
  const state = byId("state");
  const measurement = byId("measurement");
  const listeners = new AbortController();
  const listen = (target, type, handler) => target.addEventListener(type, handler, { signal: listeners.signal });
  let channel;
  let local = false;
  let wanted;
  let current;
  let deadline;
  let pointer;
  let animation;
  let timer;

  function updateCommand() {
    const octal = slider.valueAsNumber.toString(8).padStart(3, "0");
    byId("command").textContent = command.replace("$LIGHT", octal);
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    if (!animation) return;
    cancelAnimationFrame(animation);
    animation = null;
    animate.querySelector("path").setAttribute("d", "M3 1l11 7-11 7Z");
    animate.querySelector("b").textContent = "Animate";
  }

  function disconnect() {
    stop();
    clearTimeout(deadline);
    if (local) channel?.terminate();
    else channel?.close();
    channel = current = wanted = pointer = undefined;
  }

  function fail() {
    disconnect();
    save.disabled = animate.disabled = true;
    network.classList.remove("live");
    network.textContent = local ? "Browser only" : "Worker disconnected";
    state.className = "error";
    state.textContent = local ? "Browser render failed" : "Stream interrupted";
    measurement.textContent = "";
    byId("loading").textContent = local
      ? "Your browser couldn’t run the Wasm module. Retry or choose Workers."
      : "No frame from Workers. Check your connection and retry.";
    byId("notice").hidden = byId("retry").hidden = false;
  }

  function send() {
    if (!channel || current || !wanted || (!local && channel.readyState !== WebSocket.OPEN)) return;
    current = wanted;
    wanted = null;
    current.start = performance.now();
    clearTimeout(deadline);
    deadline = setTimeout(fail, 15000);
    const input = Uint8Array.of(current.light, current.quality);
    if (local) return channel.postMessage(input);
    channel.send("ping");
    channel.send(input);
  }

  function request(quality) {
    save.disabled = true;
    updateCommand();
    wanted = { light: slider.valueAsNumber, quality };
    send();
  }

  function render() {
    stop();
    if (!channel) return connect(local);
    request(2);
  }

  function paint(image, { colo, renderMs }) {
    const width = current.quality === 2 ? 1280 : 320;
    if (image.width !== width || image.height !== width * 5 / 8) throw new Error("Unexpected frame size");
    if (canvas.width !== width) {
      canvas.width = width;
      canvas.height = image.height;
    }
    if (local) context.putImageData(image, 0, 0);
    else context.drawImage(image, 0, 0);
    byId("notice").hidden = true;
    byId("dimensions").textContent = `${width} × ${image.height}`;
    animate.disabled = false;
    save.disabled = current.quality !== 2 || Boolean(wanted);
    const label = local ? "Browser · Wasm" : `${colo} · WebSocket`;
    if (state.textContent !== label) state.textContent = label;
    const duration = Math.round(renderMs);
    if (local) {
      measurement.textContent = `Render ${duration} ms`;
    } else {
      const estimate = duration > 0 ? `≈${duration} ms` : "—";
      measurement.textContent = `Render ${estimate} · Ping ${Math.round(current.pong - current.start)} ms`;
    }
  }

  async function receive({ target, data }) {
    if (channel !== target) return;
    try {
      if (data === "pong") {
        current.pong = performance.now();
        return;
      }
      if (typeof data === "string") {
        const info = JSON.parse(data);
        if (info.light !== current.light || info.quality !== current.quality) return fail();
        current.info = { colo: info.colo, renderMs: performance.now() - current.pong };
        return;
      }
      const image = local ? data : await createImageBitmap(new Blob([data], { type: "image/png" }));
      try {
        if (channel !== target) return;
        if (current.quality === 1 || !wanted) {
          paint(image, local ? { renderMs: performance.now() - current.start } : current.info);
        }
      } finally {
        image?.close?.();
      }
      clearTimeout(deadline);
      const refine = current.quality === 1 && !wanted && !animation && pointer === undefined && !timer;
      current = null;
      if (refine) request(2);
      else send();
    } catch {
      if (channel === target) fail();
    }
  }

  function connect(browser) {
    disconnect();
    local = browser;
    byId("workers").setAttribute("aria-pressed", String(!local));
    byId("browser").setAttribute("aria-pressed", String(local));
    context.clearRect(0, 0, canvas.width, canvas.height);
    byId("dimensions").textContent = measurement.textContent = "";
    byId("notice").hidden = false;
    save.disabled = animate.disabled = byId("retry").hidden = true;
    network.classList.remove("live");
    state.className = "";
    state.textContent = network.textContent = local ? "Browser only" : "Connecting…";
    byId("loading").textContent = local ? "Loading Wasm in your browser…" : "Connecting to Workers…";
    measurement.title = local ? "Browser render and pixel transfer" : "Estimated render: time between pong and frame-ready messages, before PNG transfer. Ping: WebSocket round trip.";
    deadline = setTimeout(fail, 15000);
    try {
      if (local) {
        channel = new Worker("/preview.js", { type: "module" });
      } else {
        channel = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/stream/scene`);
        channel.binaryType = "arraybuffer";
        channel.onopen = ({ target }) => {
          if (channel !== target) return;
          network.classList.add("live");
          network.textContent = "Worker online";
          byId("loading").textContent = state.textContent = "Rendering on Workers…";
          send();
        };
      }
      channel.onmessage = receive;
      channel.onclose = channel.onerror = ({ target }) => {
        if (channel === target) fail();
      };
      request(1);
    } catch {
      fail();
    }
  }

  function move() {
    clearTimeout(timer);
    if (!animation && pointer === undefined) timer = setTimeout(render, 180);
    request(1);
  }

  function drag(event) {
    if (event.pointerId !== pointer || !canvas.hasPointerCapture(pointer)) return;
    const rect = canvas.getBoundingClientRect();
    const position = ((event.clientX - rect.left) / rect.width - 0.5) * 1.44 / 0.61;
    slider.value = Math.round((position + 1) * 127.5);
    move();
  }

  function release(event) {
    if (event.pointerId !== pointer) return;
    pointer = undefined;
    render();
  }

  for (const target of [canvas, slider]) {
    listen(target, "pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      stop();
      pointer = event.pointerId;
      if (target === canvas) {
        canvas.setPointerCapture(pointer);
        drag(event);
      }
    });
  }
  listen(canvas, "pointermove", drag);
  listen(window, "pointerup", release);
  listen(window, "pointercancel", release);
  listen(byId("workers"), "click", () => { if (local || !channel) connect(false); });
  listen(byId("browser"), "click", () => { if (!local || !channel) connect(true); });
  listen(byId("retry"), "click", () => connect(local));
  listen(document, "visibilitychange", () => {
    if (document.hidden && animation) render();
  });
  listen(slider, "input", () => {
    stop();
    move();
  });
  listen(animate, "click", () => {
    if (animation) return render();
    const phase = Math.acos(1 - slider.valueAsNumber / 127.5);
    const start = performance.now();
    function tick(now) {
      animation = requestAnimationFrame(tick);
      const next = Math.round(127.5 * (1 - Math.cos(phase + (now - start) / 1800)));
      if (next !== slider.valueAsNumber) {
        slider.value = next;
        move();
      }
    }
    clearTimeout(timer);
    animate.querySelector("path").setAttribute("d", "M3 2h4v12H3zM9 2h4v12H9z");
    animate.querySelector("b").textContent = "Pause";
    tick(start);
  });
  listen(save, "click", () => {
    const link = document.createElement("a");
    link.download = `rattle-${slider.value}.png`;
    link.href = canvas.toDataURL();
    link.click();
  });
  function resize(expanded) {
    expand.setAttribute("aria-pressed", String(expanded));
    expand.title = expanded ? "Show source" : "Expand render";
    expand.setAttribute("aria-label", expand.title);
  }
  listen(expand, "click", () => resize(expand.getAttribute("aria-pressed") !== "true"));
  listen(window, "keydown", (event) => {
    if (event.key === "Escape") resize(false);
  });
  connect(false);
  return {
    render,
    dispose() {
      disconnect();
      resize(false);
      listeners.abort();
      measurement.removeAttribute("title");
      network.classList.remove("live");
      network.textContent = "Connecting…";
    },
  };
}
