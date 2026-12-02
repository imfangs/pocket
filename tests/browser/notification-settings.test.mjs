import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { createHarness, engines } from './fixture.mjs';

const endpoint = 'https://push.invalid/pocket-fixture';
const vapidKey = createECDH('prime256v1').generateKeys().toString('base64url');
const settings = page => page.locator('.notification-setting');
const action = (page, name) => settings(page).getByRole('button', { name, exact: true });
const on = '关闭通知', off = '开启通知', verify = '核对通知状态';

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

async function openSettings(page) {
  if (!await page.locator('.sidebar.mobile-open').count()) await page.locator('.workspace-header .mobile-only').click();
  await page.locator('.sidebar.mobile-open .sidebar-settings').click();
  await settings(page).waitFor();
}

async function closeSettings(page) {
  await page.locator('dialog.settings-dialog header button').click();
  await page.locator('dialog.settings-dialog').waitFor({ state: 'detached' });
}

async function expectAction(page, name) {
  await action(page, name).waitFor();
  await page.waitForFunction(label =>
    [...document.querySelectorAll('.notification-setting button')].some(button => button.textContent.trim() === label && !button.disabled), name);
}

async function phone(h, { existing = false, mode = 'home', supported = true, platform = 'iPhone', slowSubscription = false } = {}) {
  // Model the device and shared subscription only. The application, dialogs,
  // machine routing, registration requests and recovery logic are the real build.
  await h.addInitScript(({ existing, mode, supported, platform, slowSubscription, endpoint, vapidKey }) => {
    const profiles = {
      iPhone: ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'],
      'iPad-desktop': ['MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'],
      Android: ['Linux armv8l', 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36'],
    };
    const [devicePlatform, userAgent] = profiles[platform];
    Object.defineProperties(navigator, {
      userAgent: { configurable: true, value: userAgent },
      platform: { configurable: true, value: devicePlatform },
      maxTouchPoints: { configurable: true, value: 5 },
      standalone: { configurable: true, value: mode === 'home' },
    });
    window.syntheticPush = { permissions: 0, subscriptions: 0, cancellations: 0, gestures: [] };
    if (!supported) {
      delete window.Notification;
      delete window.PushManager;
      return;
    }
    const metrics = window.syntheticPush;
    let permission = existing ? 'granted' : 'default';
    Object.defineProperty(window, 'Notification', { configurable: true, value: {
      get permission() { return permission; },
      async requestPermission() {
        metrics.permissions++;
        metrics.gestures.push(navigator.userActivation?.isActive ?? null);
        return permission = 'granted';
      },
    } });
    const bytes = Uint8Array.from(atob(vapidKey.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
    const deviceSubscription = () => {
      const bound = sessionStorage.getItem('synthetic.endpoint') || endpoint;
      return {
        endpoint: bound, options: { applicationServerKey: bytes.buffer },
        toJSON: () => ({ endpoint: bound, keys: { p256dh: 'fixture-public', auth: 'fixture-auth' } }),
        async unsubscribe() { metrics.cancellations++; sessionStorage.setItem('synthetic.subscription', 'off'); return true; },
      };
    };
    if (existing && sessionStorage.getItem('synthetic.subscription') === null) sessionStorage.setItem('synthetic.subscription', 'on');
    const registration = { pushManager: {
      getSubscription: async () => sessionStorage.getItem('synthetic.subscription') === 'on' ? deviceSubscription() : null,
      async subscribe({ applicationServerKey }) {
        if (String(new Uint8Array(applicationServerKey)) !== String(bytes)) throw new Error('Unexpected synthetic application server key');
        metrics.subscriptions++;
        if (slowSubscription) await new Promise(resolve => { metrics.finishSubscription = resolve; });
        sessionStorage.setItem('synthetic.subscription', 'on');
        return deviceSubscription();
      },
    } };
    Object.defineProperty(window, 'PushManager', { configurable: true, value: class SyntheticPushManager {} });
    Object.defineProperties(navigator.serviceWorker, {
      ready: { configurable: true, get: () => Promise.resolve(registration) },
      getRegistration: { configurable: true, value: async () => registration },
    });
  }, { existing, mode, supported, platform, slowSubscription, endpoint, vapidKey });
}

async function account(h, revoke) {
  let signedIn = true;
  await h.route(/\/api\/auth\/(status|login|logout)$/, async route => {
    const request = route.request(), operation = new URL(request.url()).pathname.split('/').at(-1);
    if (operation === 'logout') {
      if (signedIn) for (const value of request.postDataJSON()?.notificationEndpoints ?? []) revoke(value);
      signedIn = false;
    } else if (operation === 'login') signedIn = true;
    await route.fulfill({ json: { authenticated: signedIn }, headers: { 'X-Pocket-Machine': 'ged' } });
  });
}

async function logoutAndLogin(page) {
  await page.locator('.settings-logout-button').click();
  await page.locator('.access-screen #passphrase').fill('Synthetic notification session only');
  await page.getByRole('button', { name: '进入 Pocket', exact: true }).click();
  await page.locator('[data-thread-id]').first().waitFor();
}

async function macs(h, { ged = false, wandou = false, intercept } = {}) {
  const enabled = { ged, wandou }, calls = [];
  await h.route(/\/api\/(?:machines\/[^/]+\/)?notifications(?:\/(?:state|subscription))?$/, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const machine = path.match(/^\/api\/machines\/([^/]+)\//)?.[1] ?? 'ged';
    const call = { machine, path: path.split('/').at(-1), method: request.method(), endpoint: request.postDataJSON()?.endpoint };
    calls.push(call);
    const reply = data => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'X-Pocket-Machine': machine }, body: JSON.stringify(data) });
    if (intercept && await intercept({ call, route, reply, enabled })) return;
    if (call.path === 'notifications') return reply({ publicKey: vapidKey });
    if (call.path === 'state') return reply({ enabled: enabled[machine] && call.endpoint === endpoint });
    enabled[machine] = call.method === 'POST';
    return reply({ enabled: enabled[machine] });
  });
  return { enabled, calls, writes: () => calls.filter(call => call.path === 'subscription') };
}

function scenario(engine, title, run, options) {
  test(engine + ': ' + title, { timeout: 35000 }, async () => {
    const h = await createHarness(engine, options);
    try {
      await run(h);
      assert.deepEqual(h.errors, []);
      assert.deepEqual(h.unexpected, []);
    } finally { await h.close(); }
  });
}

for (const engine of engines) {
  scenario(engine, 'a late notification acknowledgement reflects the newer choice made in another tab', async h => {
    await phone(h, { existing: true });
    const registered = gate(), previousReply = gate();
    const { enabled, calls, writes } = await macs(h, { wandou: true, intercept: async ({ call, reply, enabled }) => {
      if (call.path !== 'subscription' || call.method !== 'POST') return;
      enabled[call.machine] = true;
      registered.release();
      await previousReply.promise;
      await reply({ enabled: true });
      return true;
    } });
    const first = await h.open(null);
    try {
      await openSettings(first);
      await expectAction(first, off);
      await action(first, off).click();
      await registered.promise;

      const second = await h.open(null);
      await openSettings(second);
      await expectAction(second, on);
      await action(second, on).click();
      await expectAction(second, off);
      assert.deepEqual(enabled, { ged: false, wandou: true });

      await first.bringToFront();
      const since = calls.length;
      previousReply.release();
      await action(first, off).or(action(first, on)).waitFor();
      assert.equal(await settings(first).getByRole('button').innerText(), off);
      assert.deepEqual(calls.slice(since), [{ machine: 'ged', path: 'state', method: 'POST', endpoint }]);
      assert.deepEqual(writes().map(call => [call.machine, call.method, call.endpoint]), [
        ['ged', 'POST', endpoint], ['ged', 'DELETE', endpoint],
      ]);
    } finally { previousReply.release(); }
  });

  scenario(engine, 'a failed logout refreshes the notification control after its Mac removal already committed', async h => {
    await phone(h, { existing: true });
    const { enabled, writes } = await macs(h, { ged: true, wandou: true });
    let signouts = 0;
    await h.route('**/api/auth/logout', route => {
      signouts++;
      return route.abort('failed');
    });
    const page = await h.open(null);
    await openSettings(page);
    await expectAction(page, on);
    await page.locator('.settings-logout-button').click();
    await page.locator('.access-toast').waitFor();
    assert.equal(signouts, 1);
    assert.deepEqual(enabled, { ged: false, wandou: true });
    await expectAction(page, off);
    assert.deepEqual(writes().map(call => [call.machine, call.method, call.endpoint]), [['ged', 'DELETE', endpoint]]);
    assert.equal(await page.locator('.access-screen #passphrase').count(), 0);
  });

  scenario(engine, 'a slow phone subscription cannot enroll a new login after the user has signed out', async h => {
    await phone(h, { slowSubscription: true });
    const { enabled, writes } = await macs(h, { wandou: true });
    await account(h, () => { enabled.ged = false; });
    const page = await h.open(null);
    await openSettings(page);
    await expectAction(page, off);
    await action(page, off).click();
    await page.waitForFunction(() => typeof window.syntheticPush.finishSubscription === 'function');
    await logoutAndLogin(page);
    await page.evaluate(() => window.syntheticPush.finishSubscription());
    await page.waitForFunction(() => sessionStorage.getItem('synthetic.subscription') === 'on');
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/notifications/state'),
      openSettings(page),
    ]);
    assert.deepEqual(enabled, { ged: false, wandou: true });
    await expectAction(page, off);
    assert.equal(writes().filter(call => call.method === 'POST').length, 0);
    assert.equal(await page.evaluate(() => window.syntheticPush.cancellations), 0);
  });

  scenario(engine, 'sign-out removes the enrolled and rotated endpoints while its old acknowledgement is delayed', async h => {
    const committed = gate(), release = gate(), finished = gate();
    const rotated = endpoint + '-rotated', other = endpoint + '-other-phone';
    const devices = { ged: new Set([other]), wandou: new Set([endpoint, rotated, other]) };
    await phone(h);
    await account(h, value => devices.ged.delete(value));
    const { writes } = await macs(h, { intercept: async ({ call, reply }) => {
      if (call.path === 'notifications') return false;
      const registered = devices[call.machine];
      if (call.path === 'state') { await reply({ enabled: registered.has(call.endpoint) }); return true; }
      if (call.method === 'DELETE') { registered.delete(call.endpoint); await reply({ enabled: false }); return true; }
      registered.add(call.endpoint);
      committed.release();
      try { await release.promise; await reply({ enabled: true }); } finally { finished.release(); }
      return true;
    } });
    const page = await h.open(null);
    try {
      await openSettings(page);
      await expectAction(page, off);
      await action(page, off).click();
      await committed.promise;
      // The first registration is already committed. Only its reply is delayed.
      // The same phone has meanwhile obtained a replacement subscription.
      await page.evaluate(value => sessionStorage.setItem('synthetic.endpoint', value), rotated);
      await logoutAndLogin(page);
      release.release();
      await finished.promise;
      await openSettings(page);
      await expectAction(page, off);
      assert.deepEqual([...devices.ged], [other]);
      assert.deepEqual([...devices.wandou], [endpoint, rotated, other]);
      assert.deepEqual(writes().filter(call => call.method === 'POST').map(call => [call.machine, call.endpoint]), [['ged', endpoint]]);
      assert.equal(await page.evaluate(() => window.syntheticPush.cancellations), 0);
    } finally { release.release(); }
  });

  scenario(engine, 'a failed notification lookup can be checked in settings and recovered on reconnect without prompting', async h => {
    await phone(h, { existing: true });
    let unavailable = true;
    const { calls, writes } = await macs(h, { ged: true, intercept: async ({ call, route }) => {
      if (call.path === 'notifications' && unavailable) { await route.abort('failed'); return true; }
    } });
    const page = await h.open(null);
    await openSettings(page);
    await expectAction(page, verify);
    const before = calls.length;
    await action(page, verify).click();
    await expectAction(page, verify);
    assert.ok(calls.length > before, 'The explicit check issued another read without closing settings');
    unavailable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expectAction(page, on);
    assert.deepEqual(writes(), []);
    assert.deepEqual([...new Set(calls.filter(call => call.path === 'state').map(call => call.endpoint))], [endpoint]);
    assert.equal(await page.evaluate(() => window.syntheticPush.permissions), 0);
  });

  for (const enabling of [true, false]) {
    scenario(engine, 'notification ' + (enabling ? 'enrollment' : 'removal') + ' with a lost response reads the committed device state without replay', async h => {
      const verb = enabling ? 'POST' : 'DELETE';
      await phone(h, { existing: !enabling, ...(engine === 'chromium' ? { platform: 'Android', mode: 'tab' } : {}) });
      const { calls, enabled, writes } = await macs(h, { ged: !enabling, wandou: true, intercept: async ({ call, enabled, route }) => {
        if (call.path !== 'subscription') return;
        enabled[call.machine] = call.method === 'POST';
        await route.abort('failed');
        return true;
      } });
      const page = await h.open(null);
      await openSettings(page);
      await expectAction(page, enabling ? off : on);
      await action(page, enabling ? off : on).click();
      await expectAction(page, enabling ? on : off);
      assert.deepEqual(writes(), [{ machine: 'ged', path: 'subscription', method: verb, endpoint }]);
      const sequence = calls.slice(calls.indexOf(writes()[0]) + 1);
      assert.ok(sequence.some(call => call.path === 'state' && call.endpoint === endpoint && call.machine === 'ged'));
      assert.deepEqual(enabled, { ged: enabling, wandou: true });
      const metrics = await page.evaluate(() => window.syntheticPush);
      assert.equal(metrics.subscriptions, Number(enabling));
      assert.equal(metrics.cancellations, 0, 'The shared browser subscription must survive disabling only one Mac');
      assert.equal(metrics.permissions, Number(enabling));
      if (metrics.gestures[0] !== null && enabling) assert.equal(metrics.gestures[0], true, 'Permission begins from the original tap');
      assert.equal(await settings(page).getByText(/Load failed|Failed to fetch/).count(), 0);
    });
  }

  scenario(engine, 'when the browser replaces a subscription during enrollment the original receipt cannot enable the replacement', async h => {
    await phone(h);
    const release = gate(), replacement = endpoint + '-renewed';
    const { calls, writes } = await macs(h, { intercept: async ({ call, route, reply }) => {
      if (call.path === 'state') { await reply({ enabled: call.endpoint === endpoint }); return true; }
      if (call.path === 'subscription') { await release.promise; await route.abort('failed'); return true; }
    } });
    const page = await h.open(null);
    try {
      await openSettings(page);
      await expectAction(page, off);
      await Promise.all([
        page.waitForRequest(request => new URL(request.url()).pathname === '/api/notifications/subscription'),
        action(page, off).click(),
      ]);
      await page.evaluate(value => sessionStorage.setItem('synthetic.endpoint', value), replacement);
      release.release();
      await expectAction(page, off);
      assert.deepEqual(writes(), [{ machine: 'ged', path: 'subscription', method: 'POST', endpoint }]);
      assert.deepEqual(calls.filter(call => call.path === 'state').map(call => call.endpoint), [endpoint, replacement]);
      assert.equal(await page.evaluate(() => window.syntheticPush.subscriptions), 1);
    } finally { release.release(); }
  });

  scenario(engine, 'a lost write and failed verification offer only a device status check until the Mac is reachable', async h => {
    await phone(h, { existing: true });
    let committed = false, available = false;
    const { calls, writes } = await macs(h, { ged: true, wandou: true, intercept: async ({ call, enabled, route }) => {
      if (call.path === 'subscription') {
        committed = true;
        enabled.ged = false;
        await route.abort('failed');
        return true;
      }
      if (committed && !available) { await route.abort('failed'); return true; }
    } });
    const page = await h.open(null);
    await openSettings(page);
    await expectAction(page, on);
    await action(page, on).click();
    await expectAction(page, verify);
    assert.equal(await action(page, on).count() + await action(page, off).count(), 0);
    available = true;
    await action(page, verify).click();
    await expectAction(page, off);
    assert.deepEqual(writes(), [{ machine: 'ged', path: 'subscription', method: 'DELETE', endpoint }]);
    assert.equal(calls.at(-1).endpoint, endpoint);
    assert.equal(await page.evaluate(() => window.syntheticPush.permissions + window.syntheticPush.cancellations), 0);
  });

  scenario(engine, 'an older device-state reply does not replace a reopened setting', async h => {
    await phone(h, { existing: true });
    const started = gate(), release = gate(), finished = gate();
    let delayed = false;
    const { writes } = await macs(h, { ged: true, intercept: async ({ call, reply }) => {
      if (call.path !== 'state' || call.machine !== 'ged' || delayed) return;
      delayed = true;
      started.release();
      try {
        await release.promise;
        await reply({ enabled: false });
      } finally { finished.release(); }
      return true;
    } });
    const page = await h.open(null);
    try {
      await openSettings(page);
      await started.promise;
      await closeSettings(page);
      await openSettings(page);
      await expectAction(page, on);
      release.release();
      await finished.promise;
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await expectAction(page, on);
      assert.deepEqual(writes(), []);
    } finally { release.release(); }
  });

  scenario(engine, 'switching computers while the old notification configuration is loading reads the new Mac only', async h => {
    await phone(h, { existing: true });
    const release = gate(), finished = gate();
    const { calls, writes } = await macs(h, { ged: false, wandou: true, intercept: async ({ call, reply }) => {
      if (call.machine !== 'ged' || call.path !== 'notifications') return;
      await release.promise;
      try { await reply({ publicKey: vapidKey }); } finally { finished.release(); }
      return true;
    } });
    const page = await h.open(null);
    try {
      await Promise.all([
        page.waitForRequest(request => new URL(request.url()).pathname === '/api/notifications'),
        openSettings(page),
      ]);
      await page.locator('.machine-picker select').selectOption('wandou');
      await page.waitForURL('**/?machine=wandou');
      await page.locator('[data-thread-id]').first().waitFor();
      await openSettings(page);
      await expectAction(page, on);
      release.release();
      await finished.promise;
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await expectAction(page, on);
      assert.deepEqual(calls.filter(call => call.path === 'state'), [
        { machine: 'wandou', path: 'state', method: 'POST', endpoint },
      ]);
      assert.deepEqual(writes(), []);
    } finally { release.release(); }
  });

  scenario(engine, 'reopening settings during enrollment remains tied to the original pending device registration', async h => {
    await phone(h);
    const release = gate();
    const { writes } = await macs(h, { intercept: async ({ call, enabled, route }) => {
      if (call.path !== 'subscription') return;
      await release.promise;
      enabled[call.machine] = true;
      await route.abort('failed');
      return true;
    } });
    const page = await h.open(null);
    try {
      await openSettings(page);
      await expectAction(page, off);
      await Promise.all([
        page.waitForRequest(request => new URL(request.url()).pathname === '/api/notifications/subscription'),
        action(page, off).click(),
      ]);
      await closeSettings(page);
      await openSettings(page);
      assert.equal(await action(page, off).and(page.locator(':enabled')).count(), 0, 'A second enrollment cannot start while the first is unresolved');
      release.release();
      await expectAction(page, on);
      assert.deepEqual(writes(), [{ machine: 'ged', path: 'subscription', method: 'POST', endpoint }]);
      assert.equal(await page.evaluate(() => window.syntheticPush.permissions), 1);
    } finally { release.release(); }
  });

  scenario(engine, 'iPhone and iPad Safari tabs open the installation guide without requesting notification permission', async h => {
    await phone(h, { mode: 'tab', platform: engine === 'webkit' ? 'iPhone' : 'iPad-desktop' });
    const { calls } = await macs(h);
    const page = await h.open(null);
    await openSettings(page);
    assert.equal(await action(page, off).count(), 0);
    await settings(page).getByText(/主屏幕/).waitFor();
    await page.getByRole('button', { name: '添加到主屏幕', exact: true }).click();
    const guide = page.locator('.install-dialog');
    await guide.getByText(/共享.*添加到主屏幕/).waitFor();
    await guide.getByRole('button', { name: '关闭对话框' }).click();
    await guide.waitFor({ state: 'detached' });
    assert.equal(await settings(page).isVisible(), true);
    assert.deepEqual(calls, []);
    assert.equal(await page.evaluate(() => window.syntheticPush.permissions), 0);
  }, { width: 320 });

  scenario(engine, 'a home-screen app that lacks push support explains its capability in place', async h => {
    await phone(h, { mode: 'home', supported: false });
    const { calls } = await macs(h);
    const page = await h.open(null);
    await openSettings(page);
    await settings(page).getByText(/不支持.*通知/).waitFor();
    assert.equal(await settings(page).getByRole('button').count(), 0);
    assert.equal(await page.getByRole('button', { name: '添加到主屏幕', exact: true }).count(), 0);
    assert.deepEqual(calls, []);
  });
}
