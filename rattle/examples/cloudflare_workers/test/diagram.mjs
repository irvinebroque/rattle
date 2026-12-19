import assert from "node:assert/strict";

// Exercise the real Worker response. Production and local sockets can have
// different readiness events, even when they return identical bytes.
export async function checkDiagram(page, checkWidth) {
  const message = page.locator("#message");
  const run = page.locator("#run-posix");
  const play = page.locator("#replay-trace");
  const steps = page.locator(".trace-step");
  const label = page.locator("#event-label");
  const calls = [];
  const collect = req => {
    if (req.url().endsWith("/api/posix")) calls.push(req.postData());
  };
  page.on("request", collect);
  const value = "Hello over TCP 🦀 <test>";
  const submit = async text => {
    await message.fill(text);
    const report = page.waitForResponse(r => r.url().endsWith("/api/posix"));
    await run.click();
    const { events, milestones, bytes, passed } = await (await report).json();
    assert.ok(passed);
    await page.locator("#trace-result.verified").waitFor();
    assert.equal(await page.locator("#event-count").textContent(), String(events.length));
    assert.equal(await page.locator("#saved-value").textContent(), text);
    assert.equal(bytes, Buffer.byteLength(text));
    assert.equal(await page.locator("#saved-count").textContent(), "· " + bytes + " bytes");
    assert.ok(await play.locator("span").isVisible());
    return { events, milestones, bytes };
  };
  assert.ok(await page.locator("#tcp-diagram").isVisible());
  assert.equal(calls.length, 0);
  assert.ok(await page.locator("#show-trace").isDisabled());
  const { events, milestones, bytes } = await submit(value);
  await play.filter({ hasText: "Pause" }).click();
  assert.equal(await play.innerText(), "Resume");
  await play.click();
  await steps.nth(1).click();
  assert.equal(await play.innerText(), "Replay run");
  assert.deepEqual(await page.locator(".tcp-client .cmd").allTextContents(), ["Watching", "PUT", "Idle"]);
  assert.equal(await page.locator("#tcp-file").textContent(), "page · " + bytes + " B");
  const lines = ['write_all(b"WATCHING', "notify(others, value)", "socket.write_all(value)", "linux::epoll_wait", "file.read("];
  const indices = [milestones.watch, milestones.commit, milestones.notify, milestones.idle, milestones.reopen];
  for (const [i, index] of indices.entries()) {
    await steps.nth(i).click();
    assert.ok((await label.textContent()).startsWith((index + 1) + "/" + events.length));
    const client = page.locator(".tcp-client.current .id");
    if (index === milestones.idle) {
      assert.equal(await client.count(), 0);
      assert.equal(await page.locator("#tcp-flow").getAttribute("d"), null);
      assert.ok(await page.locator("#tcp-kept").isVisible());
      assert.equal(await page.locator("#result-label").textContent(), "Delivered to Alice");
      assert.equal(await page.locator("#tcp-file").textContent(), "page · " + bytes + " B");
    } else {
      assert.equal(await client.textContent(), "ABA-C"[i]);
    }
    assert.ok(await page.locator("#tcp-guest").isVisible());
    const counts = ["1 client", "2 clients", "2 clients", "0 clients", "1 client"];
    assert.equal(await page.locator("#tcp-clients").textContent(), counts[i]);
    if (index === milestones.notify) {
      assert.ok(await page.locator("#tcp-diagram.returning").isVisible());
      assert.equal(await page.locator("#tcp-flow").getAttribute("d"), await page.locator("#wire-A").getAttribute("d"));
      assert.equal(await page.locator(".tcp-client.current .cmd").textContent(), "UPDATE");
    }
    await page.locator("#show-source").click();
    const line = page.locator("#tcp-source [aria-current]");
    assert.ok((await line.textContent()).includes(lines[i]));
    await page.locator("#show-trace").click();
    assert.equal(await page.locator("#trace-body tr").count(), events.length);
    assert.ok((await page.locator("#trace-body [aria-current]").innerText()).includes(events[index].call));
    await page.locator("#show-diagram").click();
  }
  await steps.nth(1).click();
  await page.locator("#event-prev").click();
  assert.match(await label.textContent(), /rename\(next, page\)/);
  await page.locator("#event-next").click();
  assert.match(await label.textContent(), /storage.sync/);
  await page.locator("#show-trace").click();
  await page.locator("#trace-body tr").filter({ hasText: "fsync(" }).click();
  await page.locator("#show-source").click();
  assert.match(await page.locator("#tcp-source [aria-current]").textContent(), /file.sync_all/);
  await play.click();
  assert.equal(await steps.first().getAttribute("aria-pressed"), "true");
  await page.locator(".trace-step:last-child[aria-pressed=true]").waitFor();
  assert.equal(await play.innerText(), "Replay run");
  assert.equal(await page.locator("#result-label").textContent(), "Alice and Charlie got the same message");
  assert.match(await page.locator("#demo-note").textContent(), /Charlie.*SQLite/);
  assert.deepEqual(calls, [value]);
  await checkWidth();

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#new-run").click();
  assert.equal(await page.locator("#trace-body tr").count(), 0);
  assert.ok(await page.locator("#show-trace").isDisabled());
  const max = "🦀".repeat(160);
  await message.fill(max + "!");
  assert.ok(await message.evaluate(input => !input.validity.valid));
  await submit(max);
  assert.equal(await play.innerText(), "Replay run");
  assert.equal(await steps.last().getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#tcp-file").textContent(), "page · 640 B");
  assert.deepEqual(calls, [value, max]);
  assert.deepEqual(await page.locator(".tcp-in").allTextContents(), ["PONG"]);
  assert.equal(await page.locator("#public-message").inputValue(), "");
  await checkWidth();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  page.off("request", collect);
}

// Deliberately fail after a successful run to catch stale diagram state.
export async function checkFailedRun(page) {
  await page.locator("#new-run").click();
  await page.route("**/api/posix", async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, passed: false, checks: { ...data.checks, publish: false } } });
  }, { times: 1 });
  await page.locator("#run-posix").click();
  await page.locator("#demo-note.failure").filter({ hasText: "publish" }).waitFor();
  assert.equal(await page.locator("#trace-result.verified").count(), 0);
  assert.ok(await page.locator("#tcp-trace").isVisible());
  assert.ok(await page.locator("#replay-trace").isHidden());
  await page.route("**/api/posix", route => route.fulfill({ json: {} }), { times: 1 });
  await page.locator("#run-posix").click();
  await page.locator("#demo-note.failure").filter({ hasText: "complete the run" }).waitFor();
  assert.equal(await page.locator("#trace-body tr").count(), 0);
  assert.ok(await page.locator("#show-trace").isDisabled());
  assert.ok(await page.locator("#run-posix").isEnabled());
}
