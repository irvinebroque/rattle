import assert from "node:assert/strict";
import { chromium } from "playwright";
import { preview } from "vite";

const server = process.env.RATTLE_WORKER_URL
  ? null
  : await preview({ preview: { host: "127.0.0.1", port: 0 } });
const url = process.env.RATTLE_WORKER_URL || server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const viewport of [
    { width: 1360, height: 940 },
    { width: 390, height: 845 },
  ]) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (entry) => {
      if (entry.location().url.endsWith("/api/editions?fault=sync") && entry.text().includes("422")) return;
      if (entry.type() === "error") errors.push(entry.text());
    });
    const sockets = [];
    const requests = [];
    const localAssets = [];
    page.on("websocket", (socket) => {
      if (!socket.url().endsWith("/api/stream/scene")) return;
      sockets.push(socket);
      socket.on("framesent", ({ payload }) => {
        if (Buffer.isBuffer(payload)) requests.push([...payload]);
      });
    });
    page.on("request", (request) => {
      if (/\/(preview\.js|scene\.wasm)$/.test(request.url())) localAssets.push(request.url());
    });
    await page.goto(url);
    const checkWidth = async () =>
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    const ready = () => page.locator("#state").filter({ hasText: "200 OK" }).waitFor();
    await checkWidth();
    async function navigate(link) {
      if (!await page.locator(link).isVisible()) await page.locator("#menu").click();
      await page.locator(link).click();
    }
    await page.locator("#tcp-online.live").waitFor();
    const source = await page.locator("#tcp-source").innerText();
    assert.match(source, /fn publish/);
    assert.match(source, /TcpListener::bind/);
    assert.equal(await page.locator("#copy-tcp code").textContent(), "nc rattle.roundtrip.cloud 7000");
    assert.equal(await page.locator(".tcp-blog").getAttribute("href"), "https://blog.cloudflare.com/rust-workers-emscripten-target/");
    if (viewport.width === 390) {
      for (const width of [320, 768, 1024, viewport.width]) {
        await page.setViewportSize({ ...viewport, width });
        await checkWidth();
        assert.ok(await page.locator("#tcp-source").evaluate(panel => panel.scrollHeight <= panel.clientHeight),
          `The Rattle excerpt should fit at ${width}px`);
      }
    }
    const value = "Hello over TCP 🦀 <test>";
    await page.locator("#message").fill(value);
    await page.locator("#run-posix").click();
    await page.locator("#trace-result.verified").waitFor();
    assert.match(await page.locator("#trace-result").innerText(), new RegExp(Buffer.byteLength(value) + " bytes matched"));
    assert.deepEqual(await page.locator(".trace-step .client").allTextContents(), ["A", "B", "A", "C"]);
    assert.equal(await page.locator(".trace-step div").last().textContent(), "VALUE " + value);
    assert.deepEqual(await page.locator(".tcp-in").allTextContents(), ["PONG"]);
    await page.locator(".trace-log summary").click();
    const calls = await page.locator(".trace-log").innerText();
    assert.match(calls, /epoll_wait[\s\S]*fsync[\s\S]*rename\(next, page\)[\s\S]*storage.sync[\s\S]*open\(page\)/);
    await checkWidth();
    if (server) {
      await page.locator("#write-message").click();
      await page.locator(".tcp-saved").waitFor();
      assert.deepEqual(await page.locator(".tcp-in").allTextContents(), ["PONG", "OK", "VALUE " + value]);
    }
    await page.locator("#read-message").click();
    await page.locator("#read-message:enabled").waitFor();
    if (server) assert.equal(await page.locator(".tcp-in").last().textContent(), "VALUE Hello over TCP 🦀 <test>");
    await page.locator("#tcp-input").fill("PING");
    await page.locator("#tcp-input").press("Enter");
    await page.locator("#read-message:enabled").waitFor();
    assert.equal(await page.locator(".tcp-in").last().textContent(), "PONG");
    await page.locator("#show-source").click();
    await page.locator("#tcp-source").waitFor();
    await checkWidth();
    await page.locator("#run-linux").click();
    await page.locator("#linux-status").filter({ hasText: "5 of 5 matched" }).waitFor();
    await page.locator("#linux-results summary").first().click();
    assert.match(await page.locator("#linux-results details").first().innerText(), /Workers ← .*VALUE apple/);
    await checkWidth();
    await navigate("#play");
    const slider = page.locator("#direction");
    const animate = page.locator("#animate");
    const hd = () => page.waitForFunction(() => {
      const canvas = document.querySelector("#frame");
      return canvas.width === 1280 && canvas.height === 800 && !document.querySelector("#save").disabled;
    });
    await hd();
    assert.equal(await page.locator("#workers").getAttribute("aria-pressed"), "true");
    assert.match(await page.locator("#state").textContent(), /\S+ · WebSocket/);
    assert.match(await page.locator("#measurement").textContent(), /^Render ≈[1-9]\d* ms · Ping \d+ ms$/);
    const initial = Number(await slider.inputValue());
    assert.deepEqual(requests, [[initial, 1], [initial, 2]]);
    await page.locator("#animate:enabled").waitFor();
    const track = await slider.boundingBox();
    const move = (fraction) => page.mouse.move(track.x + track.width * fraction, track.y + track.height / 2);
    await move(0.16);
    await page.mouse.down();
    await move(0.86);
    await page.waitForFunction(() => {
      const canvas = document.querySelector("#frame");
      if (canvas.width !== 320) return false;
      const sky = canvas.getContext("2d").getImageData(240, 0, 80, 50);
      for (let index = 0; index < sky.data.length; index += 4) {
        if (sky.data[index] === 255 && sky.data[index + 2] === 255) return true;
      }
      return false;
    });
    assert.deepEqual(requests.at(-1), [Number(await slider.inputValue()), 1]);
    await page.mouse.up();
    await hd();
    assert.deepEqual(requests.at(-1), [Number(await slider.inputValue()), 2]);
    await slider.press("Home");
    await hd();
    assert.deepEqual(requests.at(-1), [0, 2]);
    const before = requests.length;
    await animate.click();
    await page.waitForFunction(() => document.querySelector("#frame").width === 320 && document.querySelector("#direction").valueAsNumber > 4);
    assert.ok(requests.length > before);
    assert.ok(requests.slice(before).every(([, quality]) => quality === 1));
    await animate.click();
    await hd();
    assert.deepEqual(requests.at(-1), [Number(await slider.inputValue()), 2]);
    assert.equal(sockets.length, 1);
    assert.deepEqual(localAssets, []);
    assert.deepEqual(page.workers(), []);
    const digest = () => page.locator("#frame").evaluate(async (canvas) => {
      const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      return [...new Uint8Array(await crypto.subtle.digest("SHA-256", pixels.data))];
    });
    const pixels = await digest();
    const remoteCount = requests.length;
    await page.locator("#browser").click();
    await hd();
    assert.equal(await page.locator("#state").textContent(), "Browser · Wasm");
    assert.doesNotMatch(await page.locator("#measurement").textContent(), /Ping/);
    assert.deepEqual(await digest(), pixels);
    assert.equal(page.workers().length, 1);
    assert.ok(sockets[0].isClosed());
    await slider.press("End");
    await hd();
    assert.equal(requests.length, remoteCount);
    assert.notDeepEqual(await digest(), pixels);
    await page.locator("#workers").click();
    await hd();
    assert.equal(sockets.length, 2);
    assert.deepEqual(requests.at(-1), [255, 2]);
    if (viewport.width > 760) {
      await page.locator("#expand").click();
      assert.ok(await page.locator(".workbench .source").isHidden());
      await page.keyboard.press("Escape");
      assert.ok(await page.locator(".workbench .source").isVisible());
    }
    const download = page.waitForEvent("download");
    await page.locator("#save").click();
    assert.match((await download).suggestedFilename(), /^rattle-\d+\.png$/);
    const closed = sockets[1].waitForEvent("close");
    await page.locator('.tabs a[href="#durable"]').click();
    await page.locator("#output").filter({ hasText: "fsync → close → renameat2" }).waitFor();
    await closed;
    await page.locator("#input").fill("keep these bytes");
    await page.locator("#fail-sync").check();
    await page.locator("#output").filter({ hasText: "keep these bytes" }).waitFor();
    assert.doesNotMatch(await page.locator("#output").textContent(), /renameat2/);
    await checkWidth();
    for (const [name, result] of [
      ["adler32", "0x11e60398"],
      ["inflate", "Rattle on Workers. ".repeat(8)],
      ["head", "First line, including the newline.\n"],
      ["cat", "Hello from Rattle!"],
      ["cp", "Copy these bytes into a new file.\n"],
      ["frames", "One frame at a time.\n".repeat(240)],
    ]) {
      await page.locator(`.tabs a[href="#${name}"]`).click();
      await page.waitForFunction(
        (value) => document.querySelector("#output").textContent === value,
        result,
      );
      if (name === "head") assert.match(await page.locator("#measurement").textContent(), /WebSocket · before EOF/);
      await checkWidth();
    }
    await page.locator("#input").fill("A new input 🦀");
    await page.locator("#run").click();
    await ready();
    assert.equal(await page.locator("#output").textContent(), "A new input 🦀");
    await page.getByRole("link", { name: "Break a proof" }).click();
    await page.locator("#broken").click();
    assert.match(await page.locator("#diagnostic").textContent(), /Writes 0/);
    await page.locator("#correct").click();
    assert.match(await page.locator("#verdict").textContent(), /accepted/);
    await checkWidth();
    await navigate("#notes");
    await page.locator("#presence.live").waitFor();
    assert.match(page.url(), /#editions\/[0-9a-f-]{36}$/);
    const peer = await browser.newPage({ viewport });
    peer.setDefaultTimeout(12000);
    peer.on("pageerror", error => errors.push(error.message));
    await peer.goto(page.url());
    await peer.locator("#presence.live").waitFor();
    await peer.locator("#draft:enabled").waitFor();
    await page.locator("#draft").fill("Revision one 🦀");
    await page.locator("#publish").click();
    await page.locator("#publication").filter({ hasText: "Published revision 1" }).waitFor();
    await peer.waitForFunction(() => document.querySelector("#draft").value === "Revision one 🦀");
    await checkWidth();
    if (process.env.RATTLE_SCREENSHOTS) await page.screenshot({ path: `.tools/notebook-${viewport.width}.png`, fullPage: true });
    await page.locator("#draft").fill("Unpublished draft");
    await page.locator("#simulate").click();
    await page.locator("#publication").filter({ hasText: "Sync failed" }).waitFor();
    assert.doesNotMatch(await page.locator("#trace").textContent(), /renameat2/);
    assert.equal(await peer.locator("#draft").inputValue(), "Revision one 🦀");
    await peer.locator("#draft").fill("A competing revision");
    await peer.locator("#publish").click();
    await page.locator("#keep").waitFor();
    assert.equal(await page.locator("#draft").inputValue(), "Unpublished draft");
    assert.ok(await page.locator("#publish").isDisabled());
    await page.locator("#keep").click();
    await page.locator('#revisions button[value="1"]').click();
    await page.locator("#restore").click();
    await page.locator("#publish").click();
    await peer.locator("#revision").filter({ hasText: "Revision 3" }).waitFor();
    assert.equal(await peer.locator("#draft").inputValue(), "Revision one 🦀");
    await peer.close();
    await navigate("#suite");
    await page.locator("#causes summary").click();
    const total = await page.locator("#program-list tr").count();
    const programs = new Set();
    for (const button of await page.locator("#causes button").all()) {
      await button.click();
      const matches = await page.locator("#program-list a").allTextContents();
      assert.equal(matches.length, Number((await button.textContent()).match(/\((\d+)\)/)[1]));
      for (const name of matches) programs.add(name);
    }
    const passed = Number((await page.locator("#totals").textContent()).match(/(\d+) matches/)[1]);
    assert.equal(programs.size, total - passed);
    await checkWidth();
    await page.locator("#outcome").selectOption("");
    await page.locator("#causes summary").click();
    await page.locator("#check-host").click();
    await page.getByText("9 checks passed", { exact: false }).waitFor();
    await page.locator("#check-network").click();
    await page.locator("#network-state").filter({ hasText: "Echoed" }).waitFor();
    await page.locator("#replay").click();
    await page.locator("#replay-state").filter({ hasText: "0 differ from Node" }).waitFor({ timeout: 45000 });
    await page.locator("#differences").check();
    assert.equal(await page.locator("#program-list tr").count(), 0);
    await page.locator("#differences").uncheck();
    await page.locator("#program-list tr").first().waitFor();
    if (process.env.RATTLE_SCREENSHOTS) await page.screenshot({ path: `.tools/compatibility-${viewport.width}.png`, fullPage: true });
    assert.ok(await page.locator(".report .scroll").evaluate((panel) => panel.scrollWidth <= panel.clientWidth));
    await page.locator("#find").fill("programs/head");
    await page.locator("#outcome").selectOption("match");
    await page.locator("#program-list a").first().waitFor();
    assert.equal(await page.locator("#program-list a").first().textContent(), "programs/head");
    await checkWidth();
    await navigate("#results");
    const catalog = await (await page.request.get(new URL("/api/build", url).href)).json();
    const measurements = page.locator("#numbers tbody tr");
    if (catalog.benchmarks.module === catalog.programs.adler32.sha256) {
      await measurements.last().waitFor();
      assert.equal(await measurements.count(), 5);
    } else {
      assert.equal(await page.locator("#numbers").textContent(), "Run the live comparison below.");
      assert.equal(await measurements.count(), 0);
    }
    await page.locator("#race").click();
    await page.getByText("All five returned", { exact: false }).waitFor();
    await checkWidth();
    assert.deepEqual(errors, []);
    console.log(`Chromium ${viewport.width}px: TCP, all programs, proof replay and live comparison passed`);
    await page.close();
  }
} finally {
  await browser.close();
  await server?.close();
}
