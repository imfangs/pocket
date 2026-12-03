import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createHarness, engines, ids } from "./fixture.mjs";

const originalText = "One pinned input for the interrupted connection";
const independentText = "A separate follow-up for the same conversation";
const turnA = "a7100000-0000-4000-8000-000000000031";
const turnB = "a7100000-0000-4000-8000-000000000032";
const digest = createHash("sha256").update(originalText).digest("hex");
const unavailableHistory = { source: "rollout", runtime: "unavailable", canSend: false, canAttemptSend: false };
const editor = page => page.getByRole("textbox", { name: "发送消息", exact: true });
const primary = page => page.locator(".conversation-composer button.primary");
const action = (page, label) => primary(page).getByText(label, { exact: true });
const pinnedRows = page => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith("pocket.messages.pinned.")));
const settleClick = page => page.waitForFunction(() => !document.querySelector(".conversation-composer button.primary")?.disabled);

function fixtureRoutes(h, holdFirstPost) {
  const writes = [], reads = [], probes = [];
  let mode = "404";
  const applied = Promise.withResolvers();
  const configure = async () => {
    h.patchHistory(ids.regular, { ...unavailableHistory, canAttemptSend: true, canCheckActiveTurn: true });
    await h.route("**/codex-queue", route => route.fulfill({ json: { available: true, canSendAndOpen: true, items: [] } }));
    await h.route("**/tasks/*/send", route => {
      if (route.request().method() === "GET") {
        probes.push("reconnect");
        return route.fulfill({ json: { threadId: ids.regular, activeTurnId: turnA } });
      }
      const body = route.request().postDataJSON();
      writes.push({ route: "native", body });
      return route.fulfill({ json: { requestId: body.requestId, text: body.text, status: "native_queued" } });
    });
    await h.route("**/tasks/*/messages", async route => {
      const body = route.request().postDataJSON();
      assert.equal(route.request().method(), "POST");
      writes.push({ route: "messages", body });
      applied.resolve(body);
      if (holdFirstPost) await holdFirstPost;
      return route.abort("failed").catch(() => {});
    });
    await h.route("**/tasks/*/messages/*", route => {
      const path = new URL(route.request().url()).pathname, id = path.split("/").at(-1);
      assert.equal(route.request().method(), "GET");
      reads.push({ id, mode });
      if (mode === "404") return route.fulfill({ status: 404, json: { error: "original receipt unavailable" } });
      if (mode === "missing") return route.fulfill({ json: { requestId: id, status: "not_found" } });
      const accepted = { requestId: id, expectedTurnId: turnA, submittedTextSha256: digest, status: "accepted", turnId: turnA };
      const patch = { unknown: { status: "unknown", turnId: null }, rejected: { status: "rejected", turnId: null }, id: { requestId: ids.empty },
        hash: { submittedTextSha256: "f".repeat(64) }, expected: { expectedTurnId: turnB }, turn: { turnId: turnB } };
      return route.fulfill({ json: { ...accepted, ...patch[mode] } });
    });
  };
  return { writes, reads, probes, applied: applied.promise, configure, setMode(value) { mode = value; } };
}

async function startPinned(h, fixture) {
  const page = await h.open();
  await editor(page).fill(originalText);
  await page.getByText("发送前会核对原会话。能引导当前轮时直接发送，否则加入 Codex 队列。", { exact: true }).waitFor();
  await action(page, "核对后发送").click();
  const { requestId, expectedTurnId } = await fixture.applied;
  assert.equal(expectedTurnId, turnA);
  const disk = await pinnedRows(page);
  assert.equal(disk.length, 1);
  assert.ok(disk[0][1].includes(requestId) && disk[0][1].includes(turnA));
  assert.ok(!disk[0].join("").includes(originalText) && !disk[0].join("").includes(digest));
  return { page, requestId };
}

for (const engine of engines) {
  test(`${engine}: a lost pinned reply survives closure and only its matching original receipt settles a retyped input`, { timeout: 40000 }, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    const fixture = fixtureRoutes(h); await fixture.configure();
    const start = await startPinned(h, fixture); await start.page.close();
    h.patchHistory(ids.regular, unavailableHistory);
    const page = await h.open();
    await editor(page).fill(originalText);
    await action(page, "核对发送状态").waitFor();
    // Finish an older input's fingerprint after the user has already retyped the original.
    await page.evaluate(slowText => {
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      const gate = Promise.withResolvers(), finished = Promise.withResolvers();
      window.releaseDraftDigest = () => { gate.resolve(); return finished.promise; };
      crypto.subtle.digest = async (algorithm, data) => {
        if (!new TextDecoder().decode(data).includes(slowText)) return digest(algorithm, data);
        window.draftDigestWaiting = true;
        await gate.promise;
        const result = await digest(algorithm, data);
        crypto.subtle.digest = digest;
        finished.resolve();
        return result;
      };
    }, independentText);
    await editor(page).fill(independentText);
    await page.waitForFunction(() => window.draftDigestWaiting === true);
    await editor(page).fill(originalText);
    await action(page, "核对发送状态").waitFor();
    await page.evaluate(() => window.releaseDraftDigest());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await primary(page).innerText(), "核对发送状态");
    // The same text in another chat has no link to this chat's original receipt.
    h.patchHistory(ids.empty, unavailableHistory);
    for (const [thread, label] of [[ids.empty, "排队"], [ids.regular, "核对发送状态"]]) {
      await page.locator("[data-inspector-close]").click();
      await page.locator(".inspector").waitFor({ state: "detached" });
      await page.locator(`[data-swipe-row-id="${thread}"] .task-select`).click();
      await editor(page).fill(originalText);
      await action(page, label).waitFor();
    }
    assert.equal(fixture.writes.length, 1);
    for (const mode of ["404", "missing", "unknown", "id", "hash", "expected", "turn"]) {
      fixture.setMode(mode);
      const read = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/messages/" + start.requestId));
      await action(page, "核对发送状态").click(); await read; await settleClick(page);
      assert.equal(await editor(page).inputValue(), originalText);
      assert.equal((await pinnedRows(page)).length, 1);
      assert.deepEqual(fixture.writes.map(write => write.route), ["messages"]);
    }
    assert.ok(fixture.reads.every(row => row.id === start.requestId));
    await editor(page).fill(independentText); await action(page, "排队").click();
    await page.getByText("已加入 Codex 队列，等待桌面接收", { exact: true }).waitFor();
    assert.deepEqual(fixture.writes.map(write => write.body.text), [originalText, independentText]);
    fixture.setMode("accepted");
    await editor(page).fill(originalText); await action(page, "核对发送状态").click();
    await page.waitForFunction(() => !document.querySelector(".conversation-composer textarea").value &&
      !Object.keys(localStorage).some(key => key.startsWith("pocket.messages.pinned.")));
    assert.equal(fixture.writes.length, 2);
    assert.deepEqual(fixture.probes, ["reconnect"]);
    await editor(page).fill(originalText); await action(page, "排队").click();
    await page.waitForFunction(() => document.querySelectorAll("[data-codex-request]").length === 2);
    assert.deepEqual(fixture.writes.map(write => write.route), ["messages", "native", "native"]);
    assert.notEqual(fixture.writes[2].body.requestId, start.requestId);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });

  test(`${engine}: an expired pin stays GET-only in the view that found it and a verified rejection permits a later explicit send`, { timeout: 25000 }, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    const fixture = fixtureRoutes(h); await fixture.configure();
    const start = await startPinned(h, fixture);
    // Advance only this record's age, leaving real browser deadlines and the persisted identity intact.
    await start.page.evaluate(() => {
      const key = Object.keys(localStorage).find(key => key.startsWith("pocket.messages.pinned."));
      const raw = localStorage.getItem(key);
      localStorage.setItem(key, String(Date.now() - 24 * 3600000 - 1) + raw.slice(raw.indexOf(":")));
    });
    await start.page.close();
    h.patchHistory(ids.regular, unavailableHistory);
    const page = await h.open();
    await page.waitForFunction(() => !Object.keys(localStorage).some(key => key.startsWith("pocket.messages.pinned.")));
    await editor(page).fill(originalText);
    for (const mode of ["404", "rejected"]) {
      fixture.setMode(mode);
      const read = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/messages/" + start.requestId));
      await action(page, "核对发送状态").click(); await read; await settleClick(page);
      assert.equal(fixture.writes.length, 1); assert.equal(await editor(page).inputValue(), originalText);
    }
    await action(page, "排队").click();
    await page.getByText("已加入 Codex 队列，等待桌面接收", { exact: true }).waitFor();
    assert.deepEqual(fixture.writes.map(write => write.route), ["messages", "native"]);
    assert.notEqual(fixture.writes[1].body.requestId, start.requestId);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });

  test(`${engine}: a simultaneous queue-only tab cannot write the same text while a pinned POST is in flight`, { timeout: 30000 }, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    const held = Promise.withResolvers(); t.after(held.resolve);
    const fixture = fixtureRoutes(h, held.promise); await fixture.configure();
    const first = await startPinned(h, fixture);
    h.patchHistory(ids.regular, unavailableHistory);
    const queueOnly = await h.open(); await editor(queueOnly).fill(originalText); await primary(queueOnly).click();
    await queueOnly.getByText("这条消息正在处理中，请稍后核对。", { exact: true }).waitFor();
    assert.equal(await editor(queueOnly).inputValue(), originalText); assert.equal(fixture.writes.length, 1);
    held.resolve(); await first.page.close();
    // Closing a tab releases its browser locks asynchronously, especially in WebKit.
    await queueOnly.waitForFunction(async () => !(await navigator.locks.query()).held.some(lock => lock.name.startsWith("pocket.send:")));
    const getOnly = queueOnly.waitForResponse(response => new URL(response.url()).pathname.endsWith("/messages/" + first.requestId));
    await primary(queueOnly).click(); await getOnly; await settleClick(queueOnly);
    assert.deepEqual(fixture.writes.map(write => write.route), ["messages"]);
    assert.equal(await editor(queueOnly).inputValue(), originalText);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });
}
