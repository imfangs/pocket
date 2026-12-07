import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, engines, ids, refresh } from './fixture.mjs';

const text = 'Same original plain text can be sent intentionally again';
const turn = 'a7100000-0000-4000-8000-000000000007';
const originalDisplay = '已有的合成回复';
const rollout = { source: 'rollout', runtime: 'unavailable', canSend: false, canAttemptSend: false };
const input = page => page.getByRole('textbox', { name:'发送消息', exact:true });
const send = page => page.locator('.conversation-composer button[type="submit"]');
const card = (page,id) => page.locator(`[data-codex-request="${id}"]`);
const reply = (route,data,status=200) => route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)});

async function queue(h, { loseFirst = true, listOriginal = true } = {}) {
  const posts = [], reads = [];
  const firstPost = Promise.withResolvers();
  let accepted = false;
  const receipt = () => ({requestId:posts[0].requestId,text:accepted?'':text,status:accepted?'accepted':'native_queued',...(accepted?{turnId:turn}:{})});
  h.patchHistory(ids.regular,rollout);
  await h.route('**/codex-queue**',route=>{
    assert.equal(route.request().method(),'GET');
    const path = new URL(route.request().url()).pathname;
    if(path.endsWith('/codex-queue'))return reply(route,{available:true,canSendAndOpen:true,items:listOriginal && posts.length?[receipt()]:[]});
    const id=path.split('/').at(-1);reads.push(id);
    return posts[0]?.requestId===id ? reply(route,receipt()) : reply(route,{error:'missing'},404);
  });
  await h.route('**/tasks/*/send',route=>{
    const body=route.request().postDataJSON();posts.push(body);
    assert.deepEqual([body.intent,body.text],['queue-and-open',text]);
    firstPost.resolve(body.requestId);
    if(loseFirst && posts.length===1)return route.abort('failed');
    return reply(route,{requestId:body.requestId,status:'native_queued',text:body.text});
  });
  return {posts,reads,firstId:firstPost.promise,complete(){accepted=true;}};
}

async function sendOnce(h) {
  const page=await h.open();await page.getByText(originalDisplay,{exact:true}).waitFor();
  await input(page).fill(text);await send(page).click();return page;
}

for (const engine of engines) {
  test(`${engine}: a lost plain-send acknowledgement survives offline tab closure and permits an explicit new send`, {timeout:35000}, async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());
    // The original UUID may also have fallen outside the server's recent list.
    const ledger=await queue(h,{listOriginal:false});let page=await sendOnce(h);
    const original=await ledger.firstId;
    await card(page,original).getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    const context=page.context();await context.setOffline(true);await page.close();ledger.complete();
    await context.setOffline(false);
    page=await h.open();await page.getByText(originalDisplay,{exact:true}).waitFor();
    const recovered=card(page,original);
    await recovered.getByText('原会话已接收',{exact:true}).waitFor({timeout:10000});
    assert.ok(ledger.reads.length>0 && ledger.reads.every(id=>id===original));
    await input(page).fill(text);await send(page).click();
    await page.getByText('要再次发送相同内容，请先完成原消息的核对。',{exact:true}).waitFor();
    assert.equal(ledger.posts.length,1);
    await recovered.getByRole('button',{name:'完成核对'}).click();
    await input(page).click(); assert.equal(await input(page).inputValue(),text);
    await send(page).click();
    await page.getByText('已加入 Codex 队列，等待桌面接收',{exact:true}).waitFor();
    assert.equal(ledger.posts.length,2);assert.notEqual(ledger.posts[1].requestId,original);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });

  test(`${engine}: complete saved history releases the original and unblocks a deliberate same-text follow-up`, {timeout:25000}, async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());
    const ledger=await queue(h);let page=await sendOnce(h);
    const original=await ledger.firstId;
    await card(page,original).getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    await page.close();ledger.complete();
    page=await h.open();
    const recovered=card(page,original);await recovered.getByRole('button',{name:'完成核对'}).waitFor();
    const history=[
      {id:'previous',role:'assistant',text:originalDisplay,phase:'final',turnId:'previous-turn'},
      {id:'rollout:1024',role:'user',text,turnId:turn},
      {id:'msg_saved_final',role:'assistant',text:'Synthetic original final',phase:'final_answer',turnId:turn}
    ];
    h.seedThread(ids.regular,{messages:history});
    const timing={turnId:turn,status:'completed',startedAt:Date.now()-5000,durationMs:3000,observedAt:Date.now()};
    h.patchHistory(ids.regular,{...rollout,turnTiming:timing});
    h.patchTranscript(ids.regular,{turnTiming:timing});

    await refresh(page);
    await page.getByText('Synthetic original final',{exact:true}).waitFor();
    await recovered.waitFor({state:'detached'});
    assert.equal(ledger.posts.length,1);
    await input(page).fill(text);await send(page).click();
    await page.getByText('已加入 Codex 队列，等待桌面接收',{exact:true}).waitFor();
    assert.equal(ledger.posts.length,2);assert.notEqual(ledger.posts[1].requestId,original);
  });

  test(`${engine}: a normal foreground send receipt allows intentionally sending the same text again`, {timeout:18000}, async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());
    const ledger=await queue(h,{loseFirst:false});const page=await sendOnce(h);
    await card(page,await ledger.firstId).getByText('已加入 Codex 队列，等待桌面接收',{exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'完成核对'}).count(),0);
    await input(page).fill(text);await send(page).click();
    await page.locator('[data-codex-request]').nth(1).waitFor();
    assert.equal(ledger.posts.length,2);assert.notEqual(ledger.posts[0].requestId,ledger.posts[1].requestId);
  });
}

for (const engine of engines) {
  test(`${engine}: confirming one recovered text across tabs leaves the other original checkable`,{timeout:25000},async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());h.patchHistory(ids.regular,rollout);
    const stored=new Map(),bothSubmitted=Promise.withResolvers();let terminal=false;
    await h.route('**/tasks/*/send',route=>{
      const m=route.request().postDataJSON();stored.set(m.requestId,m);if(stored.size===2)bothSubmitted.resolve();return route.abort('failed');
    });
    await h.route('**/codex-queue**',route=>{
      const path=new URL(route.request().url()).pathname;
      const items=[...stored.values()].map(m=>({requestId:m.requestId,status:terminal?'accepted':'pending',text:terminal?'':m.text,...(terminal?{turnId:turn}:{})}));
      if(path.endsWith('/codex-queue'))return reply(route,{available:true,canSendAndOpen:true,items});
      const r=items.find(i=>path.endsWith('/'+i.requestId));return reply(route,r??{error:'missing'},r?200:404);
    });
    const first=await h.open(), second=await h.open();
    await input(first).fill('Distinct original in tab one');await send(first).click();
    await first.getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    await input(second).fill('Independent original in tab two');await send(second).click();
    await bothSubmitted.promise;const [a,b]=[...stored.keys()];
    await card(second,b).getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    await first.close();await second.close();terminal=true;
    const one=await h.open(),two=await h.open();
    await card(one,a).getByRole('button',{name:'完成核对'}).click();
    await card(two,a).waitFor({state:'detached'});
    await card(two,b).getByRole('button',{name:'完成核对'}).waitFor();
    assert.equal(stored.size,2);
    await card(two,b).getByRole('button',{name:'完成核对'}).click();
    await card(one,b).waitFor({state:'detached'});
  });
}

for (const engine of engines) {
  test(`${engine}: a list response arriving before a sibling tab's storage event cannot erase its lost receipt`, {timeout:24000}, async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());h.patchHistory(ids.regular,rollout);
    await h.addInitScript(()=>window.addEventListener('storage',event=>event.stopImmediatePropagation(),true));
    const readerWaiting=Promise.withResolvers(),allowList=Promise.withResolvers();
    let original,gateSecond=false,accepted=false,posts=0;
    await h.route('**/tasks/*/send',route=>{posts++;original=route.request().postDataJSON().requestId;return route.abort('failed');});
    await h.route('**/codex-queue**',async route=>{
      const path=new URL(route.request().url()).pathname;
      if(gateSecond && path.endsWith('/codex-queue')){gateSecond=false;readerWaiting.resolve();await allowList.promise;}
      const row=original&&{requestId:original,text:accepted?'':text,status:accepted?'accepted':'native_queued',...(accepted?{turnId:turn}:{})};
      return path.endsWith('/codex-queue') ? reply(route,{available:true,canSendAndOpen:true,items:row?[row]:[]}) :
        reply(route,row??{error:'missing'},row?200:404);
    });
    const owner=await h.open();await input(owner).fill(text);
    await owner.locator('.conversation-composer').getByRole('button',{name:'排队',exact:true}).waitFor();
    gateSecond=true;const spectator=await h.open();await readerWaiting.promise;
    await send(owner).click();await owner.getByText('Codex 队列回执待核对',{exact:true}).waitFor();
    await owner.close();allowList.resolve();
    await card(spectator,original).getByText('已加入 Codex 队列，等待桌面接收',{exact:true}).waitFor();
    await spectator.close();accepted=true;
    const reopened=await h.open();
    await card(reopened,original).getByRole('button',{name:'完成核对'}).waitFor();
    assert.equal(posts,1);
  });
}

for (const engine of engines) {
  test(`${engine}: a verified queue receipt wakes the original message and status reads before their next poll`, async t => {
    const h = await createHarness(engine); t.after(() => h.close());
    const bubbleId = 'saved-user-sync', message = 'Show this once in the original chat';
    let claim, acceptedAt = 0, sends = 0;
    const oldPolls = [2000, 4000, 8000, 10000, 20000];
    // Make normal background polling late. Only a read woken by the receipt can publish the bubble in time.
    await h.addInitScript(delays => {
      const timeout = window.setTimeout.bind(window);
      window.setTimeout = (action, ms, ...args) => timeout(action, delays.includes(ms) ? 60000 : ms, ...args);
    }, oldPolls);
    h.patchHistory(ids.regular, rollout);
    await h.route('**/tasks/*/send', route => {
      sends++; claim = route.request().postDataJSON();
      return reply(route, { requestId:claim.requestId, text:message, status:'native_queued' });
    });
    await h.route('**/codex-queue**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/codex-queue')) return reply(route, { available:true, canSendAndOpen:true, items:[] });
      assert.ok(claim && path.endsWith('/' + claim.requestId));
      const bubble = { id:bubbleId, role:'user', text:message, turnId:turn, receiptEchoId:claim.requestId, timestamp:Date.now() };
      h.patchTranscript(ids.regular, { messages:[bubble] });
      h.patchHistory(ids.regular, { ...rollout, messages:[bubble] });
      acceptedAt = Date.now();
      return reply(route, { requestId:claim.requestId, text:'', status:'accepted', turnId:turn });
    });
    const page = await h.open();
    await input(page).fill(message); await send(page).click();
    await page.getByText('已加入 Codex 队列，等待桌面接收').waitFor();
    const receiptCard = card(page, claim.requestId);
    await receiptCard.getByRole('button', {name:'核对状态'}).click();
    const bubble = page.locator('article[data-message-id="' + bubbleId + '"]');
    await bubble.waitFor({timeout:4000});
    await receiptCard.waitFor({state:'detached',timeout:3000});
    assert.equal(await bubble.count(), 1); assert.equal(await input(page).inputValue(), '');
    assert.ok(acceptedAt > 0 && h.calls.some(call => call.action === 'transcript' && call.startedAt >= acceptedAt));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(h.calls.some(call => call.action === 'task-statuses' && call.startedAt >= acceptedAt));
    assert.equal(sends, 1); assert.deepEqual(h.errors, []);
  });

  test(`${engine}: returning to an accepted native send clears only the original draft, including a same-text edit`, {timeout:30000}, async t => {
    for (const edited of [false,true]) {
      const h = await createHarness(engine); t.after(() => h.close());
      const gotPost = Promise.withResolvers(), releasePost = Promise.withResolvers();
      t.after(releasePost.resolve);
      const message = 'Same words after returning', bubbleId = 'saved-receipt-user';
      let id, accepted = false, sends = 0;
      h.patchHistory(ids.regular, rollout);
      const receipt = () => ({ requestId:id, text:accepted ? '' : message, status:accepted ? 'accepted' : 'native_queued',
        ...(accepted ? {turnId:turn} : {}) });
      await h.route('**/codex-queue**', route => {
        if (new URL(route.request().url()).pathname.endsWith('/codex-queue'))
          return reply(route, {available:true, canSendAndOpen:true, items:accepted ? [receipt()] : []});
        return reply(route, receipt());
      });
      await h.route('**/tasks/*/send', async route => {
        sends++; id = route.request().postDataJSON().requestId; gotPost.resolve();
        await releasePost.promise;
        return reply(route, {requestId:id, text:message, status:'native_queued'}).catch(() => {});
      });
      const page = await h.open(); await input(page).fill(message); await send(page).click(); await gotPost.promise;
      if (edited) { await input(page).fill(message + ' changed'); await input(page).fill(message); }
      await page.locator('[data-inspector-close]').click(); await input(page).waitFor({state:'detached'});
      accepted = true;
      const echo = {id:bubbleId, role:'user', text:message, turnId:turn, receiptEchoId:id, timestamp:Date.now()};
      h.patchHistory(ids.regular, {...rollout, messages:[echo]}); h.patchTranscript(ids.regular, {messages:[echo]});
      const listAccepted = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/codex-queue') && r.request().method()==='GET');
      await page.locator(`.task-select[data-thread-id="${ids.regular}"]`).click(); await listAccepted;
      await page.locator(`article[data-message-id="${bubbleId}"]`).waitFor();
      await page.waitForFunction(expected => document.querySelector('.conversation-composer textarea')?.value === expected, edited ? message : '');
      releasePost.resolve(); await page.waitForTimeout(80);
      assert.equal(await input(page).inputValue(), edited ? message : '');
      assert.equal(sends, 1); assert.deepEqual(h.errors, []);
      await page.close();
    }
  });
}
