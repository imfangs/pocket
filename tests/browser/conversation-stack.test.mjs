import test from 'node:test';import assert from 'node:assert/strict';
import {createHarness,engines,ids,refresh} from './fixture.mjs';
const third='a7400000-0000-4000-8000-000000000003';
const ref=id=>`::created-thread{threadId="${id}"}`;
const message=(id,text)=>({id,role:'assistant',phase:'final',text,turnId:'initial',timestamp:Date.now()+10});
const current=(page,title)=>page.locator('.inspector-title-trigger').filter({hasText:title}).waitFor();
async function installDirectory(page,h,rows,scope='smoke-ged'){
 const catalog={threads:rows,groups:[],projects:[{id:'fixture',name:'Project',paths:['/synthetic'],order:0,separator:false}],sourceInfo:{syncedAt:Date.now(),scope:'synthetic',pocketRead:{available:true,scope}},sourceError:null,csrfToken:'synthetic-token'};
 await page.route(/\/api\/(?:machines\/ged\/)?(?:catalog|sync)(?:\?|$)/,route=>route.fulfill({status:200,contentType:'application/json',headers:{'X-Pocket-Machine':'ged'},body:JSON.stringify(catalog)}));
 await page.route(new RegExp('/api/(?:machines/ged/)?tasks/'+third+'/'),async route=>{
  const path=new URL(route.request().url()).pathname,action=path.split('/').at(-1);
  const body=action==='attachments'?{attachments:[]}:action==='connection'?{status:'connected',checkedAt:Date.now()}:{source:action==='history'?'desktop':'rollout',resumeState:'resumed',runtime:'idle',canSend:action==='history',canQueue:true,canAttemptSend:true,messages:[message('third-answer','Third conversation body.')],outbox:[],pendingRequests:[],asyncQuestions:[],checkedAt:Date.now(),hasMore:false,pocketContent:rows.find(x=>x.id===third)?.pocketContent};
  await route.fulfill({status:200,contentType:'application/json',headers:{'X-Pocket-Machine':'ged'},body:JSON.stringify(body)});
 });
 return catalog;
}
async function refreshDirectory(page, catalog) {
 const delivered = page.waitForResponse(async response => {
  if (response.status() !== 200 || !/\/api\/(?:machines\/ged\/)?sync$/.test(new URL(response.url()).pathname)) return false;
  const body = await response.json().catch(() => null);
  return body?.sourceInfo?.pocketRead?.scope === catalog.sourceInfo.pocketRead.scope &&
   body.threads.map(thread => thread.id).join() === catalog.threads.map(thread => thread.id).join();
 }, {timeout:5000});
 // An online event can join an older sync. Request the installed directory
 // again after that read settles, until its own response has actually arrived.
 const retry = setInterval(() => void refresh(page).catch(() => {}), 100);
 try {
  const [response] = await Promise.all([delivered, refresh(page)]);
  assert.equal(await response.finished(), null);
 } finally { clearInterval(retry); }
}
async function swipeBack(page){
 await page.locator('.inspector').evaluate(async panel=>{
  const root=panel.querySelector('.conversation-messages'),box=root.getBoundingClientRect(),y=box.top+Math.min(70,box.height/2);
  for(const [type,x]of [['touchstart',24],['touchmove',170],['touchend',Math.min(innerWidth-10,300)]]){
   const touch={identifier:1,target:root,clientX:x,clientY:y},event=new Event(type,{bubbles:true,cancelable:true});
   Object.defineProperties(event,{touches:{value:type==='touchend'?[]:[touch]},changedTouches:{value:[touch]}});root.dispatchEvent(event);await new Promise(r=>setTimeout(r,40));
  }
 });
}
const noWrites=h=>{assert.ok(h.calls.filter(c=>c.method!=='GET').every(c=>c.path==='/api/sync'));assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);};
for(const engine of engines){
 test(`${engine}: an ordinary mobile list selection survives refresh and edge-back restores the list URL`, { timeout: 30000 }, async () => {
   const h = await createHarness(engine, { width: 390 });
   try {
     const page = await h.open(null);
     const initialLength = await page.evaluate(() => {
       history.replaceState({ fixture: 'preserve' }, '', '?machine=ged&extra=synthetic#discard');
       return history.length;
     });
     await page.locator(`.task-select[data-thread-id="${ids.empty}"]`).click();
     await current(page, '合成空会话');
     const expected = `?machine=ged&task=${ids.empty}`;
     const url = new URL(page.url());
     assert.equal(url.search, expected);
     assert.equal(url.hash, '');
     assert.deepEqual(await page.evaluate(() => [history.length, history.state]), [initialLength, { fixture: 'preserve' }]);
     await page.reload();
     await current(page, '合成空会话');
     assert.equal(await page.evaluate(() => sessionStorage.getItem('pocket.pending-task')), null);
     await swipeBack(page);
     await page.locator('.inspector').waitFor({ state: 'detached' });
     assert.equal(new URL(page.url()).search, '?machine=ged');
     await page.reload();
     await page.locator(`.task-select[data-thread-id="${ids.empty}"]`).waitFor();
     assert.equal(await page.locator('.inspector').count(), 0);
     noWrites(h);
   } finally { await h.close(); }
 });
 test(`${engine}: a second-machine deep link follows the selected row across leaving, returning and authentication`, { timeout: 30000 }, async () => {
   const h = await createHarness(engine, { width: 1280 });
   try {
     const machine = 'wandou';
     let authenticated = true;
     const auth = route => route.fulfill({ status: 200, contentType: 'application/json',
       headers: { 'X-Pocket-Machine': machine }, body: JSON.stringify({ authenticated }) });
     await h.route('**/api/machines/wandou/auth/status', auth);
     await h.route('**/api/machines/wandou/auth/logout', route => { authenticated = false; return auth(route); });
     await h.route('**/api/machines/wandou/auth/login', route => { authenticated = true; return auth(route); });
     const away = 'https://away.test/';
     await h.route(away, route => route.fulfill({ contentType: 'text/html', body: '<title>Other page</title>' }));
     const page = await h.open(ids.regular, machine);
     const expected = `?machine=${machine}&task=${ids.empty}`;
     await page.locator(`.task-select[data-thread-id="${ids.empty}"]`).click();
     await current(page, h.metadata(ids.empty, machine).title);
     assert.equal(new URL(page.url()).search, expected);
     await page.goto(away, { waitUntil: 'domcontentloaded' });
     await page.goBack({ waitUntil: 'domcontentloaded' });
     await current(page, h.metadata(ids.empty, machine).title);
     await page.reload({ waitUntil: 'domcontentloaded' });
     await current(page, h.metadata(ids.empty, machine).title);
     await page.getByRole('button', { name: '设置', exact: true }).click();
     await page.locator('.settings-logout-button').click();
     await page.locator('.access-screen #passphrase').waitFor();
     await page.reload({ waitUntil: 'domcontentloaded' });
     await page.locator('.access-screen #passphrase').waitFor();
     assert.equal(await page.locator('.inspector').count(), 0);
     assert.equal(new URL(page.url()).search, expected);
     await page.locator('#passphrase').fill('Synthetic route fixture');
     await page.getByRole('button', { name: '进入 Pocket', exact: true }).click();
     await current(page, h.metadata(ids.empty, machine).title);
     assert.ok(h.calls.every(call => call.machine === machine));
     noWrites(h);
   } finally { await h.close(); }
 });
 test(`${engine}: references build A B C back to B A then list, keeping drafts and reading offsets`,{timeout:30000},async()=>{
  const h=await createHarness(engine);try{
   h.patchHistory(ids.regular,{messages:[message('a-card',ref(ids.empty)+'\n\n'+('Earlier reading content.\n\n'.repeat(45)))]});
   h.patchHistory(ids.empty,{messages:[message('b-card',ref(third)+'\n\n'+('Second reading content.\n\n'.repeat(45)))]});
   const page=await h.open();const c={...h.metadata(ids.empty),id:third,title:'Third conversation',pocketContent:{...h.metadata(ids.empty).pocketContent,messageId:'third-answer'}};
   await installDirectory(page,h,[h.metadata(ids.regular),h.metadata(ids.empty),c]);await refresh(page);
   const input=()=>page.locator('.conversation-composer textarea'),reader=()=>page.locator('.conversation-messages');
   await input().fill('Draft A remains saved.');await input().blur();await reader().evaluate(n=>n.scrollTop=0);await page.waitForTimeout(70);
   const posA=await reader().evaluate(n=>n.scrollTop);await page.locator('.message-task-card').click();await current(page,'合成空会话');
   await input().fill('Draft B remains saved.');await input().blur();await reader().evaluate(n=>n.scrollTop=0);await page.waitForTimeout(70);
   const posB=await reader().evaluate(n=>n.scrollTop);await page.locator('.message-task-card').click();await current(page,'Third conversation');
   await swipeBack(page);await current(page,'合成空会话');assert.equal(await input().inputValue(),'Draft B remains saved.');assert.ok(Math.abs(await reader().evaluate(n=>n.scrollTop)-posB)<=2);
   await page.locator('[data-inspector-close]').click();await current(page,'合成已有会话');assert.equal(await input().inputValue(),'Draft A remains saved.');assert.ok(Math.abs(await reader().evaluate(n=>n.scrollTop)-posA)<=2);
   await swipeBack(page);await page.locator('.inspector').waitFor({state:'detached'});assert.equal(await page.evaluate(()=>new URL(location.href).searchParams.get('task')),null);noWrites(h);
  }finally{await h.close();}
 });
 test(`${engine}: same-thread reference does not add a level and notification replaces the reference chain`,{timeout:30000},async()=>{
  const h=await createHarness(engine);try{
   h.patchHistory(ids.regular,{messages:[message('links',ref(ids.regular)+'\n'+ref(ids.empty))]});const page=await h.open();
   await page.locator('.message-task-card').first().click();await current(page,'合成已有会话');await page.locator('.message-task-card').last().click();await current(page,'合成空会话');
   await page.evaluate(id=>window.dispatchEvent(new CustomEvent('pocket-open-task',{detail:id})),ids.regular);await current(page,'合成已有会话');
   await page.locator('[data-inspector-close]').click();await page.locator('.inspector').waitFor({state:'detached'});noWrites(h);
  }finally{await h.close();}
 });
 test(`${engine}: late unknown references are cancelled by a newer selection or a changed source owner`,{timeout:30000},async()=>{
  const h=await createHarness(engine);try{
   h.patchHistory(ids.regular,{messages:[message('unknown',ref(third))]});const page=await h.open();
   await page.route('**/api/sync',route=>route.fulfill({status:503,contentType:'application/json',headers:{'X-Pocket-Machine':'ged'},body:'{"error":"Synthetic weak connection"}'}));
   await page.locator('.message-task-card').click();await page.waitForURL(url=>url.searchParams.get('task')===third);await current(page,'合成已有会话');
   await page.evaluate(id=>window.dispatchEvent(new CustomEvent('pocket-open-task',{detail:id})),ids.empty);await current(page,'合成空会话');
   const c={...h.metadata(ids.empty),id:third,title:'Late third',pocketContent:{...h.metadata(ids.empty).pocketContent,messageId:'third-answer'}};
   const rows=[h.metadata(ids.regular),h.metadata(ids.empty)];
   const thirdRow=page.locator(`[data-thread-id="${third}"]`);
   await refreshDirectory(page,await installDirectory(page,h,[...rows,c]));
   await thirdRow.waitFor({state:'attached'});await current(page,'合成空会话');
   await page.locator('[data-inspector-close]').click();await page.locator('.inspector').waitFor({state:'detached'});
   await page.locator(`[data-thread-id="${ids.regular}"]`).click();await current(page,'合成已有会话');
   await refreshDirectory(page,await installDirectory(page,h,rows));await thirdRow.waitFor({state:'detached'});
   await page.locator('.message-task-card').click();
   await page.evaluate(()=>{const remove=Storage.prototype.removeItem;Storage.prototype.removeItem=function(key){if(this===sessionStorage&&key.includes('pending-task'))throw new Error('Synthetic blocked session removal');return remove.call(this,key);};});
   await refreshDirectory(page,await installDirectory(page,h,[...rows,c],'new-source'));
   await thirdRow.waitFor({state:'attached'});await page.waitForURL(url=>url.searchParams.get('task')===ids.regular);await current(page,'合成已有会话');
   assert.equal(await page.evaluate(()=>new URL(location.href).searchParams.get('task')),ids.regular);noWrites(h);
  }finally{await h.close();}
 });
 test(`${engine}: unavailable ancestors are skipped without entering a missing detail`,{timeout:30000},async()=>{
  const h=await createHarness(engine);try{
   h.patchHistory(ids.regular,{messages:[message('link',ref(ids.empty))]});const page=await h.open();await page.locator('.message-task-card').click();await current(page,'合成空会话');
   await installDirectory(page,h,[{...h.metadata(ids.regular),missing:true},h.metadata(ids.empty)]);await refresh(page);await page.waitForTimeout(100);
   await page.locator('[data-inspector-close]').click();await page.locator('.inspector').waitFor({state:'detached'});noWrites(h);
  }finally{await h.close();}
 });
 test(`${engine}: readable archived parents remain in the return chain`,{timeout:30000},async()=>{
  const h=await createHarness(engine);try{
   h.patchHistory(ids.regular,{messages:[message('archived-parent-link',ref(ids.empty))]});const page=await h.open();
   await page.locator('.message-task-card').click();await current(page,'合成空会话');
   await installDirectory(page,h,[{...h.metadata(ids.regular),archived:true},h.metadata(ids.empty)]);await refresh(page);await page.waitForTimeout(100);
   await page.locator('[data-inspector-close]').click();await current(page,'合成已有会话');noWrites(h);
  }finally{await h.close();}
 });

}
