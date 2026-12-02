import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { changeNotificationBinding, clearNotificationSession, logoutWithNotifications, readNotificationBinding } from '../src/notificationBinding.ts';
import { createApiClient, setToken } from '../src/api.ts';
import { currentMachineId } from '../src/machineScope.ts';

const machine = currentMachineId();
const first = 'https://push.invalid/first', second = 'https://push.invalid/second';
const makeKey = () => new Uint8Array(createECDH('prime256v1').generateKeys());
const signal = () => new AbortController().signal;

function fixture(t, { differentKey = false, receipt, permission, logout, sessionStatus } = {}) {
  clearNotificationSession(machine);
  t.after(() => clearNotificationSession(machine));
  const publicKey = makeKey(), deviceKey = differentKey ? makeKey() : publicKey;
  const encoded = Buffer.from(publicKey).toString('base64url');
  const current = { endpoint: first };
  const bindings = new Set(), requests = [], nativeCalls = [];
  const registration = { pushManager: {
    async getSubscription() {
      const endpoint = current.endpoint;
      return {
        endpoint, options: { applicationServerKey: deviceKey.buffer },
        toJSON: () => ({ endpoint, keys: { auth: 'synthetic', p256dh: 'synthetic' } }),
        unsubscribe() { throw new Error('Unexpected global unsubscribe'); },
      };
    },
    subscribe() { throw new Error('Unexpected creation of a shared browser subscription'); },
  } };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    ...(previousWindow?.value ?? {}), PushManager: class {}, location: { search: '?machine='+machine },
    dispatchEvent() {},
  }});
  const worker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const notification = Object.getOwnPropertyDescriptor(globalThis, 'Notification');
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    ready: Promise.resolve(registration), getRegistration: async () => registration,
  } });
  Object.defineProperty(globalThis, 'Notification', { configurable: true, value: {
    requestPermission() { nativeCalls.push('prompt'); return permission ?? Promise.resolve('granted'); },
  } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else delete globalThis.window;
    if (worker) Object.defineProperty(navigator, 'serviceWorker', worker); else delete navigator.serviceWorker;
    if (notification) Object.defineProperty(globalThis, 'Notification', notification); else delete globalThis.Notification;
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const route = url.split('/').at(-1), body = init.body && JSON.parse(init.body), endpoint = body && body.endpoint;
    const method = init.method;
    requests.push({ route, method, endpoint, ...(route === 'logout' ? { endpoints:body.notificationEndpoints, token:init.headers['X-Navigator-Token'] } : {}) });
    let data;
    if (route === 'notifications') data = { publicKey: encoded };
    else if (route === 'logout') {
      for (const endpoint of body.notificationEndpoints ?? []) bindings.delete(endpoint);
      data = logout ? await logout() : { authenticated: false };
    } else if (route === 'status') data = await sessionStatus();
    else if (route === 'state') data = { enabled: bindings.has(endpoint) };
    else {
      assert.equal(route, 'subscription');
      if (receipt) data = await receipt({ bindings, endpoint, method, current });
      else {
        if (method === 'POST') bindings.add(endpoint); else bindings.delete(endpoint);
        data = { enabled: bindings.has(endpoint) };
      }
    }
    return data instanceof Response ? data : Response.json(data, { headers: { 'X-Pocket-Machine': machine } });
  });
  return { current, bindings, requests, nativeCalls };
}

test('a different VAPID key never replaces the browser subscription or writes to the selected Mac', async t => {
  const f = fixture(t, { differentKey: true });
  const { binding } = await readNotificationBinding(machine, signal());
  const change = changeNotificationBinding(machine, binding, signal());
  assert.deepEqual(f.nativeCalls, ['prompt'], 'The permission request starts during the direct invocation');
  await assert.rejects(change, /通知配置尚未同步/);
  assert.deepEqual(f.requests.map(x => x.route), ['notifications', 'state']);
});

test('a replaced endpoint before disable requires reading the current device before any mutation', async t => {
  const f = fixture(t);
  f.bindings.add(first); f.bindings.add(second);
  const before = await readNotificationBinding(machine, signal());
  f.current.endpoint = second;
  const after = await changeNotificationBinding(machine, before.binding, signal());
  assert.equal(after.binding.endpoint, second);
  assert.equal(after.binding.enabled, true);
  assert.deepEqual(f.requests.filter(x => x.route === 'subscription'), []);
  await changeNotificationBinding(machine, after.binding, signal());
  assert.deepEqual(f.requests.filter(x => x.route === 'subscription'),
    [{ route: 'subscription', method: 'DELETE', endpoint: second }]);
  assert.deepEqual([...f.bindings], [first]);
  assert.deepEqual(f.nativeCalls, []);
});

test('a malformed success receipt reconciles the exact endpoint and reports an unchanged setting', async t => {
  const f = fixture(t, { receipt: async () => ({ enabled: 'true' }) });
  const { binding } = await readNotificationBinding(machine, signal());
  const after = await changeNotificationBinding(machine, binding, signal());
  assert.deepEqual(after.binding, binding);
  assert.match(after.message, /仍未开启/);
  assert.deepEqual(f.requests.slice(-2), [
    { route: 'subscription', method: 'POST', endpoint: first },
    { route: 'state', method: 'POST', endpoint: first },
  ]);
});

test('a successful removal receipt can precede a newer enrollment of the same endpoint', async t => {
  const f = fixture(t, { receipt: async ({ bindings, endpoint, method }) => {
    assert.equal(method, 'DELETE');
    bindings.delete(endpoint);
    // The second registration has committed by the time the first reply arrives.
    bindings.add(endpoint);
    return { enabled: false };
  } });
  f.bindings.add(first);
  const { binding } = await readNotificationBinding(machine, signal());
  const result = await changeNotificationBinding(machine, binding, signal());
  assert.equal(result.binding.enabled, true);
  assert.equal(result.message, '');
  assert.deepEqual(f.requests.slice(-2), [
    { route:'subscription', method:'DELETE', endpoint:first }, { route:'state', method:'POST', endpoint:first },
  ]);
  assert.equal(f.requests.filter(call => call.route === 'subscription').length, 1);
});

test('enabling a replacement endpoint retires only the earlier enrollment on this Mac', async t => {
  const f = fixture(t);
  const other = 'https://push.invalid/another-device';
  f.bindings.add(other);
  const firstRead = await readNotificationBinding(machine, signal());
  await changeNotificationBinding(machine, firstRead.binding, signal());
  f.current.endpoint = second;
  const replacement = await readNotificationBinding(machine, signal());
  const result = await changeNotificationBinding(machine, replacement.binding, signal());
  assert.deepEqual(result.binding, { ...replacement.binding, enabled: true });
  assert.deepEqual([...f.bindings], [other, second]);
  await logoutWithNotifications(machine);
  assert.deepEqual([...f.bindings], [other]);
});

test('an uncertain retirement stays attached to the phone until its logout completes', async t => {
  let uncertain = true;
  const f = fixture(t, { receipt: async ({ bindings, endpoint, method }) => {
    if (method === 'POST') { bindings.add(endpoint); return { enabled:true }; }
    if (endpoint === first && uncertain) { uncertain = false; throw Error('retirement unavailable'); }
    bindings.delete(endpoint); return { enabled:false };
  } });
  const other = 'https://push.invalid/another-device';
  f.bindings.add(other);
  await changeNotificationBinding(machine, (await readNotificationBinding(machine, signal())).binding, signal());
  f.current.endpoint = second;
  await changeNotificationBinding(machine, (await readNotificationBinding(machine, signal())).binding, signal());
  assert.deepEqual([...f.bindings], [other, first, second]);
  await logoutWithNotifications(machine);
  assert.deepEqual(f.requests.find(call => call.route === 'logout').endpoints, [first, second]);
  assert.deepEqual([...f.bindings], [other]);
});


test('logout releases a pending permission prompt and the previous choice cannot enroll after login', async t => {
  const answer = Promise.withResolvers();
  const f = fixture(t, { permission: answer.promise });
  const { binding } = await readNotificationBinding(machine, signal());
  const change = changeNotificationBinding(machine, binding, signal());
  const cancelled = assert.rejects(change, { name: 'AbortError' });
  assert.deepEqual(f.nativeCalls, ['prompt']);
  setToken('original-session-csrf', machine);
  await logoutWithNotifications(machine);
  assert.equal(f.requests.find(r=>r.route === 'logout').token,'original-session-csrf');
  await cancelled;
  clearNotificationSession(machine); // the ending session has left the screen
  const reopened = await readNotificationBinding(machine, signal());
  answer.resolve('granted');
  assert.equal(reopened.binding.enabled, false);
  assert.equal(f.requests.filter(r=>r.route === 'subscription' && r.method === 'POST').length, 0);
  assert.deepEqual(f.requests.find(r=>r.route === 'logout').endpoints, [first]);
});

test('logout revokes the submitted and current endpoints despite a lost registration response', async t => {
  const committed = Promise.withResolvers(), late = Promise.withResolvers();
  const f = fixture(t, { receipt: async ({ bindings, endpoint, method }) => {
    if (method === 'POST') {
      bindings.add(endpoint); committed.resolve(); await late.promise;
      throw new TypeError('Lost response');
    }
    bindings.delete(endpoint); return { enabled: false };
  } });
  const { binding } = await readNotificationBinding(machine, signal());
  const changing = changeNotificationBinding(machine, binding, signal());
  await committed.promise;
  f.current.endpoint = second;
  f.bindings.add(second);
  await logoutWithNotifications(machine);
  assert.deepEqual(f.requests.find(r=>r.route === 'logout').endpoints, [first, second]);
  assert.deepEqual([...f.bindings], []);
  const before = f.requests.length;
  clearNotificationSession(machine);
  late.resolve();
  await changing;
  assert.equal(f.requests.length,before, 'Late work never reads with the next login');
  assert.equal((await readNotificationBinding(machine,signal())).binding.enabled,false);
});

for (const [changedMachine, cancelled] of [[machine, true], ['wandou', false]]) {
  test(`a permission dialog survives only the same notification session when ${changedMachine} signs out elsewhere`, async t => {
    const answer = Promise.withResolvers();
    const f = fixture(t, { permission: answer.promise });
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const values = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => values.get(key) ?? null } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else delete globalThis.localStorage; });
    const { binding } = await readNotificationBinding(machine, signal());
    const change = changeNotificationBinding(machine, binding, signal());
    // The suspended page can resume before its storage/BroadcastChannel event is delivered.
    values.set('pocket.reading-cache.epoch.v1.' + changedMachine, 'signed-out');
    answer.resolve('granted');
    if (cancelled) await assert.rejects(change, /登录已过期/);
    else assert.equal((await change).binding.enabled, true);
    assert.equal(f.requests.filter(row => row.route === 'subscription').length, cancelled ? 0 : 1);
  });
}

test('a fresh notification choice can complete with browser storage unavailable', async t => {
  const f = fixture(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('Storage unavailable'); } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else delete globalThis.localStorage; });
  const { binding } = await readNotificationBinding(machine, signal());
  const change = changeNotificationBinding(machine, binding, signal());
  assert.deepEqual(f.nativeCalls, ['prompt']);
  assert.equal((await change).binding.enabled, true);
  assert.equal(f.requests.filter(row => row.route === 'subscription').length, 1);
});


test('an ambiguous sign-out checks the original Mac once and never repeats endpoint removal or logout', async t => {
  for (const [name, logout, sessionStatus, expected] of [
    ['lost reply after sign-out', () => { throw new TypeError('Load failed'); }, () => ({authenticated:false}), true],
    ['empty successful response from an older Mac', () => ({}), () => ({authenticated:false}), true],
    ['still signed in', () => null, () => ({authenticated:true}), /退出未完成/],
    ['unconfirmed status', () => ({authenticated:'false'}), () => ({authenticated:'false'}), /无法确认/],
    ['unreachable status', () => ({}), () => { throw new TypeError('Load failed'); }, /无法确认/],
    ['wrong machine status', () => ({}), () => Response.json({authenticated:false}, {headers:{'X-Pocket-Machine':'wandou'}}), /无法确认/],
  ]) await t.test(name, async t => {
    const f = fixture(t, { logout, sessionStatus });
    if (expected === true) assert.equal(await logoutWithNotifications(machine),true);
    else await assert.rejects(logoutWithNotifications(machine),expected);
    assert.deepEqual(f.requests.map(row => [row.method,row.route]), [['DELETE','subscription'],['POST','logout'],['GET','status']]);
  });
});

test('an obsolete logout verification cannot lock a new session', async t => {
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  const f = fixture(t, { logout:() => ({}), sessionStatus() { started.resolve(); return result.promise; }});
  const ending = logoutWithNotifications(machine);
  await started.promise;
  clearNotificationSession(machine);
  assert.equal((await readNotificationBinding(machine, signal())).binding.enabled,false);
  result.resolve({authenticated:false});
  assert.equal(await ending,false);
  assert.equal(f.requests.filter(row => row.route === 'logout').length,1);
});


test('a late successful logout response cannot clear the next login’s CSRF token', async () => {
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  const tokens = [];
  const client = createApiClient(() => machine, async (url, init) => {
    if (url.endsWith('/auth/logout')) { started.resolve(); await late.promise; }
    if (url.endsWith('/notifications/state')) tokens.push(init.headers['X-Navigator-Token']);
    return Response.json({ authenticated: url.endsWith('/auth/login') }, { headers: { 'X-Pocket-Machine': machine } });
  }, () => {});
  const previous = client.api('/api/auth/logout','POST',{});
  await started.promise;
  await client.api('/api/auth/login','POST',{passphrase:'synthetic'});
  client.setToken('new-session-csrf',machine);
  late.resolve();
  await previous;
  await client.api('/api/notifications/state','POST',{endpoint:first});
  assert.deepEqual(tokens,['new-session-csrf']);
});
