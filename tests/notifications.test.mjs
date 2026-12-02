import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import webpush from 'web-push';
import { NavigatorStore } from '../server/store.mjs';
import { AccessControl } from '../server/auth.mjs';
import { Notifications, validateSubscription, notificationTitle } from '../server/notifications.mjs';
import { RECORDED_TERMINALS } from '../server/recorded-turn.mjs';
const id = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
function subscription(endpoint = 'https://web.push.apple.com/fixture') {
  const key = createECDH('prime256v1'); key.generateKeys();
  return { endpoint, keys: { p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(),'pocket-push-')), store = new NavigatorStore(directory);
  store.sync({threads:[{id,title:'Private task title',archived:false,updatedAt:1000}],projects:[],sourceInfo:{}});
  const state = { now:1000000, history:{source:'desktop',runtime:'active',latestTurnId:'turn-1',latestTurnStatus:'inProgress',pendingRequests:[]}, sends:[] };
  const options = {machineId:'ged',now:()=>state.now,send:async(...args)=>{state.sends.push(args);if(state.error)throw state.error;}};
  const desktop = {history:async()=>state.history}, service = new Notifications(store,desktop,options);
  t.after(()=>{service.stop();store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,service,state,directory,options,desktop};
}
test('push subscriptions reject arbitrary URLs, loopback, credentials, ports and invalid keys',()=>{
  for(const endpoint of ['http://web.push.apple.com/x','https://127.0.0.1/x','https://web.push.apple.com.evil.test/x','https://user@web.push.apple.com/x','https://web.push.apple.com:8000/x'])
    assert.throws(()=>validateSubscription(subscription(endpoint)),e=>e.status===400);
  assert.throws(()=>validateSubscription({endpoint:'https://web.push.apple.com/x',keys:{auth:'bad',p256dh:'bad'}}));
  assert.equal(validateSubscription(subscription()).endpoint,'https://web.push.apple.com/fixture');
});
test('only fresh owner transitions notify; fallback reads and an old completed task do not',async t=>{
  const {service:s,state,store}=fixture(t);s.subscribe(subscription());
  s.watch(id,{...state.history,runtime:'idle',latestTurnStatus:'completed'});assert.equal(store.db.prepare('SELECT count(*) AS n FROM push_deliveries').get().n,0);
  s.watch(id,state.history);
  state.history={source:'rollout',runtime:'idle',latestTurnStatus:'completed'};state.now+=11000;await s.tick();assert.equal(state.sends.length,0);
  state.history={source:'desktop',runtime:'idle',latestTurnId:'turn-1',latestTurnStatus:'completed',pendingRequests:[]};state.now+=11000;await s.tick();
  assert.equal(state.sends.length,1);const payload=JSON.parse(state.sends[0][1]);assert.equal(payload.body,'任务已完成');assert.equal(payload.threadId,id);assert.equal(payload.title,'Private task title');
  assert.equal(payload.machineId, 'ged');
  state.now+=11000;await s.tick();assert.equal(state.sends.length,1);
});
test('notification titles are readable, bounded and preserve authored Unicode',()=>{
 for(const value of [null,undefined,5,'','\n\t\u0000'])assert.equal(notificationTitle(value),'Pocket');
 assert.equal(notificationTitle('  Project\nname\t\u0000 — 任务  '),'Project name — 任务');
 assert.equal(notificationTitle('😀'.repeat(130)),'😀'.repeat(120));
});
test('notifications use the current conversation name when a queued event is delivered',async t=>{
 const {service,state,store}=fixture(t);service.subscribe(subscription());service.watch(id,state.history);
 state.history={...state.history,latestTurnStatus:'completed',messages:[{role:'assistant',text:'SYNTHETIC_CHAT_BODY_NOT_FOR_NOTIFICATION'}]};service.watch(id,state.history);
 store.sync({threads:[{id,title:'Renamed conversation',archived:false,updatedAt:2000}],projects:[],sourceInfo:{}});
 await service.deliver();const payload=JSON.parse(state.sends[0][1]);
 assert.equal(payload.title,'Renamed conversation');assert.equal(payload.body,'任务已完成');
 assert.ok(!state.sends[0][1].includes('SYNTHETIC_CHAT_BODY_NOT_FOR_NOTIFICATION'));
});
test('remote notifications retain their machine while the same thread ID remains local to its store', async t => {
  const { service, state, store, desktop, options } = fixture(t);
  service.stop();
  const remote = new Notifications(store, desktop, { ...options, machineId: 'wandou' });
  t.after(() => remote.stop());
  remote.subscribe(subscription());
  remote.watch(id, state.history);
  remote.watch(id, { ...state.history, runtime: 'idle', latestTurnStatus: 'completed' });
  await remote.deliver();
  assert.equal(JSON.parse(state.sends[0][1]).machineId, 'wandou');
  assert.equal(remote.config().machineId, 'wandou');
});
test('attention is deduplicated across reload and restart, keys stay private',async t=>{
  const {service:s,state,store,directory,desktop,options}=fixture(t);s.subscribe(subscription());s.watch(id,state.history);
  state.history={...state.history,pendingRequests:[{key:'request'}]};s.watch(id,state.history);await s.deliver();assert.equal(state.sends.length,1);
  const next=new Notifications(store,desktop,options);next.watch(id,state.history);await next.deliver();assert.equal(state.sends.length,1);next.stop();
  assert.equal(statSync(join(directory,'web-push-keys.json')).mode&0o777,0o600);assert.equal(next.keys.publicKey,s.keys.publicKey);
});
test('gone endpoints are removed; transient delivery failure has bounded retry and survives restart',async t=>{
  const {service:s,state,store,desktop,options}=fixture(t);const sub=subscription();s.subscribe(sub);s.watch(id,state.history);state.history={...state.history,latestTurnStatus:'failed'};s.watch(id,state.history);
  state.error={statusCode:503};await s.deliver();assert.equal(state.sends.length,1);await s.deliver();assert.equal(state.sends.length,1);
  const next=new Notifications(store,desktop,options);state.now+=31000;state.error={statusCode:410};await next.deliver();assert.equal(next.subscriptionState(sub.endpoint).enabled,false);next.stop();
});
test('Web Push payload is encrypted and VAPID authentication is included',t=>{
  const {service:s}=fixture(t),sub=subscription(),payload=JSON.stringify({body:'任务已完成'});
  const request=webpush.generateRequestDetails(sub,payload,{vapidDetails:{subject:'https://pocket.example.com',...s.keys}});
  assert.equal(request.headers['Content-Encoding'],'aes128gcm');assert.ok(request.headers.Authorization);assert.ok(!request.body.includes(Buffer.from(payload)));
});
test('a fallback read cannot consume a new source revision and permanently lose the completion',async t=>{
 const {service:s,state,store}=fixture(t);s.subscribe(subscription());s.watch(id,{...state.history,runtime:'idle',latestTurnStatus:'completed'});
 store.sync({threads:[{id,title:'Fixture',archived:false,updatedAt:2000}],projects:[],sourceInfo:{}});
 s.watch(id,{source:'rollout',runtime:'idle'});state.history={source:'desktop',runtime:'idle',latestTurnId:'turn-2',latestTurnStatus:'completed'};state.now+=11000;
 await s.tick();assert.equal(state.sends.length,1);assert.equal(JSON.parse(state.sends[0][1]).body,'任务已完成');
});
test('failed reads rotate so a fifth tracked task is not starved',async t=>{
 const {service:s,state,store}=fixture(t);s.subscribe(subscription());
 const ids=Array.from({length:5},(_,i)=>`task-${i}`);store.sync({threads:ids.map(id=>({id,title:id,archived:false,updatedAt:1000})),projects:[],sourceInfo:{}});
 for(const id of ids)s.watch(id,state.history);
 const reads=[];s.desktop={history:async id=>{reads.push(id);throw Error('offline');}};
 state.now+=11000;await s.tick();state.now+=11000;await s.tick();assert.ok(reads.includes('task-4'));
});
test('an approval handled on another client cancels its pending notification',async t=>{
 const {service:s,state}=fixture(t);s.subscribe(subscription());s.watch(id,state.history);s.watch(id,{...state.history,pendingRequests:[{key:'approval'}]});
 s.watch(id,state.history);await s.deliver();assert.equal(state.sends.length,0);
});
test('attention retries re-read the owner and do not deliver an already resolved request',async t=>{
 const {service:s,state}=fixture(t);s.subscribe(subscription());s.watch(id,state.history);state.history={...state.history,pendingRequests:[{key:'approval'}]};s.watch(id,state.history);
 state.error={statusCode:503};await s.deliver();assert.equal(state.sends.length,1);state.history={...state.history,pendingRequests:[]};state.now+=31000;state.error=null;
 await s.deliver();assert.equal(state.sends.length,1);
});

test('rotating the Pocket passphrase revokes notification endpoints and pending deliveries',t=>{
 const {service:s,state,store}=fixture(t);const auth=new AccessControl(store.directory,store.db);s.subscribe(subscription());s.watch(id,state.history);s.watch(id,{...state.history,latestTurnStatus:'completed'});
 auth.setPassphrase('new-private-test-passphrase');assert.equal(s.devices().length,0);assert.equal(store.db.prepare('SELECT count(*) AS n FROM push_deliveries').get().n,0);
});

test('signing out retires the named phone subscriptions and their notifications together with its session', async t => {
  const { makeApp } = await import('../server/index.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'pocket-notification-signout-'));
  const app = makeApp({ dataDir:directory, codexHome:directory, notifications:{send:async()=>{}},
    readSource:()=>({threads:[{id,title:'Fixture',archived:false}],projects:[],sourceInfo:{}}) });
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    app.server.closeAllConnections(); await new Promise(done=>app.server.close(done)); rmSync(directory,{recursive:true,force:true});
  });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const signIn = async () => {
    const response = await fetch(origin+'/api/auth/login', {method:'POST', headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({passphrase:readFileSync(app.auth.passphrasePath,'utf8').trim()})});
    assert.equal(response.status,200);
    return response.headers.get('set-cookie').split(';')[0];
  };
  const phone = await signIn(), other = await signIn();
  const {csrfToken} = await fetch(origin+'/api/catalog',{headers:{Cookie:phone}}).then(response=>response.json());
  const checksAfterBody = new Set();
  const authenticate = app.auth.authenticate.bind(app.auth);
  t.mock.method(app.auth,'authenticate',(request, ...args) => {
    if (request.url === '/api/notifications/subscription' && request.readableEnded)
      checksAfterBody.add(request.method);
    return authenticate(request,...args);
  });
  const write = (path, cookie, input, csrf = csrfToken, method = 'POST') => fetch(origin+path, {
    method, headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json','X-Navigator-Token':csrf},body:JSON.stringify(input)});
  const older = subscription('https://web.push.apple.com/previous-phone');
  const current = subscription('https://web.push.apple.com/current-phone');
  const kept = subscription('https://web.push.apple.com/other-device');
  for (const item of [older,current,kept]) {
    assert.equal((await write('/api/notifications/subscription',item===kept ? other : phone,item)).status,200);
  }
  // Another open Settings can finish registering the phone between the
  // compatibility DELETE and the final sign-out.
  assert.equal((await write('/api/notifications/subscription',phone,{endpoint:current.endpoint},csrfToken,'DELETE')).status,200);
  assert.equal((await write('/api/notifications/subscription',phone,current)).status,200);
  assert.deepEqual(checksAfterBody,new Set(['POST','DELETE']));
  const scheduler = new Notifications(app.store, {}, {send:async()=>{}});
  scheduler.enqueue(id,'completed','fixture-turn');
  const db = app.store.db;
  const snapshot = () => ({
    devices:db.prepare('SELECT id FROM push_devices ORDER BY id').all().map(r=>r.id),
    deliveries:db.prepare('SELECT device_id FROM push_deliveries ORDER BY device_id').all().map(r=>r.device_id),
  });
  const before = snapshot(), logout = {notificationEndpoints:[older.endpoint,current.endpoint]};
  assert.equal(before.devices.length,3); assert.deepEqual(before.deliveries,before.devices);
  assert.equal((await write('/api/auth/logout',phone,logout,'')).status,403);
  const tooMany = {notificationEndpoints:[...logout.notificationEndpoints,kept.endpoint]};
  assert.equal((await write('/api/auth/logout',phone,tooMany)).status,400);
  assert.deepEqual(snapshot(),before);
  // Both valid records remain intact if an operation fails midway through sign-out.
  db.exec("CREATE TEMP TRIGGER fixture_stop_logout BEFORE DELETE ON auth_sessions BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.equal((await write('/api/auth/logout',phone,logout)).status,500);
  db.exec('DROP TRIGGER fixture_stop_logout');
  assert.deepEqual(snapshot(),before);
  const completed = await write('/api/auth/logout',phone,logout);
  assert.equal(completed.status,200); assert.equal((await completed.json()).authenticated,false);
  const retained = createHash('sha256').update(kept.endpoint).digest('hex');
  assert.deepEqual(snapshot(),{devices:[retained],deliveries:[retained]});
  const signedIn = cookie => fetch(origin+'/api/auth/status',{headers:{Cookie:cookie}}).then(r=>r.json());
  assert.deepEqual(await signedIn(phone),{authenticated:false});
  assert.deepEqual(await signedIn(other),{authenticated:true});
  assert.equal((await write('/api/notifications/subscription',phone,current)).status,401);
  assert.deepEqual(await (await write('/api/notifications/state',other,{endpoint:kept.endpoint})).json(),{enabled:true});
});
test('a send accepted before any browser history read is followed through completion',async t=>{
 const {service:s,state}=fixture(t);s.subscribe(subscription());s.followSubmission(id,'turn-1');
 state.history={source:'desktop',runtime:'idle',latestTurnId:'turn-1',latestTurnStatus:'completed',pendingRequests:[]};state.now+=11000;
 await s.tick();assert.equal(state.sends.length,1);assert.equal(JSON.parse(state.sends[0][1]).body,'任务已完成');
});
test('following an accepted send retains pending approval state until the owner resolves it',t=>{
 const {service:s,state,store}=fixture(t);s.subscribe(subscription());s.watch(id,{...state.history,pendingRequests:[{key:'pending'}]});s.followSubmission(id,'turn-1');
 assert.deepEqual(JSON.parse(store.db.prepare('SELECT state FROM push_watches WHERE thread_id=?').get(id).state).requests,['pending']);
});
test('direct and queued HTTP sends register notification tracking without opening history',async t=>{
 const {makeApp}=await import('../server/index.mjs');
 const directory=mkdtempSync(join(tmpdir(),'pocket-send-watch-'));
 const openThread=t.mock.fn(async()=>{});
 const app=makeApp({dataDir:directory,codexHome:directory,openThread,readSource:()=>({threads:[{id,title:'Fixture',archived:false}],projects:[],sourceInfo:{}}),
  notifications:{send:async()=>{}},desktopRequest:async p=>p.operation==='history'?{ok:true,source:'desktop',resumeState:'resumed',runtime:'active',canSend:true,messages:[]}:{ok:true,turnId:'accepted-turn'}});
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>app.server.close(resolve));rmSync(directory,{recursive:true,force:true});});
 const base=`http://127.0.0.1:${app.server.address().port}`,authorization=`Bearer ${app.auth.localToken}`;
 const catalog=await fetch(base+'/api/catalog',{headers:{Authorization:authorization}}).then(r=>r.json());
 const post=(path,data)=>fetch(base+path,{method:'POST',headers:{Authorization:authorization,Origin:base,'Content-Type':'application/json','X-Navigator-Token':catalog.csrfToken},body:JSON.stringify(data)}).then(r=>r.json());
 await post('/api/notifications/subscription',subscription());
 const read=()=>JSON.parse(app.store.db.prepare('SELECT state FROM push_watches WHERE thread_id=?').get(id).state);
 const rid='bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
 assert.equal((await post(`/api/tasks/${id}/messages`,{requestId:rid,text:'Direct'})).status,'accepted');assert.equal(read().turn,'accepted-turn');
 app.store.db.prepare('DELETE FROM push_watches').run();
 const qid='cccccccc-cccc-7ccc-8ccc-cccccccccccc';
 assert.equal((await post(`/api/tasks/${id}/messages`,{requestId:qid,text:'Queued',enqueue:true})).status,'queued');
 const connection=await fetch(base+`/api/tasks/${id}/connection`,{headers:{Authorization:authorization}}).then(r=>r.json());
 assert.equal(connection.status,'connected');
 assert.equal((await post(`/api/tasks/${id}/outbox/${qid}/send`,{expectedRevision:0})).status,'accepted');assert.equal(read().turn,'accepted-turn');
 assert.equal(openThread.mock.callCount(),0);
});

const nativeA = '11111111-1111-7111-8111-111111111111';
const nativeB = '22222222-2222-7222-8222-222222222222';
const nativeRequest = '33333333-3333-7333-8333-333333333333';
const recorded = (turnId,status,at,fields={}) => ({source:'rollout',runtime:'unavailable',
  recordedTurn:{turnId,status,at,...fields}});

test('verified saved start and activity transition once to a fresh native completion across source changes',async t=>{
  const {service:s,store,state,desktop,options}=fixture(t);s.subscribe(subscription());
  s.watch(id,recorded(nativeA,'started',state.now-5000));
  state.now+=100;s.watch(id,recorded(nativeA,'activity',state.now,{action:'tool'}));
  await s.deliver();assert.equal(state.sends.length,0);
  state.now+=100;s.watch(id,recorded(nativeA,'completed',state.now));
  s.watch(id,recorded(nativeA,'completed',state.now));await s.deliver();
  const resumed=new Notifications(store,desktop,options);t.after(()=>resumed.stop());
  resumed.watch(id,{source:'desktop',runtime:'active',latestTurnId:nativeA,latestTurnStatus:'inProgress'});
  resumed.watch(id,{source:'desktop',runtime:'idle',latestTurnId:nativeA,latestTurnStatus:'completed'});
  await resumed.deliver();
  assert.deepEqual(state.sends.map(x=>JSON.parse(x[1]).body),['任务已完成']);
});

test('first saved terminal, wrong thread, stale, malformed, future and interrupted do not produce a terminal push',async t=>{
  const {service:s,state}=fixture(t);s.subscribe(subscription());
  s.watch(id,recorded(nativeA,'completed',state.now));
  state.now+=20;
  for(const value of [
    {...recorded(nativeB,'completed',state.now),threadId:nativeA},
    recorded(nativeB,'completed',state.now,{threadId:nativeA}),
    {...recorded(nativeB,'completed',state.now),source:'unavailable'},
    recorded(nativeB,'completed',state.now-21),recorded(nativeB,'completed',state.now+1),
    recorded('unknown','completed',state.now),recorded(nativeB,'failed',state.now,{startedAt:state.now+1}),
    {source:'rollout',recordedTurn:{turnId:nativeB,status:'completed'}},
    recorded(nativeB,'interrupted',state.now),recorded(nativeB,'completed',state.now+1)
  ]) s.watch(id,value);
  state.now+=5;s.watch(id,recorded(nativeB,'completed',state.now));
  state.now+=700000;s.watch(id,recorded(nativeRequest,'failed',state.now-650000));
  await s.deliver();assert.equal(state.sends.length,0);
});

test('leaving immediately after a single queued input requires its exact receipt and native end, across offline reads and restart',async t=>{
  const {service:s,state,store,desktop,options}=fixture(t);s.subscribe(subscription());
  s.followNativeSubmission(id,nativeRequest,state.now);
  const receipt={requestId:nativeRequest,status:'unknown'};
  const checks=[];desktop.officialQueue={check:async(threadId,requestId)=>{checks.push([threadId,requestId]);return receipt;}};
  state.history=recorded(nativeA,'completed',state.now-100);
  state.now+=11000;await s.tick();assert.equal(checks.length,0);assert.equal(state.sends.length,0);
  state.now+=11000;state.history=recorded(nativeA,'failed',state.now);await s.tick();
  assert.deepEqual(checks,[[id,nativeRequest]]);assert.equal(state.sends.length,0);
  Object.assign(receipt,{status:'accepted',turnId:nativeB});
  state.now+=11000;await s.tick();assert.equal(state.sends.length,0,'another turn cannot satisfy this submission');
  state.history={source:'unavailable'};state.now+=11000;await s.tick();assert.equal(state.sends.length,0);
  s.stop();const resumed=new Notifications(store,desktop,options);t.after(()=>resumed.stop());
  state.now+=11000;state.history=recorded(nativeB,'failed',state.now);await resumed.tick();
  assert.deepEqual(state.sends.map(x=>JSON.parse(x[1]).body),['任务执行失败']);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM push_native_submissions').get().n,0);
  state.now+=11000;await resumed.tick();assert.equal(state.sends.length,1);
});

test('a queued native submission can be confirmed by the original live owner, with no browser history read',async t=>{
  const {service:s,state,desktop}=fixture(t);s.subscribe(subscription());s.followNativeSubmission(id,nativeRequest,state.now);
  desktop.officialQueue={check:async(threadId,requestId)=>({threadId,requestId,status:'accepted',turnId:nativeA})};
  state.now+=11000;state.history={source:'desktop',runtime:'idle',latestTurnId:nativeA,latestTurnStatus:'completed'};
  await s.tick();assert.equal(state.sends.length,1);
  state.now+=11000;state.history=recorded(nativeA,'completed',state.now-11000);await s.tick();
  assert.equal(state.sends.length,1);
});

test('rollout events, including an end, preserve pending owner attention and leave its retry for an owner read',async t=>{
  const {service:s,state,store}=fixture(t);s.subscribe(subscription());s.watch(id,state.history);
  const waiting={...state.history,asyncQuestions:[{key:'answer'}],pendingRequests:[{key:'approval'}]};
  s.watch(id,waiting);state.history={source:'rollout'};await s.deliver();
  state.now+=100;state.history=recorded(nativeA,'completed',state.now);
  s.watch(id,state.history);await s.deliver();
  assert.deepEqual(state.sends.map(x=>JSON.parse(x[1]).body),['任务已完成']);
  const owner=JSON.parse(store.db.prepare('SELECT state FROM push_watches WHERE thread_id=?').get(id).state);
  assert.deepEqual(owner.requests,['answer','approval']);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM push_deliveries WHERE kind='attention' AND status='pending'").get().n,2);
  state.now+=31000;state.history=waiting;await s.deliver();
  assert.equal(state.sends.filter(x=>JSON.parse(x[1]).body==='任务需要你处理').length,2);
});

test('native tracking requires a subscribed device, ignores failed/shutdown reads and lets fresh queued checks retry',async t=>{
  const {service:s,state,store,desktop}=fixture(t);
  s.followNativeSubmission(id,nativeRequest,state.now);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM push_watches').get().n,0);
  s.subscribe(subscription());s.followNativeSubmission(id,nativeRequest,state.now);
  state.now+=11000;state.history=recorded(nativeA,'completed',state.now);
  desktop.officialQueue={check:async()=>{throw Error('offline')}};
  await s.tick();assert.equal(state.sends.length,0);
  let resolve;let signal;
  const started=new Promise(done=>signal=done);
  desktop.officialQueue={check:()=>new Promise(done=>{resolve=done;signal()})};
  state.now+=11000;const attempt=s.tick();await started;s.stop();
  resolve({requestId:nativeRequest,status:'accepted',turnId:nativeA});await attempt;
  assert.equal(state.sends.length,0);
  assert.equal(store.db.prepare('SELECT turn_id FROM push_native_submissions WHERE request_id=?').get(nativeRequest).turn_id,null);
});

test('an in-flight history read cannot overwrite a newer owner request or lose the later confirmed terminal',async t=>{
  const {service:s,state,desktop,store}=fixture(t);s.subscribe(subscription());s.watch(id,state.history);state.now+=11000;
  let resolveRead,begin;
  const started=new Promise(done=>begin=done);
  desktop.history=()=>new Promise(done=>{resolveRead=done;begin()});
  const tick=s.tick();await started;
  const waiting={...state.history,latestTurnId:nativeA,pendingRequests:[{key:'later'}]};
  state.now++;s.watch(id,waiting);
  desktop.history=async()=>waiting;
  resolveRead({source:'desktop',runtime:'idle',latestTurnId:nativeB,latestTurnStatus:'completed',pendingRequests:[]});
  await tick;
  assert.deepEqual(JSON.parse(store.db.prepare('SELECT state FROM push_watches WHERE thread_id=?').get(id).state).requests,['later']);
  assert.deepEqual(state.sends.map(row=>JSON.parse(row[1]).body),['任务需要你处理']);
  state.now++;s.watch(id,recorded(nativeA,'completed',state.now));await s.deliver();
  assert.deepEqual(state.sends.map(row=>JSON.parse(row[1]).body),['任务需要你处理','任务已完成']);
});

test('the original five-column watch table remains readable and writable and watch deletion clears the new state',t=>{
  const {service:s,state,store}=fixture(t);s.subscribe(subscription());
  assert.equal(store.db.prepare('PRAGMA table_info(push_watches)').all().length,5);
  const legacy=JSON.stringify({turn:nativeA,status:'inProgress',active:true,requests:['prior']});
  store.db.prepare('INSERT INTO push_watches VALUES(?,?,?,?,?)').run(id,legacy,1000,state.now,state.now);
  s.watch(id,{source:'rollout'});s.followNativeSubmission(id,nativeRequest,state.now);
  assert.equal(store.db.prepare('SELECT state FROM push_watches WHERE thread_id=?').get(id).state,legacy);
  store.db.prepare('DELETE FROM push_watches WHERE thread_id=?').run(id);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM push_recorded_watches').get().n,0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM push_native_submissions').get().n,0);
});

test('a later turn finishing between checks cannot replace or hide the queued request’s own earlier terminal',async t=>{
  const {service:s,state,store,desktop,options}=fixture(t);s.subscribe(subscription());
  s.followNativeSubmission(id,nativeRequest,state.now);
  const b=recorded(nativeB,'failed',state.now+200).recordedTurn;
  const c=recorded(nativeA,'completed',state.now+350).recordedTurn;
  state.now+=11000;
  state.history={source:'rollout',runtime:'unavailable',recordedTurn:c,[RECORDED_TERMINALS]:[b,c]};
  desktop.officialQueue={check:async(threadId,requestId)=>({threadId,requestId,status:'accepted',turnId:nativeB})};
  s.stop();const restored=new Notifications(store,desktop,options);t.after(()=>restored.stop());
  await restored.tick();
  assert.deepEqual(state.sends.map(args=>JSON.parse(args[1]).body),['任务执行失败']);
  state.now+=11000;await restored.tick();assert.equal(state.sends.length,1);
});

test('HTTP native queue submission is followed after the client leaves without a history read',async t=>{
  const {makeApp}=await import('../server/index.mjs');
  const directory=mkdtempSync(join(tmpdir(),'pocket-native-queue-notify-'));
  let scheduler, offset=0;
  const file=join(directory,'sessions','isolated-rollout.jsonl');
  mkdirSync(join(directory,'sessions'));
  const registration=new DatabaseSync(join(directory,'state_5.sqlite'));
  registration.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT)');
  registration.prepare('INSERT INTO threads VALUES(?,?)').run(id,file);registration.close();
  const row=(type,payload,at)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()});
  const meta=row('session_meta',{id},Date.now());
  writeFileSync(file,meta+'\n');
  const sends=[], operations=[];
  t.mock.method(Notifications.prototype,'start',function(){scheduler=this});
  const app=makeApp({dataDir:directory,codexHome:directory,
    openThread:async()=>{},desktopRequest:async()=>({ok:false,code:'desktop_unavailable',sent:false}),
    readSource:()=>({threads:[{id,title:'Synthetic notification fixture',archived:false}],projects:[],sourceInfo:{}}),
    notifications:{now:()=>Date.now()+offset,send:async(_device,payload)=>sends.push(JSON.parse(payload))},
    officialQueue:{enabled:true,run:async payload=>{
      operations.push(payload);
      if(payload.operation==='probe')return {state:'available'};
      if(payload.operation==='baseline')return {state:'available',baseline:{anchors:[],atStart:true}};
      if(payload.operation==='add')return {state:'native_queued',queueId:nativeA};
      return {state:'accepted',turnId:nativeB};
    }}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{app.server.closeAllConnections();await new Promise(done=>app.server.close(done));rmSync(directory,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+app.server.address().port;
  const auth={Authorization:'Bearer '+app.auth.localToken};
  const catalog=await fetch(base+'/api/catalog',{headers:auth}).then(r=>r.json());
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{...auth,Origin:base,'Content-Type':'application/json',
    'X-Navigator-Token':catalog.csrfToken},body:JSON.stringify(body)});
  assert.equal((await post('/api/notifications/subscription',subscription())).status,200);
  const message={requestId:nativeRequest,text:'Synthetic queue notification fixture'};
  const result=await (await post('/api/tasks/'+id+'/send',{...message,intent:'queue-and-open'})).json();
  assert.equal(result.status,'native_queued');
  app.server.closeAllConnections(); // No history or receipt reads by the client.
  const terminalAt=Date.now();
  writeFileSync(file,[meta,row('event_msg',{type:'task_started',turn_id:nativeB},terminalAt),
    row('event_msg',{type:'task_complete',turn_id:nativeB},terminalAt),
    row('event_msg',{type:'task_started',turn_id:nativeA},terminalAt),
    row('event_msg',{type:'task_complete',turn_id:nativeA,error:{message:'synthetic failure'}},terminalAt),''].join('\n'));
  offset+=11000;await scheduler.tick();
  assert.deepEqual(operations.map(item=>item.operation),['probe','baseline','add','check']);
  assert.ok(operations.filter(item=>item.operation==='check').every(item=>item.threadId===id && item.requestId===message.requestId && item.text===message.text));
  assert.deepEqual(sends.map(p=>[p.threadId,p.body]),[[id,'任务已完成']]);
  offset+=11000;await scheduler.tick();assert.equal(sends.length,1);
});

test('a same-ID resume removes a provisional terminal before an outstanding queue receipt is confirmed',async t=>{
  const {service:s,state,desktop,store}=fixture(t);s.subscribe(subscription());
  s.followNativeSubmission(id,nativeRequest,state.now);
  let status='unknown';
  desktop.officialQueue={check:async(_id,requestId)=>({requestId,status,turnId:nativeB})};
  state.now+=11000;
  const first=recorded(nativeB,'completed',state.now).recordedTurn;
  state.history={source:'rollout',recordedTurn:first,[RECORDED_TERMINALS]:[first]};await s.tick();
  assert.equal(state.sends.length,0);
  status='accepted';state.now+=11000;
  const c=recorded(nativeA,'completed',state.now).recordedTurn;
  state.history={source:'rollout',recordedTurn:c,[RECORDED_TERMINALS]:[c]};
  await s.tick();assert.equal(state.sends.length,0);
  assert.equal(store.db.prepare('SELECT turn_id FROM push_native_submissions').get().turn_id,nativeB);
  state.now+=11000;
  const last=recorded(nativeB,'failed',state.now,{startedAt:first.at+100}).recordedTurn;
  state.history={source:'rollout',recordedTurn:last,[RECORDED_TERMINALS]:[c,last]};
  await s.tick();assert.deepEqual(state.sends.map(row=>JSON.parse(row[1]).body),['任务执行失败']);
});

test('a verified later start suppresses the unsent old completion for the same UUID',async t=>{
  const {service:s,state,store}=fixture(t);s.subscribe(subscription());
  s.watch(id,recorded(nativeA,'started',state.now));state.now++;
  s.watch(id,recorded(nativeA,'completed',state.now));state.now++;
  s.watch(id,recorded(nativeA,'started',state.now));await s.deliver();assert.equal(state.sends.length,0);
  assert.equal(store.db.prepare('SELECT status FROM push_deliveries').get().status,'superseded');
  state.now++;s.watch(id,recorded(nativeA,'completed',state.now));await s.deliver();
  assert.deepEqual(state.sends.map(row=>JSON.parse(row[1]).body),['任务已完成']);
});

test('a queue-only watch never reports a different owner turn, but an existing open watch keeps its transitions',async t=>{
  const {service:s,state,desktop}=fixture(t);s.subscribe(subscription());
  const live=(turn,status)=>({source:'desktop',runtime:status==='inProgress'?'active':'idle',latestTurnId:turn,latestTurnStatus:status,pendingRequests:[]});
  desktop.officialQueue={check:async(_id,requestId)=>({requestId,status:'accepted',turnId:nativeB})};
  s.followNativeSubmission(id,nativeRequest,state.now);
  state.now+=11000;state.history=live(nativeA,'inProgress');await s.tick();
  state.now+=11000;state.history=live(nativeA,'completed');await s.tick();
  state.now+=11000;state.history=recorded(nativeA,'completed',state.now);await s.tick();
  assert.deepEqual(state.sends,[]);
  state.now+=11000;state.history=live(nativeB,'completed');await s.tick();
  assert.equal(state.sends.length,1);
  s.watch(id,live(nativeA,'inProgress'));
  s.followNativeSubmission(id,nativeA,state.now);
  state.now++;state.history={...live(nativeA,'completed'),pendingRequests:[{key:'needs-input'}]};s.watch(id,state.history);
  await s.deliver();assert.deepEqual(state.sends.map(row=>JSON.parse(row[1]).body),['任务已完成','任务已完成','任务需要你处理']);
});

test('explicitly opening a previously queue-only watch starts ordinary watching without replaying previous activity',async t=>{
  const {service:s,state}=fixture(t);s.subscribe(subscription());s.followNativeSubmission(id,nativeRequest,state.now);
  state.history={source:'desktop',runtime:'active',latestTurnId:nativeA,latestTurnStatus:'inProgress'};
  state.now+=11000;await s.tick();
  s.watch(id,{...state.history,runtime:'idle',latestTurnStatus:'completed'});await s.deliver();assert.equal(state.sends.length,0);
  state.now++;s.watch(id,state.history);
  state.now++;s.watch(id,{...state.history,runtime:'idle',latestTurnStatus:'completed'});await s.deliver();assert.equal(state.sends.length,1);
});

test('revoking a second endpoint while the first push is in flight prevents the queued send to that device',async t=>{
  const {service:s,state}=fixture(t);
  const first=subscription('https://web.push.apple.com/first'),second=subscription('https://web.push.apple.com/second');
  s.subscribe(first);s.subscribe(second);s.watch(id,state.history);
  s.watch(id,{...state.history,latestTurnStatus:'completed'});
  let start,finish;
  const inflight=new Promise(resolve=>start=resolve);
  const deliveries=[];s.send=async sub=>{deliveries.push(sub.endpoint);if(deliveries.length===1){start(sub.endpoint);await new Promise(done=>finish=done)}};
  const send=s.deliver();const arrived=await inflight;const revoked=arrived===first.endpoint?second:first;
  s.unsubscribe(revoked.endpoint);finish();await send;
  assert.deepEqual(deliveries,[arrived]);assert.equal(s.subscriptionState(revoked.endpoint).enabled,false);
});

test('an expired binding starts a fresh eligibility window while a valid renewal preserves its original window',async t=>{
  const {service:s,state,store}=fixture(t);const old=subscription('https://web.push.apple.com/renewed');
  s.subscribe(old);state.now+=30*86400000+1;
  assert.equal(s.subscriptionState(old.endpoint).enabled,false);
  const active=subscription('https://web.push.apple.com/active');
  s.subscribe(active);s.watch(id,{source:'rollout'});const activeStart=state.now;
  state.now+=100;const terminal=recorded(nativeA,'completed',state.now);
  state.now+=100;s.subscribe(old);s.subscribe(active);
  assert.deepEqual(store.db.prepare('SELECT created_at FROM push_devices ORDER BY created_at').all().map(row=>row.created_at),[activeStart,state.now]);
  s.watch(id,terminal);await s.deliver();
  assert.deepEqual(state.sends.map(row=>row[0].endpoint),[active.endpoint]);
});

test('a gone response from an old in-flight binding cannot delete the endpoint’s replacement keys or its current job',async t=>{
  const {service:s,state}=fixture(t);const binding=subscription();
  s.subscribe(binding);s.watch(id,state.history);s.watch(id,{...state.history,latestTurnStatus:'completed'});
  let start,fail;const inFlight=new Promise(done=>start=done);
  s.send=async()=>{start();await new Promise((_done,reject)=>fail=reject)};
  const sending=s.deliver();await inFlight;
  state.now++;const replacement=subscription(binding.endpoint);s.subscribe(replacement);
  fail({statusCode:410});await sending;
  assert.equal(s.subscriptionState(replacement.endpoint).enabled,true);
  assert.equal(JSON.parse(s.devices()[0].subscription).keys.p256dh,replacement.keys.p256dh);
});

test('a same-millisecond rebind with the same keys keeps its new event even if an old send returns 410',async t=>{
  const {service:s,state,store}=fixture(t);const device=subscription();
  s.subscribe(device);s.watch(id,state.history);s.watch(id,{...state.history,latestTurnStatus:'completed'});
  let start,fail;const inFlight=new Promise(done=>start=done);
  s.send=async()=>{start();await new Promise((_done,reject)=>fail=reject)};
  const sending=s.deliver();await inFlight;
  s.unsubscribe(device.endpoint);s.subscribe(device);s.enqueue(id,'completed',state.history.latestTurnId);
  fail({statusCode:410});await sending;
  assert.equal(s.subscriptionState(device.endpoint).enabled,true);
  assert.equal(store.db.prepare('SELECT status FROM push_deliveries').get().status,'pending');
});

test('native withdrawal removes only its request watch and a consumed sibling still notifies for its own terminal once', async t => {
  const {makeApp} = await import('../server/index.mjs');
  const directory = mkdtempSync(join(tmpdir(),'pocket-withdraw-notify-'));
  const removed=randomUUID(), consumed=randomUUID(), uncertain=randomUUID(), other=randomUUID(), otherThread=randomUUID();
  const turn=randomUUID(), laterTurn=randomUUID(), queues=new Map(), sends=[];
  const file=join(directory,'sessions','isolated-rollout.jsonl');
  mkdirSync(join(directory,'sessions'));
  const registration=new DatabaseSync(join(directory,'state_5.sqlite'));
  registration.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT)');
  registration.prepare('INSERT INTO threads VALUES(?,?)').run(id,file);registration.close();
  const row=(type,payload,at)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()});
  let scheduler,clock=Date.now();
  const meta=row('session_meta',{id},clock);writeFileSync(file,meta+'\n');
  // Advance the desktop history cache and notification scheduler on the same clock.
  t.mock.method(Date,'now',()=>clock);
  t.mock.method(Notifications.prototype,'start',function(){scheduler=this;});
  const app=makeApp({dataDir:directory,codexHome:directory,openThread:async()=>{},
    readSource:()=>({threads:[id,otherThread].map(id=>({id,title:'Fixture',archived:false,updatedAt:1000})),projects:[],sourceInfo:{}}),
    desktopRequest:async()=>({ok:false,code:'desktop_unavailable',sent:false}),
    notifications:{send:async(_device,payload)=>sends.push(JSON.parse(payload))},
    officialQueue:{enabled:true,run:async p=>{
      if(p.operation==='probe')return {state:'available',canWithdrawOwnQueued:true};
      if(p.operation==='baseline')return {state:'available',baseline:{anchors:[],atStart:true}};
      if(p.operation==='add'){const queueId=randomUUID();queues.set(p.requestId,queueId);return {state:'native_queued',queueId};}
      if(p.operation==='withdraw'&&p.requestId===removed)return {state:'withdrawn',requestId:removed,queueId:queues.get(removed)};
      if(p.operation==='withdraw'&&p.requestId===consumed)return {state:'accepted',turnId:turn};
      if(['withdraw','check'].includes(p.operation))return {state:'unknown'};
      throw Error('Unexpected original queue operation');
    }}});
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  t.after(async()=>{app.server.closeAllConnections();await new Promise(done=>app.server.close(done));rmSync(directory,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+app.server.address().port,auth={Authorization:'Bearer '+app.auth.localToken};
  const catalog=await fetch(origin+'/api/catalog',{headers:auth}).then(r=>r.json());
  const post=async(path,body)=>{
    const r=await fetch(origin+path,{method:'POST',headers:{...auth,Origin:origin,'X-Navigator-Token':catalog.csrfToken,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.ok(r.ok);return r.json();
  };
  await post('/api/notifications/subscription',subscription());
  const active={source:'desktop',runtime:'active',latestTurnId:laterTurn,latestTurnStatus:'inProgress',pendingRequests:[]};
  scheduler.watch(id,active);scheduler.watch(id,{...active,pendingRequests:[{key:'existing-approval'}]});
  const db=app.store.db;
  const claims=()=>db.prepare('SELECT request_id FROM push_native_submissions ORDER BY request_id').all().map(row=>row.request_id);
  const attention=()=>db.prepare("SELECT id,status FROM push_deliveries WHERE thread_id=? AND kind='attention'").get(id);
  const originalWatch=()=>JSON.parse(db.prepare('SELECT state FROM push_watches WHERE thread_id=?').get(id).state);
  const originalAttention=attention(),watched=originalWatch();
  assert.equal(originalAttention.status,'pending');assert.deepEqual(watched.requests,['existing-approval']);
  for(const [thread,requestId] of [[id,removed],[id,consumed],[id,uncertain],[otherThread,other]])
    assert.equal((await post('/api/tasks/'+thread+'/send',{intent:'queue-and-open',requestId,text:'Synthetic '+requestId})).status,'native_queued');
  assert.deepEqual(claims(),[removed,consumed,uncertain,other].sort());
  const withdraw=requestId=>post('/api/tasks/'+id+'/codex-queue/'+requestId+'/withdraw',{operationId:randomUUID(),expectedRevision:0});
  assert.equal((await withdraw(uncertain)).status,'unknown');assert.deepEqual(claims(),[removed,consumed,uncertain,other].sort());
  assert.equal((await withdraw(removed)).status,'withdrawn');
  const late=await withdraw(consumed);assert.equal(late.status,'not_removed');assert.equal(late.turnId,turn);
  assert.deepEqual(claims(),[consumed,uncertain,other].sort());assert.deepEqual(originalWatch(),watched);assert.deepEqual(attention(),originalAttention);

  // The latest visible turn is an unrelated interruption. Only the exact retained
  // native submission can deliver the earlier consumed turn's terminal.
  writeFileSync(file,[meta,row('event_msg',{type:'task_started',turn_id:turn},clock+1),
    row('event_msg',{type:'task_complete',turn_id:turn},clock+2),
    row('event_msg',{type:'task_started',turn_id:laterTurn},clock+3),
    row('event_msg',{type:'turn_aborted',turn_id:laterTurn},clock+4),''].join('\n'));
  for(let i=0;i<4;i++){clock+=11000;await scheduler.tick();}
  const eventId=createHash('sha256').update(id+':completed:'+turn).digest('hex');
  assert.deepEqual(sends.map(p=>[p.threadId,p.eventId,p.body]),[[id,eventId,'任务已完成']]);
  assert.deepEqual(claims(),[uncertain,other].sort());assert.deepEqual(attention(),originalAttention);
});
