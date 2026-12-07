import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveredQueueEcho, visibleQueueEcho } from '../src/queueReceiptEcho.ts';
import { queueFingerprint } from '../src/queueRequestIdentity.ts';

const scope='ged:sample:thread', id='request', turn='turn', text='hello';
const message={role:'user',id:'rollout:42',text,turnId:turn};
const finish={role:'assistant',id:'msg_final',turnId:turn,text:'answer',phase:'final_answer'};
const hash=await queueFingerprint(scope,text,[]);
const check=(messages,source='rollout',hasMore=false,timing={})=>recoveredQueueEcho(scope,id,turn,hash,{messages,source,hasMore,...timing});
const completed={turnTiming:{turnId:turn,status:'completed'}};

test('a displayed native user input represents only its own complete, unambiguous queue receipt', () => {
  const row = { requestId: id, turnId: turn, text, status: 'accepted' };
  const saved = { ...message, receiptEchoId: id };
  assert.equal(visibleQueueEcho(row, [saved]), saved);
  const desktop = { ...message, clientMessageId: id };
  assert.equal(visibleQueueEcho(row, [desktop]), desktop);
  assert.equal(visibleQueueEcho({ ...row, status: 'pending', turnId: undefined }, [saved]), saved);
  for (const candidate of [message, { ...saved, role: 'assistant' }, { ...saved, origin: 'codex_delegation' },
    { ...saved, turnId: 'other' }, { ...saved, text: ' hello ' }, { ...saved, truncated: true },
    { ...saved, isQuestion: true }, { ...saved, attachments: [{ id: 'file' }] },
    { ...saved, images: { source: '/other-image' } }, { ...saved, files: { source: { url: '/other', name: 'other' } } },
    { ...saved, unavailableAttachmentPlaceholder: true }, { ...saved, clientMessageId: 'another request' }]) {
    assert.equal(visibleQueueEcho(row, [candidate]), undefined);
  }
  assert.equal(visibleQueueEcho(row, [saved, desktop]), undefined);
  assert.equal(visibleQueueEcho(row, [saved, { ...message, text: 'different content for same message id' }]), undefined);
  const withFiles = { ...desktop, attachments: [{ id: 'file-a' }, { id: 'file-b' }] };
  assert.equal(visibleQueueEcho({ ...row, attachmentIds: ['file-a', 'file-b'] }, [withFiles]), withFiles);
  assert.equal(visibleQueueEcho({ ...row, attachmentIds: ['file-b', 'file-a'] }, [withFiles]), undefined);
});

test('a saved bubble linked for presentation does not release a recovered in-flight submission', async () => {
  assert.equal(await check([{ ...message, receiptEchoId: id }], 'rollout', false,
    { turnTiming: { turnId: turn, status: 'inProgress' } }), false);
});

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
