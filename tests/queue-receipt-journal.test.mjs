import test from "node:test";
import assert from "node:assert/strict";
import { createQueueReceiptJournal, createPinnedReceiptJournal, clearQueueReceiptJournal, maxPinnedReceiptsPerThread, queueReceiptTtlMs } from "../src/queueReceiptJournal.ts";
import { createHash } from "node:crypto";
import { queueFingerprint } from "../src/queueRequestIdentity.ts";

const tid = "a5602bc0-04d9-4359-9632-9eaa7131f02e", tid2 = "41c0c030-feed-43f4-9756-da6018abf971";
const a = "a705f6a3-6cc5-4361-a2ff-8a56965ca5b2", b = "a5e43bf0-1e3b-45d7-89c6-d69ec6aa52f0";
const run = `alpha:source-a:${tid}`, tabKey = "pocket.codex-queue.pending.v1." + run;
const hashA = "a".repeat(64), hashB = "b".repeat(64), manifest = hashA + "." + hashB;

class MemoryStorage {
  data = new Map();
  get length() { return this.data.size; }
  getItem(key) { return this.data.get(key) ?? null; }
  key(i) { return [...this.data.keys()][i] ?? null; }
  setItem(key, value) { this.data.set(key, value); }
  removeItem(key) { this.data.delete(key); }
}
class Tab extends EventTarget {
  constructor(shared, session = new MemoryStorage()) {
    super(); this.localStorage = shared; this.sessionStorage = session;
  }
  storageEvent(key, storageArea = this.localStorage) {
    const event = new Event("storage"); Object.assign(event, { key, storageArea }); this.dispatchEvent(event);
  }
}
const journal = tab => createQueueReceiptJournal(run, "source-a", tab);

test("text fingerprints survive independent tabs and restart without content; separate keys do not clobber another request", async () => {
  const local = new MemoryStorage(), first = new Tab(local), second = new Tab(local);
  const one = journal(first), two = journal(second);
  const secretText = "original fixture that must remain on its owner";
  const digest = await queueFingerprint(run, secretText, []);
  one.remember(a, digest);
  two.remember(b, hashB);
  assert.equal(local.length, 2);
  assert.equal(first.sessionStorage.length, 0);
  assert.equal(second.sessionStorage.length, 0);
  assert.equal(JSON.stringify([...local.data]).includes(secretText), false);
  const restored = journal(new Tab(local));
  assert.deepEqual(restored.read(), new Map([[a, digest], [b, hashB]]));
  restored.forget(a);
  assert.deepEqual(one.read(), new Map([[b, hashB]]));
  assert.equal(two.read().has(a), false);
});

test("shared records require a trusted matching machine, source and thread", () => {
  const shared = new MemoryStorage(), tab = new Tab(shared);
  journal(tab).remember(a, hashA);
  for (const [scope, source] of [[run, undefined], [run, "wrong-source"], [`alpha:unscoped:${tid}`, "unscoped"],
      [`alpha:unknown:${tid}`, "unknown"], ["alpha:source-a:invalid-thread", "source-a"]]) {
    const isolated = createQueueReceiptJournal(scope, source, tab);
    assert.equal(isolated.read().size, 0);
    isolated.remember(b, hashB);
    assert.equal(shared.length, 1);
    assert.equal(tab.sessionStorage.length, 0);
  }
  for (const [scope, source] of [[`beta:source-a:${tid}`, "source-a"], [`alpha:source-b:${tid}`, "source-b"],
      [`alpha:source-a:${tid2}`, "source-a"]]) assert.equal(createQueueReceiptJournal(scope, source, tab).read().size, 0);
});

test("a reused UUID cannot replace the first fingerprint or create a conflicting fallback copy", () => {
  const shared = new MemoryStorage(), tab = new Tab(shared), view = journal(tab);
  view.remember(a, hashA);
  view.remember(a, hashB);
  assert.equal(view.read().get(a), hashA);
  assert.equal(tab.sessionStorage.length, 0);
  view.forget(a);
  assert.equal(view.read().size, 0);
});

test("existing per-tab journal migrates only text; attachments keep the original per-tab journal", () => {
  const shared = new MemoryStorage(), first = new Tab(shared), other = new Tab(shared);
  first.sessionStorage.setItem(tabKey, JSON.stringify({[a]:hashA, [b]:manifest}));
  const view = journal(first);
  assert.deepEqual(view.read(), new Map([[a, hashA], [b, manifest]]));
  assert.deepEqual(JSON.parse(first.sessionStorage.getItem(tabKey)), {[b]:manifest});
  assert.deepEqual(journal(other).read(), new Map([[a, hashA]]));
  view.forget(b);
  view.remember(b, manifest);
  assert.deepEqual(JSON.parse(first.sessionStorage.getItem(tabKey)), {[b]:manifest});
  assert.equal(shared.length, 1);
  assert.equal(JSON.stringify([...shared.data]).includes(manifest), false);
});

test("TTL and invalid rows clean up across sources without extending a pending fingerprint on read", t => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis:["Date"], now:start });
  const shared = new MemoryStorage(), tab = new Tab(shared), view = journal(tab);
  view.remember(a, hashA);
  const key = shared.key(0), raw = shared.getItem(key);
  t.mock.timers.tick(queueReceiptTtlMs - 1);
  view.remember(a, hashA);
  assert.equal(view.read().get(a), hashA); assert.equal(shared.getItem(key), raw);
  t.mock.timers.tick(1);
  assert.equal(createQueueReceiptJournal(`alpha:source-b:${tid}`, "source-b", tab).read().size, 0);
  assert.equal(shared.getItem(key), null);
  shared.setItem(key, "malformed data");
  assert.equal(view.read().size, 0); assert.equal(shared.getItem(key), null);
  view.remember("invalid", hashA); view.remember(a, "body text"); assert.equal(shared.length, 0);
});

test("matching cross-tab storage events trigger re-reads and unrelated source or session events stay quiet", () => {
  const shared = new MemoryStorage(), tab = new Tab(shared), view = journal(tab);
  let reads = 0;
  const unsub = view.subscribe(() => reads++);
  view.remember(a, hashA);
  const key = shared.key(0);
  tab.storageEvent(key, tab.sessionStorage); tab.storageEvent("another-key");
  assert.equal(reads, 0);
  tab.storageEvent(key); tab.storageEvent(null);
  const other = createQueueReceiptJournal(`alpha:source-b:${tid}`, "source-b", tab);
  other.remember(b, hashB); tab.storageEvent(shared.key(1)); assert.equal(reads, 2);
  unsub(); tab.storageEvent(key); assert.equal(reads, 2);
});

test("machine logout invalidates old views and dormant legacy plaintext without clearing another machine or attachment recovery", () => {
  const shared = new MemoryStorage(), one = new Tab(shared), sleeping = new Tab(shared);
  const view = journal(one), old = journal(sleeping), beta = createQueueReceiptJournal(`beta:source-a:${tid}`, "source-a", one);
  view.remember(a, hashA); beta.remember(a, hashB);
  sleeping.sessionStorage.setItem(tabKey, JSON.stringify({[a]:hashA,[b]:manifest}));
  clearQueueReceiptJournal(null, one);
  assert.equal(view.read().get(a), hashA);
  clearQueueReceiptJournal("alpha", one);
  old.remember(a, hashA);
  assert.equal(old.read().has(a), false);
  const fresh = journal(sleeping);
  assert.deepEqual(fresh.read(), new Map([[b,manifest]]));
  fresh.remember(a, hashB); old.forget(a);
  assert.equal(journal(one).read().get(a), hashB);
  assert.equal(beta.read().get(a), hashB);
});

test("denied local storage falls back to bounded same-tab text recovery and remains clearable", t => {
  t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,0,1)});
  const tab = new Tab(null); Object.defineProperty(tab, "localStorage", { get() { throw new Error("blocked"); } });
  const view = journal(tab);
  view.remember(a, hashA); assert.equal(journal(tab).read().get(a), hashA);
  t.mock.timers.tick(queueReceiptTtlMs);
  assert.equal(view.read().size, 0);
  view.remember(b, hashB);
  clearQueueReceiptJournal("alpha", tab); view.remember(b, hashB);
  assert.equal(journal(tab).read().size, 0);
});

test("an unverified cached source preserves its own runtime identity without reading or altering trusted text", () => {
  const shared = new MemoryStorage(), tab = new Tab(shared), old = journal(tab);
  old.remember(a, hashA);
  tab.sessionStorage.setItem(tabKey, JSON.stringify({[a]:hashA}));
  const cached = createQueueReceiptJournal(run, undefined, tab);
  assert.equal(cached.read().size, 0);
  cached.remember(b, hashB); assert.deepEqual(cached.read(), new Map([[b,hashB]]));
  cached.forget(a); assert.deepEqual(JSON.parse(tab.sessionStorage.getItem(tabKey)), {[a]:hashA});
  assert.equal(journal(new Tab(shared)).read().get(b), undefined);
  assert.equal(createQueueReceiptJournal(run, undefined, tab).read().size, 0);
  cached.forget(b); assert.equal(cached.read().size, 0);
  cached.remember(b, hashB); clearQueueReceiptJournal("alpha", tab);
  cached.remember(a, hashA); assert.equal(cached.read().size, 0);
});

test("a legacy unscoped server keeps current-tab recovery only, including identities from the old session format", () => {
  const shared = new MemoryStorage(), tab = new Tab(shared), scope = `alpha:unscoped:${tid}`;
  const key = "pocket.codex-queue.pending.v1." + scope;
  tab.sessionStorage.setItem(key, JSON.stringify({[a]:hashA}));
  const view = createQueueReceiptJournal(scope, undefined, tab);
  view.remember(b, hashB);
  assert.deepEqual(createQueueReceiptJournal(scope, undefined, tab).read(), new Map([[a,hashA],[b,hashB]]));
  assert.equal(shared.length, 0);
  assert.equal(createQueueReceiptJournal(scope, undefined, new Tab(shared)).read().size, 0);
  view.forget(a); assert.equal(view.read().has(a), false);
  clearQueueReceiptJournal("alpha", tab);
  view.remember(a, hashA); assert.equal(view.read().size, 0);
});

test("fully blocked browser stores keep the original tab's pending request until confirmation or logout", () => {
  const tab = new Tab(null, null);
  const view = journal(tab);
  view.remember(a, hashA);
  assert.deepEqual(view.read(), new Map([[a,hashA]]));
  assert.equal(journal(tab).read().size, 0);
  view.forget(a); assert.equal(view.read().size, 0);
  view.remember(a, hashA); clearQueueReceiptJournal("alpha", tab); view.remember(b, hashB);
  assert.equal(view.read().size, 0);
});

test("logout cleanup preserves requests already written by a newly authenticated view", () => {
  const shared = new MemoryStorage(), old = new Tab(shared), loggedIn = new Tab(shared);
  journal(old).remember(a, hashA);
  const set = shared.setItem.bind(shared);
  let fresh;
  shared.setItem = (key, value) => {
    set(key, value);
    if (key.startsWith("pocket.codex-queue.logout.") && !fresh) {
      fresh = journal(loggedIn); fresh.remember(b, hashB);
    }
  };
  clearQueueReceiptJournal("alpha", old);
  assert.deepEqual(fresh.read(), new Map([[b,hashB]]));
});

const pinnedBody = "Inspect the original 轮次 after reconnect";
function pinnedTab(shared, locks = navigator.locks) {
  const tab = new Tab(shared);
  tab.navigator = { locks };
  return tab;
}
const pinned = tab => createPinnedReceiptJournal(run, "source-a", tab);

test("a composer sees scoped pending fingerprints without claiming another tab's receipt", async () => {
  const shared = new MemoryStorage(), owner = pinned(pinnedTab(shared)), tab = pinnedTab(shared), view = pinned(tab);
  const changes = [];
  const stop = view.subscribe(() => changes.push(view.getFingerprints()));
  const { record } = await owner.reserve(pinnedBody, a, tid);
  const [key] = shared.data.keys();
  tab.storageEvent(key);
  assert.deepEqual(view.getFingerprints(), [record.fingerprint]);
  assert.strictEqual(view.getFingerprints(), changes[0]);
  const elsewhere = createPinnedReceiptJournal(run.replace(tid, tid2), "source-a", tab);
  assert.deepEqual(elsewhere.getFingerprints(), []);
  await owner.settle(record);
  tab.storageEvent(key);
  assert.deepEqual(changes, [[record.fingerprint], []]);
  assert.equal(await view.match(pinnedBody), null);
  stop();
});

test("pinned writes reserve a recoverable scoped identity, keeping text, its bare digest and attachments off disk", async () => {
  const shared = new MemoryStorage(), tab = pinnedTab(shared), journal = pinned(tab);
  const digest = createHash("sha256").update(pinnedBody).digest("hex");
  const result = await journal.reserve("  " + pinnedBody + "\n", a, tid2);
  assert.equal(result.kind, "reserved");
  assert.deepEqual(result.record, { route: "messages", requestId: a, expectedTurnId: tid2,
    fingerprint: await queueFingerprint(run, pinnedBody, []), submittedTextSha256: digest });
  assert.equal(shared.length, 1); assert.equal(tab.sessionStorage.length, 0);
  const saved = [...shared.data].flat().join(" ");
  assert.ok(saved.includes(a) && saved.includes(tid2));
  assert.ok(!saved.includes(pinnedBody) && !saved.includes(digest));
  assert.equal(createQueueReceiptJournal(run, "source-a", tab).read().size, 0);
  assert.deepEqual(await pinned(pinnedTab(shared)).match(pinnedBody), result.record);
  assert.equal(await journal.match(pinnedBody + "!"), null);
  const repeated = await pinned(pinnedTab(shared)).reserve(pinnedBody, b, tid);
  assert.deepEqual(repeated, { kind: "existing", record: result.record });
});

test("simultaneous tabs claim one original; concurrent queue and pinned clicks never wait to become another send", async () => {
  const shared = new MemoryStorage(), first = pinned(pinnedTab(shared)), second = pinned(pinnedTab(shared));
  const records = await Promise.all([first.reserve(pinnedBody, a, tid), second.reserve(pinnedBody, b, tid2)]);
  assert.deepEqual(records.map(item => item.kind).sort(), ["existing", "reserved"]);
  assert.deepEqual(records[0].record, records[1].record);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const sending = first.withSendLock(pinnedBody, async () => { started.resolve(); await release.promise; });
  try {
    await started.promise;
    assert.equal(await second.withSendLock("  " + pinnedBody, async () => assert.fail("sibling wrote")), false);
    assert.equal(await second.withSendLock(pinnedBody + " independent", async () => {}), true);
  } finally { release.resolve(); }
  assert.equal(await sending, true);
});

test("the original claim never crosses source, chat, machine or logout; no capability or blocked storage prevents a first pin", async () => {
  const shared = new MemoryStorage(), tab = pinnedTab(shared), old = pinned(tab);
  assert.equal((await old.reserve(pinnedBody, a, tid2)).kind, "reserved");
  for (const [scope, source] of [[`beta:source-a:${tid}`, "source-a"], [`alpha:source-b:${tid}`, "source-b"],
      [`alpha:source-a:${tid2}`, "source-a"]]) {
    assert.equal(await createPinnedReceiptJournal(scope, source, tab).match(pinnedBody), null);
  }
  const cached = createPinnedReceiptJournal(run, undefined, tab);
  await assert.rejects(cached.match(pinnedBody));
  assert.deepEqual(await cached.reserve(pinnedBody, b, tid), { kind: "unavailable" });
  const older = pinned(pinnedTab(shared, null));
  assert.equal(await older.withSendLock(pinnedBody, async () => {}), true);
  assert.deepEqual(await older.match(pinnedBody), await old.match(pinnedBody));
  assert.deepEqual(await older.reserve("older", b, tid), { kind: "unavailable" });
  const readOnly = new MemoryStorage(); readOnly.setItem = () => { throw Error("storage full"); };
  assert.deepEqual(await pinned(pinnedTab(readOnly)).reserve(pinnedBody, b, tid), { kind: "unavailable" });
  clearQueueReceiptJournal("alpha", tab);
  assert.ok([...shared.data.keys()].every(key => !key.startsWith("pocket.messages.pinned.")));
  await assert.rejects(old.match(pinnedBody));
  const fresh = pinned(pinnedTab(shared));
  assert.equal(await fresh.match(pinnedBody), null);
  assert.equal((await fresh.reserve(pinnedBody, b, tid2)).kind, "reserved");
});

test("matching at the retention boundary checks only the captured ID, without extending its on-disk lifetime", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const shared = new MemoryStorage(), journal = pinned(pinnedTab(shared));
  const prior = (await journal.reserve(pinnedBody, a, tid)).record, raw = [...shared.data.values()];
  t.mock.timers.tick(queueReceiptTtlMs - 1);
  const reopened = pinned(pinnedTab(shared));
  assert.deepEqual(await reopened.match(pinnedBody), prior);
  assert.deepEqual([...shared.data.values()], raw);
  t.mock.timers.tick(1);
  const atExpiry = pinned(pinnedTab(shared));
  await atExpiry.pruneExpired();
  assert.equal(shared.length, 0);
  assert.deepEqual(atExpiry.getFingerprints(), [prior.fingerprint]);
  assert.deepEqual(await atExpiry.match(pinnedBody), prior);
  assert.equal(await pinned(pinnedTab(shared)).match(pinnedBody), null);
  assert.deepEqual(await reopened.reserve(pinnedBody, b, tid2), { kind: "existing", record: prior });
  assert.deepEqual(await atExpiry.match(pinnedBody), prior);
  await atExpiry.settle(prior);
  assert.deepEqual(atExpiry.getFingerprints(), []);
  assert.equal(await atExpiry.match(pinnedBody), null);
  const later = await atExpiry.reserve(pinnedBody, b, tid2);
  assert.equal(later.kind, "reserved");
  await reopened.settle(prior);
  assert.deepEqual(await reopened.match(pinnedBody), later.record);
});

test("a corrupt matching row blocks a fresh write and the per-thread cap preserves unresolved IDs", async () => {
  const shared = new MemoryStorage(), journal = pinned(pinnedTab(shared));
  const { record } = await journal.reserve(pinnedBody, a, tid);
  const key = shared.key(0), raw = shared.getItem(key);
  shared.setItem(key, "malformed");
  const recovered = pinned(pinnedTab(shared));
  await assert.rejects(recovered.match(pinnedBody));
  assert.deepEqual(await recovered.reserve(pinnedBody, b, tid2), { kind: "unavailable" });
  assert.equal(shared.getItem(key), "malformed");
  shared.setItem(key, raw);
  for (let index = 1; index < maxPinnedReceiptsPerThread; index++) {
    assert.equal((await journal.reserve("Independent input " + index, crypto.randomUUID(), tid)).kind, "reserved");
  }
  assert.deepEqual(await journal.reserve("One more", b, tid2), { kind: "unavailable" });
  assert.equal(shared.getItem(key), raw);
  await journal.settle({ ...record, expectedTurnId: tid2 });
  assert.equal(shared.getItem(key), raw);
  await journal.settle(record);
  assert.equal((await journal.reserve("One more", b, tid2)).kind, "reserved");
});
