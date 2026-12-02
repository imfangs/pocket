import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, engines, ids } from './fixture.mjs';

const original='a7100000-0000-4000-8000-000000000031';
const turnId='a7100000-0000-4000-8000-000000000032';
const offline={source:'rollout',runtime:'unavailable',canSend:false,canAttemptSend:false};
const text='Original queued input';
for (const engine of engines) {
  test(`${engine}: a deep queue observation describes only the original unresolved message and preserves the draft`, async t => {
    const h = await createHarness(engine, { width:390 });
    t.after(() => h.close());
    h.patchHistory(ids.regular, offline);
    const base = `/api/tasks/${ids.regular}/codex-queue`;
    const message = { requestId:original, text, status:'unknown' };
    const observed = { threadId:ids.regular, requestId:original, state:'absent_without_echo' };
    const actions = [];
    let result = observed, wrongMachine = false;
    await h.route('**/codex-queue**', route => {
      const req = route.request(), url = new URL(req.url());
      assert.equal(req.method(),'GET');
      if (url.pathname === base) return route.fulfill({json:{available:true,items:[message]}});
      assert.equal(url.pathname,base + '/' + original);
      if (url.search) actions.push(url.search);
      return route.fulfill({json:{...message, queueObservation:result}, headers:wrongMachine ? {'X-Pocket-Machine':'wandou'} : undefined});
    });
    const page = await h.open(), card = page.locator(`[data-codex-request="${original}"]`);
    const note = card.locator('small[role="status"]');
    const draft = page.getByRole('textbox',{name:'发送消息',exact:true});
    await draft.fill('unsent independent draft');
    await card.getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    assert.equal(await note.textContent(),'');
    const check = card.getByRole('button',{name:'核对状态',exact:true});
    await check.click();
    await note.filter({hasText:'本次核对时，Codex 待发队列中已没有这条消息，尚未查到对应的执行记录。'}).waitFor();
    for (const mismatch of [{...observed,threadId:ids.empty}, {...observed,requestId:turnId}]) {
      result = mismatch;
      await check.click();
      await note.filter({hasText:'已核对，仍无法确认原会话是否收到这条消息。'}).waitFor();
    }
    result = observed;
    wrongMachine = true;
    await check.click();
    await note.filter({hasText:'这次未能核对回执，可以重试。'}).waitFor();
    assert.deepEqual(actions, Array(4).fill('?depth=deep'));
    assert.equal(await draft.inputValue(),'unsent independent draft');
    assert.equal(h.calls.filter(c=>c.method !== 'GET' && !c.path.endsWith('/sync')).length,0);
    assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: explicitly checking a receipt announces the result only on that message`, { timeout: 30000 }, async t => {
    const h = await createHarness(engine, { width: 390 });
    t.after(() => h.close());
    h.patchHistory(ids.regular, offline);
    const second = 'a7100000-0000-4000-8000-000000000033';
    const withdrawal = { originalRequestId: original, operationId: 'b9000000-0000-4000-8000-000000000001',
      status: 'not_dispatched', code: 'queue_unverified', expectedRevision: 1 };
    const first = { requestId: original, text, status: 'unknown', withdrawal };
    const other = { requestId: second, text: 'Another original message', status: 'native_queued' };
    const manualReads = [];
    let release, started, fail = false, seenPassive;
    const passiveRead = new Promise(resolve => { seenPassive = resolve; });
    await h.route('**/codex-queue**', async route => {
      assert.equal(route.request().method(), 'GET');
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/codex-queue'))
        return route.fulfill({ json: { available: true, canWithdrawOwnQueued: true, items: [first, other] } });
      const id = url.pathname.split('/').at(-1);
      assert.ok([original, second].includes(id));
      if (url.searchParams.get('depth') === 'deep') {
        manualReads.push(id);
        await new Promise(resolve => { release = resolve; started(); });
        if (fail) return route.fulfill({ status: 503, json: { error: 'Temporary outage' } });
      } else seenPassive();
      return route.fulfill({ json: id === original ? first : other });
    });
    const page = await h.open();
    const card = page.locator(`[data-codex-request="${original}"]`), otherCard = page.locator(`[data-codex-request="${second}"]`);
    const note = row => row.locator('small[role="status"][aria-atomic="true"]');
    const draft = page.getByRole('textbox', { name: '发送消息', exact: true });
    await draft.fill('An independent unsent draft');
    await card.getByText('未提交撤回', { exact: true }).waitFor();
    await passiveRead;
    assert.equal(await note(card).textContent(), '');
    assert.equal(await note(otherCard).textContent(), '');
    async function check(row, name, outcome) {
      const requestStarted = new Promise(resolve => { started = resolve; });
      await row.getByRole('button', { name, exact: true }).click();
      await requestStarted;
      await note(row).filter({ hasText: '正在核对原消息…' }).waitFor();
      release();
      await note(row).filter({ hasText: outcome }).waitFor();
    }
    await check(card, '核对原消息', '已核对，仍无法确认原会话是否收到这条消息。');
    assert.equal(await note(otherCard).textContent(), '');
    fail = true;
    await check(card, '核对原消息', '这次未能核对回执，可以重试。');
    fail = false;
    await check(otherCard, '核对状态', '已核对，已有入队回执，原会话是否收到仍待确认。');
    assert.deepEqual(manualReads, [original, original, second]);
    assert.equal(await draft.inputValue(), 'An independent unsent draft');
    assert.equal(h.calls.filter(call => call.method !== 'GET' && !call.path.endsWith('/sync')).length, 0);
    assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, []);
  });

  test(`${engine}: a failed withdrawal leaves the original send independently checkable on its card`, { timeout: 30000 }, async t => {
    const h = await createHarness(engine, { width: 390 });
    t.after(() => h.close());
    h.patchHistory(ids.regular, offline);
    const base = `/api/tasks/${ids.regular}/codex-queue`;
    const withdrawal = { originalRequestId: original, operationId: 'b9000000-0000-4000-8000-000000000001',
      status: 'not_dispatched', code: 'queue_unverified', expectedRevision: 1 };
    const originalReads = [];
    let accepted = false;
    await h.route('**/codex-queue**', route => {
      const req = route.request(), url = new URL(req.url());
      assert.equal(req.method(), 'GET');
      if (url.pathname !== base) {
        assert.equal(url.pathname, base + '/' + original);
        originalReads.push(url.search);
        accepted ||= url.searchParams.get('depth') === 'deep';
      }
      const row = { requestId: original, text, withdrawal, status: accepted ? 'accepted' : 'unknown', ...(accepted ? { turnId } : {}) };
      return route.fulfill({ json: url.pathname === base ? { available: true, canWithdrawOwnQueued: true, items: [row] } : row });
    });

    const page = await h.open(), row = page.locator(`[data-codex-request="${original}"]`);
    await row.getByText('未提交撤回', { exact: true }).waitFor();
    await row.getByText('Codex 队列回执待核对', { exact: true }).waitFor();
    const check = row.getByRole('button', { name: '核对原消息', exact: true });
    const events = [];
    page.on('request', request => {
      if (request.method() !== 'GET') events.push(request.method() + ' ' + new URL(request.url()).pathname);
    });
    await check.click();
    await row.getByText('原会话已接收', { exact: true }).waitFor();
    assert.equal(await row.getByText('未提交撤回', { exact: true }).count(), 1);
    assert.equal(await check.count(), 0);
    assert.deepEqual(originalReads.filter(search => search === '?depth=deep'), ['?depth=deep']);
    assert.deepEqual(events, []);
    assert.deepEqual(h.errors, []);
    assert.deepEqual(h.unexpected, []);
  });

  test(`${engine}: native withdrawal keeps the draft, refuses a mismatched receipt and recovers the same operation across refresh`,{timeout:35000},async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());h.patchHistory(ids.regular,offline);
    const writes=[],reads=[];let allowRead=false;
    await h.route('**/codex-queue**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      const json=value=>route.fulfill({json:value});
      const row={requestId:original,text,status:'native_queued',withdrawRevision:7};
      if(path.endsWith('/codex-queue'))return json({available:true,canWithdrawOwnQueued:true,items:[row]});
      if(path.endsWith('/withdraw') && req.method()==='POST'){
        const body=req.postDataJSON();writes.push(body);
        assert.deepEqual(Object.keys(body).sort(),['expectedRevision','operationId']);
        assert.equal(body.expectedRevision,7);assert.match(body.operationId,/^[a-f\d-]{36}$/i);
        assert.ok(path.endsWith('/'+original+'/withdraw'));return route.abort('failed');
      }
      if(path.includes('/withdrawals/')){
        reads.push(path);assert.ok(path.endsWith('/'+original+'/withdrawals/'+writes[0].operationId));
        return json({originalRequestId:allowRead?original:turnId,operationId:writes[0].operationId,status:'withdrawn'});
      }
      return json(row);
    });
    const page=await h.open(), row=page.locator('[data-codex-request="'+original+'"]');
    const input=page.getByRole('textbox',{name:'发送消息',exact:true});await input.fill('Independent next draft');
    await row.getByRole('button',{name:'撤回',exact:true}).click();
    await row.getByText('撤回结果待核对',{exact:true}).waitFor();
    await row.getByRole('button',{name:'核对撤回',exact:true}).click();
    assert.equal(await row.getByText('已撤回',{exact:true}).count(),0);
    assert.equal(await input.inputValue(),'Independent next draft');
    await input.fill('');allowRead=true;await page.reload();await row.getByText('已撤回',{exact:true}).waitFor();
    assert.equal(writes.length,1);assert.ok(reads.length>=2);
    assert.equal(await row.getByRole('button',{name:'撤回',exact:true}).count(),0);
    assert.equal(await row.getByText('已加入 Codex 队列，等待桌面接收').count(),0);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: older services and unrelated receipts cannot grant withdrawal; accepted input reports the race`,{timeout:35000},async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());h.patchHistory(ids.regular,offline);
    let capable=false,showRevision=true,operation;const writes=[];
    await h.route('**/codex-queue**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      const json=value=>route.fulfill({json:value});
      const row={requestId:original,text,status:'native_queued',...(showRevision?{withdrawRevision:0}:{}),...(operation?{withdrawal:operation}:{})};
      if(path.endsWith('/codex-queue'))return json({available:true,...(capable?{canWithdrawOwnQueued:true}:{}),items:[row]});
      if(req.method()==='POST'){const body=req.postDataJSON();writes.push(body);operation={originalRequestId:original,operationId:body.operationId,status:'not_removed',code:'already_consumed',turnId};return json(operation);}
      return json(row);
    });
    const page=await h.open(),row=page.locator('[data-codex-request="'+original+'"]');await row.waitFor();
    const button=row.getByRole('button',{name:'撤回',exact:true});assert.equal(await button.count(),0);
    capable=true;showRevision=false;await page.reload();await row.waitFor();assert.equal(await button.count(),0);
    showRevision=true;await page.reload();await button.click();
    await row.getByText('原会话已接收，未能撤回',{exact:true}).waitFor();
    assert.equal(await row.getByText('已撤回',{exact:true}).count(),0);assert.equal(writes.length,1);
    await page.reload();await row.getByText('原会话已接收，未能撤回',{exact:true}).waitFor();assert.equal(writes.length,1);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}

for (const engine of engines) {
  test(`${engine}: a late withdrawal response stays on its original machine and the new machine never posts`,{timeout:35000},async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());
    const writes=[],checked=[];let entered,release;
    const arrived=new Promise(done=>entered=done),gate=new Promise(done=>release=done);t.after(release);
    await h.route('**/codex-queue**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname,remote=path.includes('/machines/wandou/');
      const headers={'X-Pocket-Machine':remote?'wandou':'ged'};
      const row={requestId:original,text:remote?'Other machine queued text':text,status:'native_queued',withdrawRevision:3};
      if(path.endsWith('/codex-queue'))return route.fulfill({headers,json:{available:true,canWithdrawOwnQueued:true,items:[row]}});
      if(req.method()==='POST'){
        writes.push({path,...req.postDataJSON()});entered();await gate;
        return route.fulfill({headers,json:{operationId:writes[0].operationId,originalRequestId:original,status:'withdrawn'}}).catch(()=>{});
      }
      if(path.includes('/withdrawals/')){checked.push(path);return route.fulfill({headers,json:{operationId:writes[0].operationId,originalRequestId:original,status:'withdrawn'}});}
      return route.fulfill({headers,json:row});
    });
    const page=await h.open(),row=page.locator('[data-codex-request="'+original+'"]');
    await row.getByRole('button',{name:'撤回',exact:true}).click();await arrived;
    // Pocket protects in-flight writes on navigation; this user explicitly leaves the old machine.
    page.removeAllListeners('dialog');
    page.on('dialog',dialog=>{assert.equal(dialog.type(),'beforeunload');void dialog.accept()});
    const initial=page.url(),remote=new URL(initial);remote.searchParams.set('machine','wandou');
    await page.goto(remote.href);await row.getByText('Other machine queued text').waitFor();
    release();await row.getByRole('button',{name:'撤回',exact:true}).waitFor();
    assert.equal(await row.getByText('已撤回',{exact:true}).count(),0);
    await page.goto(initial);await row.getByText('已撤回',{exact:true}).waitFor();
    assert.equal(writes.length,1);assert.ok(!writes[0].path.includes('/wandou/'));
    assert.ok(checked.length>0 && checked.every(path=>!path.includes('/wandou/')));
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}

for (const engine of engines) {
  test(`${engine}: a positive original turn overrides a previously withdrawn UI when the native records conflict`,{timeout:30000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);let operation,conflict=false,writes=0;
    await h.route('**/codex-queue**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      if(req.method()==='POST'){writes++;operation=req.postDataJSON().operationId;return route.fulfill({json:{operationId:operation,originalRequestId:original,status:'withdrawn'}})}
      const withdrawal=operation?{operationId:operation,originalRequestId:original,...(conflict?
        {status:'unknown',code:'conflicting_native_receipt',nativeDeleteConfirmed:true,turnId}:{status:'withdrawn'})}:null;
      const row={requestId:original,text,status:conflict?'accepted':'native_queued',...(conflict?{turnId}:{}),...(withdrawal?{withdrawal}:{withdrawRevision:0})};
      return route.fulfill({json:path.endsWith('/codex-queue')?{available:true,canWithdrawOwnQueued:true,items:[row]}:path.includes('/withdrawals/')?withdrawal:row});
    });
    const page=await h.open(),row=page.locator('[data-codex-request="'+original+'"]');
    await row.getByRole('button',{name:'撤回',exact:true}).click();await row.getByText('已撤回',{exact:true}).waitFor();
    conflict=true;await page.reload();
    await row.getByText('原会话已接收这条消息，撤回回执与原消息冲突',{exact:true}).waitFor();
    assert.equal(await row.getByRole('button',{name:'撤回',exact:true}).count(),0);
    assert.equal(await row.getByText('已撤回',{exact:true}).count(),0);assert.equal(writes,1);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}

for (const engine of engines) {
  test(`${engine}: one withdrawal click automatically resolves a durable pending operation with spaced reads only`,{timeout:30000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);
    let operationId,posts=0;const readTimes=[];
    await h.route('**/codex-queue**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      const receipt=status=>({originalRequestId:original,operationId,status});
      const row={requestId:original,text,status:'native_queued',...(operationId?{withdrawal:receipt('pending')}:{withdrawRevision:5})};
      if(path.endsWith('/codex-queue'))return route.fulfill({json:{available:true,canWithdrawOwnQueued:true,items:[row]}});
      if(req.method()==='POST'){posts++;operationId=req.postDataJSON().operationId;return route.fulfill({status:202,json:receipt('pending')})}
      if(path.includes('/withdrawals/')){
        assert.ok(path.endsWith('/'+original+'/withdrawals/'+operationId));readTimes.push(Date.now());
        return route.fulfill({json:receipt(readTimes.length>=2?'withdrawn':'pending')});
      }
      return route.fulfill({json:row});
    });
    const page=await h.open(),row=page.locator('[data-codex-request="'+original+'"]');
    await row.getByRole('button',{name:'撤回',exact:true}).click();
    await row.getByText('已撤回',{exact:true}).waitFor({timeout:15000});
    assert.equal(posts,1);assert.equal(readTimes.length,2);assert.ok(readTimes[1]-readTimes[0]>=1800);
    assert.equal(await row.getByRole('button',{name:'撤回',exact:true}).count(),0);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}
