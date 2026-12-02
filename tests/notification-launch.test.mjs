import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { IDBFactory } from 'fake-indexeddb';
import profile from './fixtures/client-profile.json' with {type:'json'};

const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const origin = 'https://pocket.example.test';
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const windowClient = (id, path = '/') => ({id, type:'window', frameType:'top-level', url:origin + path});
function fixture() {
  const indexedDB = new IDBFactory(), handlers = {}, opened = [], state = {windows:[], now:10000, openWindow:() => windowClient("launch")};
  class Clock extends Date { static now() { return state.now; } }
  function restart() {
    const self = {location:{origin}, addEventListener:(name, listener) => { handlers[name] = listener; },
      clients:{matchAll:async () => state.windows, openWindow:async target => { opened.push(target); return state.openWindow(); }}};
    vm.runInNewContext(source, {self, indexedDB, Date:Clock, URL, POCKET_CLIENT_CONFIG:profile, MessageChannel, setTimeout, clearTimeout});
  }
  restart();
  async function dispatch(name, event) {
    let settled; handlers[name]({...event,waitUntil:job => { settled = job; }}); await settled;
  }
  const click = (machineId = 'ged', threadId = a) => dispatch('notificationclick',{notification:{data:{machineId,threadId},close(){}}});
  async function start(client) {
    let reply;
    await dispatch('message',{source:client,data:{type:'pocket-notification-start'},ports:[{postMessage(data){reply = data;}}]});
    return reply;
  }
  const logout = (client,machineId,clearedAt) => dispatch('message',{source:client,data:{type:'pocket-clear-notification-launch',machineId,clearedAt},ports:[]});
  return {state,opened,click,start,logout,restart};
}
test('a delayed logout from an uncontrolled document cannot discard a later click for the same machine', async () => {
  const h = fixture();
  const logoutAt = h.state.now;
  h.state.now += 100;
  await h.click('ged', b);
  const fresh = windowClient('launch');
  h.state.windows = [fresh];
  await h.logout(fresh, 'ged', logoutAt);
  assert.equal((await h.start(fresh))?.threadId, b);
});
test('only one new top-level Pocket window can consume a click, across a worker restart', async () => {
  const h = fixture(), old = windowClient('draft','/?machine=wandou'), fresh = windowClient('launch'), other = windowClient('competing');
  h.state.windows = [old]; await h.click(); h.restart();
  assert.equal(await h.start(old),null);
  h.state.windows = [old,fresh,other]; assert.equal(await h.start(other),null);
  h.state.windows = [old,fresh]; assert.equal(await h.start({...fresh,frameType:'nested'}),undefined);
  assert.equal(await h.start({...fresh,url:origin+'/private-preview'}),undefined);
  const target = await h.start(fresh);
  assert.deepEqual({...target},{machineId:'ged',threadId:a,clickedAt:10000});
  assert.equal(await h.start(fresh),null);
});
test('explicit later route, expired click, future timestamps and unknown machine never open a pending target',async () => {
  for(const [route,age,machine] of [['/?machine=wandou',0,'ged'],['/?task='+b,0,'ged'],['/',30001,'ged'],['/',-1,'ged'],['/',0,'other']]) {
    const h = fixture(); await h.click(machine); h.state.now += age;
    const fresh = windowClient('launch',route); h.state.windows = [fresh];
    assert.equal(await h.start(fresh),null); fresh.url = origin + '/'; assert.equal(await h.start(fresh),null);
  }
});
test('a newer click replaces an older one and logout retires only the matching machine',async () => {
  const h = fixture(), fresh = windowClient('launch');
  await h.click(); h.state.now++; await h.click('wandou',b);
  await h.logout(windowClient('signed-out','/?machine=ged'),'ged');
  h.state.windows = [fresh]; const result = await h.start(fresh);
  assert.equal(result.machineId,'wandou'); assert.equal(result.threadId,b);
  h.state.windows = []; await h.click();
  await h.logout(windowClient('signed-out'),'ged'); h.state.windows = [fresh];
  assert.equal(await h.start(fresh),null);
});

test('a rejected launch, a host with no new window or ambiguous new windows leave no claim for a later icon tap',async () => {
  for (const mode of ['rejected','missing','multiple','direct']) {
    const h = fixture();
    h.state.openWindow = () => {
      if (mode === 'rejected') throw Error('openWindow unavailable');
      if (mode === 'multiple') h.state.windows = [windowClient('left'),windowClient('right')];
      if (mode === 'direct') return windowClient('launch','/?task=' + a);
      return null;
    };
    await h.click();
    const later = windowClient('later'); h.state.windows = [later];
    assert.equal(await h.start(later),null);
  }
});

test('a frozen focus pump from the earlier click cannot replace the newer machine handoff',async () => {
  const h = fixture(), original = windowClient('old','/?machine=ged');
  let finishFocus, posted;
  const ready = new Promise(resolve => { posted = resolve; });
  original.focus = () => new Promise(resolve => { finishFocus = resolve; });
  original.postMessage = (data, ports) => posted(ports[0]);
  h.state.windows = [original]; const first = h.click();
  const port = await ready; h.state.now++; await h.click('wandou',b);
  finishFocus(); port.postMessage('pocket-task-received'); await first; port.close();
  assert.deepEqual(h.opened,['/?machine=wandou&task=' + b]);
  const launched = windowClient('launch'); h.state.windows = [original,launched];
  assert.equal((await h.start(launched)).machineId,'wandou');
});
