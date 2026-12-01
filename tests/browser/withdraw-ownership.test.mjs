import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, engines } from './fixture.mjs';

const original='a7100000-0000-4000-8000-000000000031';
const other='a7100000-0000-4000-8000-000000000032';
const oldOp='b9000000-0000-4000-8000-000000000001';
const newerOp='b9000000-0000-4000-8000-000000000002';
const card=p=>p.locator('[data-codex-request="'+original+'"]');
const withdraw=p=>card(p).getByRole('button',{name:'撤回',exact:true});
const message=(info={})=>({requestId:original,text:'Ownership check',status:'native_queued',...info});
for(const engine of engines){
  test(`${engine}: two tabs competing for the same revision show the authoritative winner without settling the losing operation as successful`,{timeout:35000},async t=>{
    const h=await createHarness(engine,{width:390});t.after(()=>h.close());
    let tabA,tabB,winner,loser,release;const gate=new Promise(done=>release=done);t.after(release);
    const writes=[],reads=[],winnerReads=[];let publicProof=false;
    await h.route('**/codex-queue**',async route=>{
      const req=route.request(),u=new URL(req.url()),fromA=req.frame().page()===tabA;
      const respond=(json,status=200)=>route.fulfill({json,status});
      if(req.method()==='POST'){
        const input=req.postDataJSON();assert.equal(input.expectedRevision,0);
        writes.push(input.operationId);
        if(fromA)winner={originalRequestId:original,operationId:input.operationId,status:'withdrawn',expectedRevision:0};
        else loser=input.operationId;
        if(writes.length===2)release();await gate;
        return fromA?respond(winner):respond({error:'Revision already claimed'},409);
      }
      if(u.pathname.includes('/withdrawals/')){
        reads.push(u.pathname.split('/').at(-1));return respond({error:'Missing operation'},404);
      }
      const row=publicProof?message({withdrawal:winner}):message({withdrawRevision:0});
      if(publicProof&&!fromA)winnerReads.push(winner.operationId);
      return respond(u.pathname.endsWith('/codex-queue')?{available:true,canWithdrawOwnQueued:true,items:[row]}:row);
    });
    tabA=await h.open();tabB=await h.open();await Promise.all([withdraw(tabA).waitFor(),withdraw(tabB).waitFor()]);
    await Promise.all([withdraw(tabA).click(),withdraw(tabB).click()]);
    await card(tabA).getByText('已撤回',{exact:true}).waitFor();
    await card(tabB).getByText('撤回结果待核对',{exact:true}).waitFor();
    publicProof=true;await card(tabB).getByRole('button',{name:'核对撤回',exact:true}).click();
    await card(tabB).getByText('原消息已撤回',{exact:true}).waitFor();
    assert.ok(reads.includes(loser));assert.ok(winnerReads.length);assert.notEqual(loser,winner.operationId);
    assert.equal(writes.length,2);assert.equal(await card(tabB).getByRole('button',{name:'撤回',exact:true}).count(),0);
    await tabB.reload();await card(tabB).getByText('原消息已撤回',{exact:true}).waitFor();
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });

  test(`${engine}: 404 and missing or older revision cannot settle a new operation; late lower revisions do not replace a newer winner`,{timeout:35000},async t=>{
    const h=await createHarness(engine);t.after(()=>h.close());
    const prior={originalRequestId:original,operationId:oldOp,expectedRevision:0,status:'not_dispatched'};
    let mode='prior',op;const writes=[],reads=[];
    await h.route('**/codex-queue**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      const reply=(json,status=200)=>route.fulfill({json,status});
      if(req.method()==='POST'){const body=req.postDataJSON();writes.push(body);op=body.operationId;assert.equal(body.expectedRevision,1);return route.abort('failed')}
      if(path.includes('/withdrawals/')){reads.push(path.split('/').at(-1));return reply({error:'not found'},404)}
      let row=message({withdrawal:prior,withdrawRevision:1});
      if(mode==='missing')row=message({withdrawal:{originalRequestId:original,operationId:newerOp,status:'withdrawn'}});
      if(mode==='lower')row=message({withdrawal:{...prior,status:'withdrawn'}});
      if(mode==='other')row=message({withdrawal:{originalRequestId:other,operationId:newerOp,expectedRevision:2,status:'withdrawn'}});
      if(mode==='higher')row=message({withdrawal:{originalRequestId:original,operationId:newerOp,expectedRevision:2,status:'withdrawn'}});
      return reply(path.endsWith('/codex-queue')?{available:true,canWithdrawOwnQueued:true,items:[row]}:row);
    });
    const page=await h.open();await withdraw(page).click();
    await card(page).getByText('撤回结果待核对',{exact:true}).waitFor();
    for(mode of ['lower','missing','other']){
      const originalRead=page.waitForResponse(resp=>new URL(resp.url()).pathname.endsWith('/codex-queue/'+original));
      await card(page).getByRole('button',{name:'核对撤回',exact:true}).click();await originalRead;
      assert.ok(await card(page).getByText('撤回结果待核对',{exact:true}).isVisible());assert.equal(writes.length,1);
    }
    mode='higher';await card(page).getByRole('button',{name:'核对撤回',exact:true}).click();
    await card(page).getByText('原消息已撤回',{exact:true}).waitFor();
    assert.ok(reads.length>=3 && reads.every(read=>read===op));
    mode='lower';await page.reload();await card(page).getByText('原消息已撤回',{exact:true}).waitFor();
    assert.equal(writes.length,1);assert.equal(await withdraw(page).count(),0);
    assert.deepEqual(h.errors,[]);assert.deepEqual(h.unexpected,[]);
  });
}
