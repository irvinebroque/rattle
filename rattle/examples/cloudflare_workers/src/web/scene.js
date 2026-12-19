const byId = (id) => document.getElementById(id);

export function mountScene(render, cancel, command) {
  const canvas = byId("frame");
  const context = canvas.getContext("2d");
  const slider = byId("direction");
  const animate = byId("animate");
  const save = byId("save");
  const expand = byId("expand");
  const listeners = new AbortController();
  const listen = (target, type, handler) => target.addEventListener(type, handler, { signal: listeners.signal });
  let worker;
  let busy = false;
  let live = true;
  let pointer;
  let animation;
  let timer;

  function updateCommand() {
    const octal = slider.valueAsNumber.toString(8).padStart(3, "0");
    byId("command").textContent = command.replace("$LIGHT", octal);
  }

  function stop() {
    clearTimeout(timer);
    if (!animation) return;
    cancelAnimationFrame(animation);
    animation = null;
    animate.querySelector("path").setAttribute("d", "M3 1l11 7-11 7Z");
    animate.querySelector("b").textContent = "Animate";
  }

  function preview() {
    if (!worker || busy || !live) return;
    busy = true;
    const light = slider.valueAsNumber;
    worker.onmessage = ({ data: pixels }) => {
      busy = false;
      if (!pixels) return fallback();
      animate.disabled = false;
      if (!live) return;
      if (canvas.width !== pixels.width) {
        canvas.width = pixels.width;
        canvas.height = pixels.height;
      }
      context.putImageData(pixels, 0, 0);
      byId("dimensions").textContent = "Local preview";
      if (slider.valueAsNumber !== light) preview();
    };
    worker.postMessage(light);
  }

  function fallback() {
    worker?.terminate();
    worker = null;
    animate.disabled = true;
    if (animation) render();
  }

  function move() {
    cancel();
    clearTimeout(timer);
    live = true;
    save.disabled = true;
    byId("state").className = "";
    const state = worker ? "Rattle → Wasm · Browser" : "Waiting for Worker…";
    if (byId("state").textContent !== state) byId("state").textContent = state;
    byId("measurement").textContent = `stdin: ${slider.value}`;
    preview();
    if (!animation && (pointer === undefined || !worker)) timer = setTimeout(render, 180);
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
    if (live) render();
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
  save.disabled = animate.disabled = true;
  updateCommand();
  try {
    worker = new Worker("/preview.js", { type: "module" });
    worker.onerror = fallback;
    preview();
  } catch {
    fallback();
  }
  return {
    stop,
    paint(image) {
      live = false;
      updateCommand();
      canvas.width = image.width;
      canvas.height = image.height;
      context.drawImage(image, 0, 0);
      byId("dimensions").textContent = `${image.width} × ${image.height} · PNG`;
      save.disabled = false;
    },
    dispose() {
      stop();
      resize(false);
      listeners.abort();
      worker?.terminate();
    },
  };
}
