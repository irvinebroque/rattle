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
    const pixels = () => page.locator("canvas").evaluate((canvas) => canvas.toDataURL());
    const initial = await pixels();
    const change = page.waitForResponse((response) => response.url().endsWith("/api/scene"));
    await page.locator("#direction").press("End");
    await change;
    await ready();
    assert.ok((await pixels()) !== initial);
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
    await page.getByText("7 checks passed", { exact: false }).waitFor();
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
