import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { parseHistory, readPersistedHistory, HistoryPageReader } from '../server/history.mjs';
import { POCKET_CONTENT } from '../server/pocket-content.mjs';
import { readMessageActivity } from '../server/message-time.mjs';

const thread = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const first = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb', second = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const originalText = 'Native wording exactly.\n- One\n- Two';
const row = (type,payload) => JSON.stringify({timestamp:'2025-11-01T12:00:00Z',type,payload})+'\n';
const question = (id, turn = first, item = {}, event = {}) => row('event_msg',{
  type:'item_completed',thread_id:thread,turn_id:turn,item:{
    id,type:'AgentMessage',delivery:'async',phase:'final_answer',content:[{type:'Text',text:originalText}],
    questions:[{title:'Native wording exactly.',options:['One','Two']}],...item},...event});
const message = (id,text,turn=first,role='assistant') => row('response_item',{
  type:'message',id,role,phase:'final_answer',content:[{type:role==='assistant'?'output_text':'input_text',text}],
  internal_chat_message_metadata_passthrough:{turn_id:turn}});
const timing = (type,turn) => row('event_msg',{type,turn_id:turn,...(type==='task_complete'?{duration_ms:1500}:{})});
const reply = '<send_user_message_question_reply>[{"questionItemId":"a","question":"Choose one","answer":"Two"}]</send_user_message_question_reply>';

function fixture(t, body, zipped = false) {
  const home = mkdtempSync(join(tmpdir(),'pocket-question-display-')), file = join(home,'sessions','fixture.jsonl');
  mkdirSync(join(home,'sessions'));
  const db = new DatabaseSync(join(home,'state_5.sqlite'));db.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT)');
  db.prepare('INSERT INTO threads VALUES(?,?)').run(thread,file);db.close();
  const data=row('session_meta',{id:thread})+body;
  writeFileSync(zipped?file+'.zst':file,zipped?zstdCompressSync(data):data);
  const reader = new HistoryPageReader();
  t.after(()=>{reader.close();rmSync(home,{recursive:true,force:true});});
  return {home,file,reader};
}

const mixed = [
  timing('task_started',first),message('genuine','Separate final answer.'),message('q','Ordinary serialization.'),
  message('middle','Neighbor.'),question('q'),question('q'),
  message('other','Native wording exactly.'),message('reply',reply,first,'user'),timing('task_complete',first),
  timing('task_started',second),question('q',second,{content:[],questions:[{title:'Select',options:['Two','Three']},{title:'Free response'}]}),
  timing('task_complete',second),
].join('');

test('scoped native asynchronous questions preserve original text, IDs and turn, without turning replies or tool arguments into questions',()=>{
  const marks = [
    question('wrong',first,{}, {thread_id:second}),question('no-turn','',{}),question('sync',first,{delivery:'sync'}),
    question('analysis',first,{phase:'analysis'}),question('bad-options',first,{questions:[{title:'bad',options:[{}]}]}),
    row('response_item',{type:'function_call',name:'request_user_input_async',arguments:'secret question'}),
    row('event_msg',{type:'item_completed',thread_id:thread,turn_id:first,item:{type:'Reasoning',delivery:'async',questions:[{title:'secret'}]}}),
    message('u',reply,first,'user'),question('visible',first,{content:[{type:'Reasoning',text:'secret'},{type:'Text',channel:'analysis',text:'secret'},{type:'Text',text:'  Native  '}]}),
    question('trailing').trimEnd(),
  ].join('');
  const data=parseHistory(marks,0,null,thread);
  assert.deepEqual(data.messages.map(x=>[x.id,!!x.isQuestion,x.text]),[['u',false,reply],['visible',true,originalText]]);
  assert.ok(!data.asyncQuestions && !data.canSend && !data.pendingRequests);
  assert.equal(data.turnTiming,null);
  assert.equal(parseHistory(question('unbound')).messages.length,0);
});

for (const zipped of [false,true]) test(`${zipped?'compressed':'ordinary'} recent and cursor pages expose each exact turn/item question once, preserving unrelated rows and chronology`,async t=>{
  const f=fixture(t,mixed,zipped), recent=zipped?await f.reader.recent(f.home,thread):readPersistedHistory(f.home,thread);
  let before;const history=[];do{
    const page=await f.reader.read(f.home,thread,{before,limit:2});history.unshift(...page.messages);before=page.nextCursor;
  }while(before);
  for (const result of [recent.messages,history]) {
    assert.deepEqual(result.map(x=>x.id),['genuine','q','middle','other','reply','q']);
    assert.deepEqual(result.filter(x=>x.isQuestion).map(x=>[x.turnId,x.text,x.turnDurationMs]),
      [[first,originalText,undefined],[second,'Select\n- Two\n- Three\n\nFree response',undefined]]);
    assert.equal(result.find(x=>x.id==='other').turnDurationMs,1500);
    assert.equal(result.find(x=>x.id==='reply').role,'user');
    assert.ok(!result.some(x=>Object.hasOwn(x,'contentOffset')));
  }
  assert.equal(recent[POCKET_CONTENT].messageId,'q');
  if(!zipped)assert.equal(readMessageActivity(f.home,thread,f.file)[POCKET_CONTENT].version,recent[POCKET_CONTENT].version);
});

test('append of a typed copy keeps the existing older-page anchor and reads native question bytes',async t=>{
  const f=fixture(t,message('one','One')+message('q','Ordinary serialization.')+message('last','Last'));
  const baseline=await f.reader.read(f.home,thread,{limit:1});
  appendFileSync(f.file,question('q')+message('new','New'));
  const older=await f.reader.read(f.home,thread,{limit:2,before:baseline.nextCursor});
  assert.deepEqual(older.messages.map(x=>[x.id,x.text,!!x.isQuestion]),[
    ['one','One',false],['q',originalText,true]]);
});

test('a question preceding a duplicate response also stays at its native position',()=>{
  const result=parseHistory(question('q')+message('independent','Other')+message('q',originalText),0,null,thread);
  assert.deepEqual(result.messages.map(x=>[x.id,!!x.isQuestion]),[['q',true],['independent',false]]);
});

test('partial display text restores the original option order; complete native wording is retained verbatim',()=>{
  const shown = text => parseHistory(question('q',first,{content:[{type:'Text',text}],
    questions:[{title:'Pick',options:['Go back','Go']}]}),0,null,thread).messages[0].text;
  assert.equal(shown('Intro.\nPick\n- Go back'), 'Intro.\n\nPick\n- Go back\n- Go');
  assert.equal(shown('Intro.\nPick\n- Go'), 'Intro.\n\nPick\n- Go back\n- Go');
  const whole='  Intro.\nPick\n1. Go back\n2. Go\n';
  assert.equal(shown(whole),whole);
  const multi=question('qs',first,{content:[{type:'Text',text:'First\n- Yes\nSecond\n- No'}],
    questions:[{title:'First',options:['Yes','No']},{title:'Second',options:['Yes','No']}]});
  assert.equal(parseHistory(multi,0,null,thread).messages[0].text,'First\n- Yes\n- No\n\nSecond\n- Yes\n- No');
  const repeated=question('qs',first,{content:[{type:'Text',text:'Pick\n- B\nPick\n- B'}],
    questions:[{title:'Pick',options:['A','B']},{title:'Pick',options:['B','C']}]});
  assert.equal(parseHistory(repeated,0,null,thread).messages[0].text,'Pick\n- A\n- B\n\nPick\n- B\n- C');
});

for (const zipped of [false,true]) test(`a ${zipped?'compressed':'plain'} question between a summary and its usage event cannot expose the summary`,async t=>{
  const input=message('summary','HIDDEN COMPACTION SUMMARY')+question('q')+
    row('token_usage_record',{response_id:'summary-response'})+
    row('compacted',{compaction_response_id:'summary-response',message:'Other wrapper'});
  const f=fixture(t,input,zipped);
  const recent=zipped?await f.reader.recent(f.home,thread):readPersistedHistory(f.home,thread);
  const older=await f.reader.read(f.home,thread,{limit:10});
  for(const data of [recent,older])assert.deepEqual(data.messages.map(m=>[m.id,!!m.isQuestion]),[['q',true]]);
});
