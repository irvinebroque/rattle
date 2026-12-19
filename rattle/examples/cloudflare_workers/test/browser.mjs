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
      if (entry.type() === "error") errors.push(entry.text());
    });
    await page.goto(url);
    const checkWidth = async () =>
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    const ready = () => page.locator("#state").filter({ hasText: "200 OK" }).waitFor();
    await ready();
    await checkWidth();
    const slider = page.locator("#direction");
    const animate = page.locator("#animate");
    const hd = () => page.waitForFunction(() => {
      const canvas = document.querySelector("#frame");
      return canvas.width === 1280 && canvas.height === 800 && !document.querySelector("#save").disabled;
    });
    await hd();
    await page.locator("#animate:enabled").waitFor();
    const requests = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/scene?format=png")) requests.push(request.postDataBuffer()[0]);
    });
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
    assert.deepEqual(requests, []);
    await page.mouse.up();
    await ready();
    await hd();
    assert.deepEqual(requests, [Number(await slider.inputValue())]);
    await slider.press("Home");
    await ready();
    await hd();
    assert.equal(requests.at(-1), 0);
    await animate.click();
    await page.waitForFunction(() => document.querySelector("#direction").valueAsNumber > 4);
    assert.equal(requests.length, 2);
    await animate.click();
    await ready();
    await hd();
    assert.equal(requests.length, 3);
    assert.equal(requests.at(-1), Number(await slider.inputValue()));
    if (viewport.width > 760) {
      await page.locator("#expand").click();
      assert.ok(await page.locator(".workbench .source").isHidden());
      await page.keyboard.press("Escape");
      assert.ok(await page.locator(".workbench .source").isVisible());
    }
    const download = page.waitForEvent("download");
    await page.locator("#save").click();
    assert.match((await download).suggestedFilename(), /^rattle-\d+\.png$/);
    await page.locator('.tabs a[href="#durable"]').click();
    await page.locator("#output").filter({ hasText: "fsync → close → renameat2" }).waitFor();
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
    await page.locator("#suite").click();
    await page.locator("#check-host").click();
    await page.getByText("9 checks passed", { exact: false }).waitFor();
    await page.locator("#program-list tr").first().waitFor();
    assert.ok(await page.locator(".report .scroll").evaluate((panel) => panel.scrollWidth <= panel.clientWidth));
    await page.locator("#find").fill("programs/head");
    await page.locator("#outcome").selectOption("match");
    await page.locator("#program-list a").first().waitFor();
    assert.equal(await page.locator("#program-list a").first().textContent(), "programs/head");
    await checkWidth();
    await page.locator("#results").click();
    await page.locator("#numbers tbody tr").last().waitFor();
    assert.equal(await page.locator("#numbers tbody tr").count(), 5);
    await page.locator("#race").click();
    await page.getByText("All five returned", { exact: false }).waitFor();
    await checkWidth();
    assert.deepEqual(errors, []);
    console.log(`Chromium ${viewport.width}px: all programs, proof replay and live comparison passed`);
    await page.close();
  }
} finally {
  await browser.close();
  await server?.close();
}
