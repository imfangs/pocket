import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveredQueueEcho } from '../src/queueReceiptEcho.ts';
import { queueFingerprint } from '../src/queueRequestIdentity.ts';

const scope='ged:sample:thread', id='request', turn='turn', text='hello';
const message={role:'user',id:'rollout:42',text,turnId:turn};
const finish={role:'assistant',id:'msg_final',turnId:turn,text:'answer',phase:'final_answer'};
const hash=await queueFingerprint(scope,text,[]);
const check=(messages,source='rollout',hasMore=false,timing={})=>recoveredQueueEcho(scope,id,turn,hash,{messages,source,hasMore,...timing});
const completed={turnTiming:{turnId:turn,status:'completed'}};

test('matches an exact native user UUID and turn or an unambiguous complete saved turn', async()=>{
  assert.equal(await check([{...message,clientMessageId:id}],'desktop',true),true);
  assert.equal(await check([message,finish],'rollout',false,completed),true);
  assert.equal(await check([{...finish,turnId:'earlier'},message,finish,{...message,turnId:'next'}],'rollout',true),true);
  assert.equal(await check([message], 'desktop'),false);
  assert.equal(await check([{...message,clientMessageId:id}], 'unknown'),false);
  assert.equal(await check([{...message,clientMessageId:id},{...message,turnId:'changed',clientMessageId:id}],'desktop'),false);
  assert.equal(await check([message,finish]),false);
  assert.equal(await check([message,{...finish,isQuestion:true}]),false);
  assert.equal(await check([message,finish],'rollout',false,{turnTiming:{turnId:turn,status:'inProgress'}}),false);
});

test('leaves the receipt open when role, identity, full body or turn boundaries differ', async()=>{
  for(const sample of [{...message, clientMessageId:'someone-else'}, {...message,origin:'codex_delegation'},
      {...message,turnId:'other-turn'}, {...message,text:'other'}, {...message,text:' hello '}, {...message,truncated:true},
      {...message,unavailableAttachmentPlaceholder:true}, {...message,attachments:[{id:'file'}]}]) {
    assert.equal(await check([sample,finish],'rollout',false,completed),false);
  }
  assert.equal(await check([message,finish],'rollout',true,completed),false);
  assert.equal(await check([message]),false);
  assert.equal(await check([message,{...message,id:'other'},finish],'rollout',false,completed),false);
  assert.equal(await check([{...message,clientMessageId:id},{...message,id:'dup',clientMessageId:id},finish]),false);
});
