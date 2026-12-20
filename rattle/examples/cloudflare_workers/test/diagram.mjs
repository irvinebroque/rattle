import assert from "node:assert/strict";

async function roster(page, count) {
  const label = "Live · " + count + (count === 1 ? " tab" : " tabs");
  await page.locator("#room-status.connected").filter({ hasText: label }).waitFor();
  assert.equal(await page.locator(".tcp-client").count(), count);
  return page.locator(".tcp-client .mine").textContent();
}

async function checkDelivery(page, value, from, to, sender) {
  await page.locator("#saved-value").filter({ hasText: value }).waitFor();
  assert.equal(await page.locator("#saved-value").textContent(), value);
  assert.equal(await page.locator("#delivery").textContent(), sender ? "Saved by you · PUT" : "Received from Tab " + from + " · UPDATE");
  const bytes = Buffer.byteLength(value);
  assert.equal(await page.locator("#saved-count").textContent(), bytes + " bytes");
  await page.locator('.tcp-client[data-id="' + to + '"][data-command="UPDATE"]').waitFor();
  assert.equal(await page.locator('.tcp-client[data-id="' + from + '"] .cmd').textContent(), "PUT");
  assert.equal(await page.locator("#tcp-file").textContent(), "page · " + bytes + " B");
}

// Use real tabs with independent sockets. No test drives the diagram clock.
export async function checkDiagram(page, checkWidth) {
  const context = page.context();
  const calls = [];
  page.on("request", req => {
    if (req.url().endsWith("/api/posix")) calls.push(req.url());
  });
  assert.equal(await roster(page, 1), "Tab 1 · you");
  await page.locator("#live-events button").filter({ hasText: "found no file" }).click();
  assert.match(await page.locator("#trace-body [aria-current]").innerText(), /open\(page\)\s+ENOENT/);
  await page.locator("#show-diagram").click();
  const link = page.url();
  assert.match(link, /#server\/[0-9a-f-]{36}$/);
  const opened = context.waitForEvent("page");
  await page.locator("#open-tab").click();
  const peer = await opened;
  assert.equal(await roster(peer, 2), "Tab 2 · you");
  assert.equal(peer.url(), link);
  assert.equal(await roster(page, 2), "Tab 1 · you");
  const value = "Hello over TCP 🦀 <test>";
  await page.locator("#message").fill(value);
  await page.locator("#send-message").click();
  await checkDelivery(peer, value, 1, 2, false);
  await checkDelivery(page, value, 1, 2, true);
  await checkWidth();

  await peer.locator("#live-events button").filter({ hasText: "UPDATE" }).click();
  const selected = peer.locator("#trace-body [aria-current]");
  assert.match(await selected.innerText(), /Tab 2\s+send\(/);
  const trace = await peer.locator("#trace-body").innerText();
  assert.match(trace, /Tab 1\s+fsync\([\s\S]+storage\.sync\(\)[\s\S]+Tab 2\s+send\(/);
  await peer.locator("#show-source").click();
  assert.match(await peer.locator("#tcp-source [aria-current]").textContent(), /update\(&mut peer.socket/);
  await peer.locator("#show-diagram").click();

  await page.emulateMedia({ reducedMotion: "reduce" });
  const max = "🦀".repeat(160);
  await peer.locator("#message").fill(max + "!");
  assert.ok(await peer.locator("#message").evaluate(input => !input.validity.valid));
  await peer.locator("#message").fill(max);
  await peer.locator("#message").press("Enter");
  await checkDelivery(page, max, 2, 1, false);
  await checkDelivery(peer, max, 2, 1, true);
  assert.equal(await page.locator("#tcp-peers animateMotion").count(), 0);
  await checkWidth();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await peer.close();
  await roster(page, 1);

  // A separately opened homepage shares just the room key. Close its actual
  // WebSocket to verify re-subscription without a reload or duplicate PUT.
  const tab = await context.newPage();
  await tab.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        if (this.url.endsWith("/api/live")) window.liveSocket = this;
      }
    };
  });
  await tab.goto(new URL("/", link).href);
  const previous = await roster(tab, 2);
  assert.equal(tab.url(), link);
  assert.equal(await tab.locator("#saved-value").textContent(), max);
  assert.match(await tab.locator("#delivery").textContent(), /SQLite/);
  await tab.evaluate(() => window.liveSocket.close());
  await roster(page, 1);
  // The server can notify the other tab before the local close handshake
  // finishes. Wait for the new subscription on the uninterrupted connection.
  await roster(page, 2);
  assert.notEqual(await roster(tab, 2), previous);
  assert.equal(await tab.locator("#saved-value").textContent(), max);
  assert.equal(await page.locator("#trace-body tr").filter({ hasText: "storage.sync" }).count(), 2);
  await page.locator("#message").fill("After reconnect");
  await page.locator("#message").press("Enter");
  await tab.locator("#saved-value").filter({ hasText: "After reconnect" }).waitFor();
  await tab.locator("#new-room").click();
  await roster(tab, 1);
  assert.notEqual(tab.url(), link);
  assert.equal(await tab.locator("#saved-value").textContent(), "No message yet");
  await roster(page, 1);
  await tab.close();

  assert.deepEqual(calls, []);
  assert.deepEqual(await page.locator(".tcp-in").allTextContents(), ["PONG"]);
  assert.equal(await page.locator("#public-message").inputValue(), "");
}
