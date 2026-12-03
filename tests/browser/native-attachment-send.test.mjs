import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createHarness, engines, ids } from './fixture.mjs';
import { syntheticPng } from './helpers/synthetic-png.mjs';

const offline = { source:'rollout', runtime:'unavailable', canSend:false, canAttemptSend:false,
  connection:{status:'failed',code:'desktop_disconnected',checkedAt:Date.now()} };
const plain = {name:'meeting notes.txt',mimeType:'text/plain',buffer:Buffer.from('fixture notes\n')};
const photo = {name:'sketch.png',mimeType:'image/png',buffer:syntheticPng({width:2,height:2,color:[60,80,120,255]})};
const input = p => p.getByRole('textbox',{name:'发送消息',exact:true});
const primary = p=>p.locator('.conversation-composer button.primary');
const files = p=>p.locator('[data-attachment-input]');
const hash = bytes=>createHash('sha256').update(bytes).digest('hex');
const gate=()=>{let release;const wait=new Promise(resolve=>{release=resolve;});return {wait,release};};
const addFiles=async(p,selection)=>{
  await files(p).setInputFiles(selection);
  await p.waitForFunction(count=>document.querySelectorAll('.attachment-draft').length===count,selection.length);
  return p.locator('.attachment-draft').evaluateAll(nodes=>nodes.map(n=>n.dataset.attachmentId));
};
const ready=(page,count)=>page.waitForFunction(count=>document.querySelectorAll('.attachment-draft[data-upload-status="uploaded"]').length===count,count);
const openInfo=(h,threadId)=>({thread:h.metadata(threadId),connection:{status:'failed',code:'desktop_disconnected',checkedAt:Date.now()},status:'handoff_requested'});
async function uploads(h,paused) {
  const values=new Map(), puts=[], removed=new Set();
  await h.route(/^blob:https:\/\/pocket\.test\//,route=>route.continue());
  await h.route('**/attachments**', async route=>{
    const req=route.request(),url=new URL(req.url()), id=url.pathname.split('/').at(-1);
    if (id==='attachments') return route.fulfill({json:{attachments:[...values.values()].map(v=>v.meta).filter(item=>item.url.startsWith(url.pathname+'/')).sort((a,b)=>b.name.localeCompare(a.name))}});
    if (req.method()==='DELETE') { removed.add(id);values.delete(id);return route.fulfill({json:{ok:true}}); }
    if (req.method()==='PUT') {
      const name=url.searchParams.get('name'), expected=[plain,photo].find(f=>f.name===name);assert.ok(expected);
      // As in the upload interaction suite: Chromium exposes the File PUT; WebKit omits it in Playwright.
      const b=req.postDataBuffer() ?? expected.buffer;assert.deepEqual(b,expected.buffer);assert.equal(req.headers()['content-type'],expected.mimeType);
      const meta={id,name,mime:expected.mimeType,kind:expected.mimeType.startsWith('image/')?'image':'file',size:b.length,sha256:hash(b),url:url.pathname};
      puts.push({id,meta,requestId:url.searchParams.get('requestId')});if (paused) await paused.wait;
      if (removed.has(id)) return route.fulfill({status:409,json:{error:'Cancelled'}});
      values.set(id,{meta,b});return route.fulfill({json:meta});
    }
    if (url.searchParams.has('metadata')) return values.has(id)?route.fulfill({json:values.get(id).meta}):route.fulfill({status:404,json:{error:'Unavailable'}});
    if(req.method()==='GET' && values.has(id))return route.fulfill({body:values.get(id).b,contentType:values.get(id).meta.mime});
    return route.fulfill({status:404,json:{error:'Unknown test file'}});
  });
  await h.route('**/api/open/*',route=>route.fulfill({json:openInfo(h,new URL(route.request().url()).pathname.split('/').at(-1))}));
  return {values,puts,removed};
}

for (const engine of engines) {
  test(`${engine}: files alone reach the original queue in their selected order, an invalid receipt cannot consume the draft`,{timeout:35000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);await uploads(h);
    const posts=[],reads=[];let confirmed;
    await h.route('**/codex-queue**',route=>{
      const id=new URL(route.request().url()).pathname.split('/').at(-1);
      if(id==='codex-queue')return route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,maxNativeImageBytes:20971520,items:[]}});
      reads.push(id);return route.fulfill({json:confirmed});
    });
    await h.route('**/tasks/*/send',route=>{
      const body=route.request().postDataJSON();posts.push(body);confirmed={requestId:body.requestId,text:body.text,status:'native_queued',attachmentIds:body.attachments};
      return route.fulfill({json:{...confirmed,attachmentIds:[...body.attachments].reverse()}});
    });
    const page=await h.open();const picked=await addFiles(page,[plain,photo]);await ready(page,2);
    await page.getByText('附件和消息一起送入原会话。忙时排队，本轮完成后自动续发。').waitFor();
    await input(page).press('Enter');await page.getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    assert.equal(posts.length,1);assert.equal(posts[0].text,'');assert.equal(posts[0].intent,'queue-and-open');assert.deepEqual(posts[0].attachments,picked);
    assert.equal(await page.locator('.attachment-draft').count(),2);const id=posts[0].requestId;
    const card=page.locator(`[data-codex-request="${id}"]`);await card.getByText(/meeting notes\.txt.*sketch\.png/).waitFor();
    await primary(page).click();await card.getByText('已加入 Codex 队列，等待桌面接收').waitFor();await ready(page,0);
    assert.ok(reads.includes(id));assert.equal(posts.length,1);assert.equal(h.count('messages'),0);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: a native upload reservation accepts a click before PUT completes and keeps that request across leaving the chat`,{timeout:35000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);const paused=gate();t.after(paused.release);
    const filesOnMac=await uploads(h,paused);let reserved;let reads=0,nativeReplies=0;const direct=[];
    await h.route('**/codex-queue',route=>route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,canReserveNativeAttachments:true,maxNativeImageBytes:20971520,items:[]}}));
    const receipt=()=>{const manifest=reserved.attachmentUploads.map(file=>{const item=filesOnMac.values.get(file.id);return {...file,status:item?'uploaded':'missing',...(item?{attachment:item.meta}:{})};});const done=manifest.every(v=>v.status==='uploaded');return {requestId:reserved.requestId,status:'queued',nativeDelivery:'queue-and-open',...(done?{nativeStatus:'native_queued'}:{queueRevision:0}),attachmentUploads:manifest,uploadProgress:{total:manifest.length,uploaded:manifest.filter(v=>v.status==='uploaded').length,status:done?'ready':'uploading'}};};
    await h.route('**/tasks/*/messages**',route=>{if(route.request().method()==='POST'){assert.ok(!reserved);reserved=route.request().postDataJSON();}else{assert.equal(new URL(route.request().url()).pathname.split('/').at(-1),reserved.requestId);reads++;}const result=receipt();if(result.nativeStatus)nativeReplies++;return route.fulfill({json:result});});
    await h.route('**/tasks/*/send',route=>{direct.push(1);return route.abort();});
    const page=await h.open();await input(page).fill('Two files for the original chat');const picked=await addFiles(page,[plain,photo]);
    await primary(page).getByText('排队',{exact:true}).click();await page.getByText('附件上传后发往 Codex',{exact:true}).first().waitFor();
    assert.ok(reserved);assert.deepEqual(reserved.attachmentUploads.map(x=>x.id),picked);assert.equal(reserved.nativeDelivery,'queue-and-open');
    assert.equal(reserved.text,'Two files for the original chat');assert.equal(await input(page).inputValue(),'');
    await page.locator('[data-inspector-close]').click();await page.locator('.inspector').waitFor({state:'detached'});paused.release();
    const until=Date.now()+7000;while (!nativeReplies&&Date.now()<until) await new Promise(r=>setTimeout(r,35));
    assert.equal(nativeReplies,1);const sealedReads=reads;await page.waitForTimeout(3200);assert.equal(reads,sealedReads);
    assert.equal(filesOnMac.values.size,2);assert.ok(reads>0);assert.equal(direct.length,0);assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: withdraw a sealed attachment reservation once using its native revision and exact operation receipt`,{timeout:35000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);
    const pause=gate();t.after(pause.release);const store=await uploads(h,pause);
    let reservation,withdrawal,confirmed=false;
    const sends=[],withdraws=[],checks=[];
    const native=()=>reservation && reservation.attachmentUploads.every(file=>store.values.has(file.id));
    const row=()=>({requestId:reservation.requestId,text:reservation.text,status:'native_queued',
      attachmentIds:reservation.attachmentUploads.map(file=>file.id),...(withdrawal?{withdrawal}:{withdrawRevision:13})});
    await h.route('**/codex-queue**',route=>{
      const req=route.request(),path=new URL(req.url()).pathname,base=`/api/tasks/${ids.regular}/codex-queue`;
      const json=value=>route.fulfill({json:value});
      if(path===base)return json({available:true,canSendAndOpen:true,canSendAttachments:true,canReserveNativeAttachments:true,
        canWithdrawOwnQueued:true,maxNativeImageBytes:20971520,items:native()?[row()]:[]});
      const target=base+'/'+reservation.requestId;
      if(req.method()==='POST'){
        assert.equal(path,target+'/withdraw');const body=req.postDataJSON();
        assert.deepEqual(Object.keys(body).sort(),['expectedRevision','operationId']);assert.equal(body.expectedRevision,13);
        assert.match(body.operationId,/^[a-f0-9-]{36}$/i);withdraws.push(body);
        withdrawal={operationId:body.operationId,originalRequestId:reservation.requestId,status:'pending'};return json(withdrawal);
      }
      if(path===target)return json(row());
      assert.equal(path,target+'/withdrawals/'+withdrawal.operationId);checks.push(path);
      if(confirmed)withdrawal={...withdrawal,status:'withdrawn'};
      return json(withdrawal);
    });
    await h.route('**/tasks/*/messages**',route=>{
      if(route.request().method()==='POST'){reservation=route.request().postDataJSON();sends.push(reservation);}
      const files=reservation.attachmentUploads.map(file=>({...file,status:store.values.has(file.id)?'uploaded':'missing',
        ...(store.values.has(file.id)?{attachment:store.values.get(file.id).meta}:{})}));
      const done=native();
      return route.fulfill({json:{requestId:reservation.requestId,nativeDelivery:'queue-and-open',
        status:withdrawal?.status==='withdrawn'?'cancelled':'queued',...(withdrawal?.status==='withdrawn'?{withdrawal}:done?{nativeStatus:'native_queued'}:{queueRevision:0}),
        attachmentUploads:files,uploadProgress:{total:files.length,uploaded:files.filter(f=>f.status==='uploaded').length,status:done?'ready':'uploading'}}});
    });
    const page=await h.open(),caption='Withdraw this attachment and keep the next draft';
    await input(page).fill(caption);const uploadIds=await addFiles(page,[plain]);await primary(page).click();
    const card=page.locator('[data-submission-id]');await card.getByText('附件上传后发往 Codex',{exact:true}).waitFor();
    const action=page.getByRole('button',{name:'撤回',exact:true});assert.equal(await action.count(),0);
    await input(page).fill('Keep this independent draft');pause.release();
    await card.getByRole('button',{name:'撤回',exact:true}).waitFor();assert.equal(await action.count(),1);
    await action.click();await card.getByText('正在撤回…',{exact:true}).waitFor();
    assert.equal(await card.getByText('已撤回',{exact:true}).count(),0);
    assert.deepEqual(reservation.attachmentUploads.map(file=>file.id),uploadIds);
    confirmed=true;await card.getByRole('button',{name:'核对撤回',exact:true}).click();await card.getByText('已撤回',{exact:true}).waitFor();
    assert.equal(await page.getByText('已撤回',{exact:true}).count(),1);assert.equal(await action.count(),0);
    assert.equal(await input(page).inputValue(),'Keep this independent draft');assert.equal(sends.length,1);
    assert.equal(withdraws.length,1);assert.ok(checks.length);assert.equal(store.puts.length,1);assert.equal(store.removed.size,0);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: a lost upload reservation cannot become a fresh live send after reloading the same uploaded file`,{timeout:40000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);const paused=gate();t.after(paused.release);
    const store=await uploads(h,paused);const posts=[],receipts=[],official=[];
    await h.route('**/codex-queue',route=>route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,canReserveNativeAttachments:true,maxNativeImageBytes:20971520,items:[]}}));
    await h.route('**/tasks/*/messages**',route=>{
      if (route.request().method()==='POST') { posts.push(route.request().postDataJSON());return route.abort('failed'); }
      receipts.push(new URL(route.request().url()).pathname.split('/').at(-1));return route.fulfill({status:404,json:{error:'No authoritative receipt'}});
    });
    await h.route('**/tasks/*/send',route=>{official.push(1);return route.abort('failed');});
    const page=await h.open(), caption='Original request with a file'; await input(page).fill(caption);const ids0=await addFiles(page,[plain]);
    // Complete a plain draft PUT after its separate reservation lost the acknowledgement.
    while (!store.puts.length) await page.waitForTimeout(20);
    await primary(page).getByText('排队',{exact:true}).click();
    await page.waitForFunction(()=>Object.keys(sessionStorage).some(k=>k.startsWith('pocket.native-upload.pending')));
    assert.equal(posts.length,1);const original=posts[0].requestId;assert.equal(posts[0].nativeDelivery,'queue-and-open');
    paused.release();const end=Date.now()+6000;while (!store.values.size && Date.now()<end) await page.waitForTimeout(30);assert.equal(store.values.size,1);
    h.patchHistory(ids.regular,{});page.removeAllListeners('dialog');page.on('dialog',async d=>{assert.equal(d.type(),'beforeunload');await d.accept();});
    await page.reload();await ready(page,1);await input(page).fill(caption);const before=receipts.length;
    await primary(page).getByText('发送',{exact:true}).click();
    await page.getByText('暂未查到新的回执，可以稍后再核对。',{exact:true}).waitFor();
    assert.ok(receipts.length>before);assert.ok(receipts.every(id=>id===original));assert.deepEqual(posts[0].attachmentUploads.map(f=>f.id),ids0);
    assert.equal(posts.length,1);assert.equal(official.length,0);assert.equal(await input(page).inputValue(),caption);await ready(page,1);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: rejected native upload can re-edit its exact caption and ordered originals without another submission or cancellation`,{timeout:35000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);
    const paused=gate();t.after(paused.release);const store=await uploads(h,paused);let reserved,requests=0,outcome='native_queued',corrupt=false;
    const posts=[],deletes=[],listGate=gate();t.after(listGate.release);let listed=0;
    await h.route('**/codex-queue',async route=>{
      if(reserved)await listGate.wait;
      listed++;return route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,canReserveNativeAttachments:true,maxNativeImageBytes:20971520,
        items:reserved?[{requestId:reserved.requestId,text:reserved.text,attachmentIds:reserved.attachmentUploads.map(f=>f.id),status:'native_queued'}]:[]}});
    });
    await h.route('**/codex-queue/*',route=>route.fulfill({status:404,json:{error:'Unavailable'}}));
    await h.route('**/tasks/*/messages**',route=>{
      if(route.request().method()==='POST') { reserved=route.request().postDataJSON();posts.push(reserved); }
      else { assert.equal(new URL(route.request().url()).pathname.split('/').at(-1),reserved.requestId);requests++; }
      const items=reserved.attachmentUploads.map(file=>{const ref=store.values.get(file.id)?.meta;return {...file,status:ref?'uploaded':'missing',...(ref?{attachment:ref}:{})};});
      const uploaded=items.filter(f=>f.status==='uploaded').length,complete=uploaded===items.length;
      return route.fulfill({json:{requestId:reserved.requestId,nativeDelivery:'queue-and-open',status:complete&&outcome==='rejected'?'rejected':'queued',
        ...(complete?{nativeStatus:outcome}:{queueRevision:0}),attachmentUploads:corrupt?[...items].reverse():items,
        uploadProgress:{total:items.length,uploaded,status:complete?'ready':'uploading'}}});
    });
    await h.route('**/tasks/*/outbox/*',route=>{deletes.push(route.request().method());return route.abort();});
    const page=await h.open(),caption='Both originals, in selection order';await input(page).fill(caption);
    const selected=await addFiles(page,[plain,photo]);await primary(page).click();await page.getByText('附件上传后发往 Codex',{exact:true}).first().waitFor();paused.release();
    const row=page.locator('[data-submission-id]');await row.getByText('已加入 Codex 队列，等待桌面接收',{exact:true}).waitFor();
    await page.locator('[data-inspector-close]').click();await page.locator('.inspector').waitFor({state:'detached'});
    await page.locator(`[data-swipe-row-id="${ids.regular}"] .task-select`).click();await row.waitFor();
    outcome='rejected';corrupt=true;await row.getByRole('button',{name:'核对状态'}).click();
    await row.getByRole('status').filter({hasText:'回执与原消息不匹配，请稍后再核对。'}).waitFor();
    assert.equal(await row.getByRole('button',{name:'重新编辑'}).count(),0);
    corrupt=false;await row.getByRole('button',{name:'核对状态'}).click();const edit=row.getByRole('button',{name:'重新编辑'});await edit.waitFor();
    const before=requests;await edit.click();await ready(page,2);assert.ok(requests>before);assert.equal(await input(page).inputValue(),caption);
    const lateList=page.waitForResponse(resp=>new URL(resp.url()).pathname.endsWith('/codex-queue'));listGate.release();await lateList;
    await page.waitForTimeout(150);assert.ok(listed>=2);
    assert.deepEqual(await page.locator('.attachment-draft').evaluateAll(nodes=>nodes.map(n=>n.dataset.attachmentId)),selected);
    assert.equal(posts.length,1);assert.equal(store.puts.length,2);assert.deepEqual(deletes,[]);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: native image limits count images only and an existing live owner keeps its original attachment route`,{timeout:30000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);await uploads(h);
    await h.route('**/codex-queue',route=>route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,maxNativeImageBytes:8,items:[]}}));
    const posts=[];
    await h.route('**/tasks/*/messages',route=>{const b=route.request().postDataJSON();posts.push(b);return route.fulfill({json:{requestId:b.requestId,status:'accepted'}});});
    const page=await h.open();await addFiles(page,[photo]);await ready(page,1);
    await page.getByText(/图片总量超过此 Mac 的/).waitFor();assert.equal(await primary(page).isDisabled(),true);assert.equal(posts.length,0);
    const old=await h.open(ids.empty);const picked=await addFiles(old,[plain]);await ready(old,1);
    await input(old).fill('Use the current owner');await primary(old).getByText('发送',{exact:true}).click();
    await old.waitForFunction(()=>!document.querySelector('.attachment-draft'));assert.deepEqual(posts[0].attachments,picked);assert.equal(posts[0].nativeDelivery,undefined);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: a healthy desktop can send an unfinished file but removal blocks ownership transfer`,{timeout:30000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());const pause=gate();t.after(pause.release);await uploads(h,pause);
    const page=await h.open();await addFiles(page,[plain]);await primary(page).getByText('发送',{exact:true}).waitFor();
    assert.equal(await primary(page).isEnabled(),true);
    await page.getByRole('button',{name:'移除附件 '+plain.name}).click();
    await page.locator('.attachment-draft[data-upload-status="removing"]').waitFor();assert.equal(await primary(page).isDisabled(),true);
    await input(page).press('Enter');assert.equal(h.count('messages'),0);
    pause.release();await page.locator('.attachment-draft').waitFor({state:'detached'});assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: cancelling unfinished native uploads deletes their original reservation before Codex can claim it`,{timeout:30000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);
    const paused=gate();t.after(paused.release);const store=await uploads(h,paused);
    await h.route('**/codex-queue',route=>route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,canReserveNativeAttachments:true,maxNativeImageBytes:20971520,items:[]}}));
    const posts=[],deletes=[],receipts=[],direct=[];let reserved,cancelled=false;
    await h.route('**/tasks/*/messages**',route=>{
      if (route.request().method()==='POST') { reserved=route.request().postDataJSON();posts.push(reserved); }
      else receipts.push(new URL(route.request().url()).pathname.split('/').at(-1));
      return route.fulfill({json:{requestId:reserved.requestId,status:cancelled?'cancelled':'queued',nativeDelivery:reserved.nativeDelivery,queueRevision:6,
        attachmentUploads:reserved.attachmentUploads.map(file=>({...file,status:'missing'})),uploadProgress:{total:1,uploaded:0,status:cancelled?'failed':'uploading'}}});
    });
    await h.route('**/tasks/*/outbox/*',route=>{
      const req=route.request();assert.equal(req.method(),'DELETE');assert.deepEqual(req.postDataJSON(),{expectedRevision:6});
      deletes.push(new URL(req.url()).pathname.split('/').at(-1));cancelled=true;paused.release();return route.fulfill({json:{outbox:[]}});
    });
    await h.route('**/tasks/*/send',route=>{direct.push(1);return route.abort();});
    const page=await h.open();await input(page).fill('Cancel this attachment');const files=await addFiles(page,[plain]);await primary(page).click();
    const row=page.locator('[data-submission-id]');await row.getByRole('button',{name:'取消发送'}).waitFor();
    await input(page).fill('Keep the next draft');await row.getByRole('button',{name:'取消发送'}).click();
    await row.getByText('已取消发送',{exact:true}).waitFor();
    assert.equal(posts.length,1);assert.equal(posts[0].nativeDelivery,'queue-and-open');assert.deepEqual(deletes,[reserved.requestId]);
    assert.ok(receipts.includes(reserved.requestId));assert.deepEqual([...store.removed],files);assert.deepEqual(direct,[]);
    assert.equal(await input(page).inputValue(),'Keep the next draft');assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}

for (const engine of engines) {
  test(`${engine}: an authoritative native list retires an already recovered file after reload and keeps the next draft text`,{timeout:30000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);await uploads(h);
    const queueList=gate();t.after(queueList.release);let submitted;const posts=[];
    await h.route('**/codex-queue',async route=>{
      if (submitted) await queueList.wait;
      return route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,maxNativeImageBytes:20971520,
        items:submitted?[{requestId:submitted.requestId,text:submitted.text,attachmentIds:submitted.attachments,status:'native_queued'}]:[]}});
    });
    await h.route('**/codex-queue/*',route=>route.fulfill({status:404,json:{error:'No individual receipt yet'}}));
    await h.route('**/tasks/*/send',route=>{submitted=route.request().postDataJSON();posts.push(submitted);return route.abort('failed');});
    const page=await h.open();await input(page).fill('Original caption');await addFiles(page,[plain]);await ready(page,1);await primary(page).click();
    await page.getByText('Codex 队列回执待核对',{exact:true}).waitFor();assert.equal(posts.length,1);
    page.removeAllListeners('dialog');page.on('dialog',async d=>{assert.equal(d.type(),'beforeunload');await d.accept();});await page.reload();
    await ready(page,1);await input(page).fill('A new caption');queueList.release();
    await page.getByText('已加入 Codex 队列，等待桌面接收',{exact:true}).waitFor();await ready(page,0);
    assert.equal(await input(page).inputValue(),'A new caption');assert.equal(posts.length,1);assert.equal(h.count('messages'),0);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
  test(`${engine}: redacted native receipts retain ordered attachment identity after reload, including across an available legacy owner`,{timeout:35000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());h.patchHistory(ids.regular,offline);await uploads(h);
    const text='Preserve this caption';let submitted;let matched=false;const posts=[],reads=[];
    await h.route('**/codex-queue**',route=>{const id=new URL(route.request().url()).pathname.split('/').at(-1);
      if(id==='codex-queue')return route.fulfill({json:{available:true,canSendAndOpen:true,canSendAttachments:true,maxNativeImageBytes:20971520,items:[]}});
      reads.push(id);return route.fulfill({json:{requestId:id,status:'accepted',text:'',turnId:'a7100000-0000-4000-8000-000000000090',
        attachmentIds:matched?submitted.attachments:[...submitted.attachments].reverse()}});
    });
    await h.route('**/tasks/*/send',route=>{submitted=route.request().postDataJSON();posts.push(submitted);return route.abort('failed');});
    const page=await h.open();await input(page).fill(text);const selected=await addFiles(page,[plain,photo]);await ready(page,2);await primary(page).click();
    await page.getByText('Codex 队列回执待核对',{exact:true}).waitFor();assert.equal(posts.length,1);
    const saved=await page.evaluate(()=>Object.entries(sessionStorage).filter(([key])=>key.startsWith('pocket.codex-queue.pending.')));
    assert.match(JSON.parse(saved[0][1])[submitted.requestId],/^[a-f0-9]{64}\.[a-f0-9]{64}$/);assert.ok(!saved[0][1].includes(plain.name));assert.ok(!saved[0][1].includes(text));
    h.patchHistory(ids.regular,{});page.removeAllListeners('dialog');page.on('dialog',async d=>{assert.equal(d.type(),'beforeunload');await d.accept();});
    await page.reload();await ready(page,2);await input(page).fill(text);
    // Recovered unbound drafts reflect upload completion order. The original receipt still has to match the submitted order.
    assert.deepEqual(await page.locator('.attachment-draft').evaluateAll(nodes=>nodes.map(n=>n.dataset.attachmentId)),[...selected].reverse());
    await primary(page).click();await page.getByText('回执与原消息不匹配，请稍后再核对。',{exact:true}).waitFor();
    assert.equal(posts.length,1);assert.equal(h.count('messages'),0);assert.equal(await input(page).inputValue(),text);await ready(page,2);
    matched=true;await primary(page).click();await page.getByText('原会话已接收',{exact:true}).waitFor();await ready(page,0);
    assert.equal(await input(page).inputValue(),'');assert.ok(reads.every(id=>id===submitted.requestId));assert.equal(posts.length,1);assert.equal(h.count('messages'),0);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}
