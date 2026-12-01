import test from 'node:test';
import assert from 'node:assert/strict';
import { HistoryRecordBuffer } from '../server/history-inline-media.mjs';

const url='data:image/png;base64,'+Buffer.alloc(4000,17).toString('base64');
const record=content=>({type:'response_item',payload:{type:'message',role:'user',content}});
function compact(value){
  const bytes=Buffer.from(JSON.stringify(value)+'\n'), line=new HistoryRecordBuffer(160);
  // Exercise splits inside field names, UTF-8, padding, and the closing quote.
  for(let p=0;p<bytes.length;p+=11)line.push(bytes.subarray(p,p+11));
  return line.finish()?.media;
}
test('only native image bodies may be removed from oversized records',()=>{
  const real={type:'input_image',image_url:url},text={type:'input_text',text:'字🔎'.repeat(30)};
  const result=compact(record([text,real,real]));assert.ok(result?.response);
  assert.equal(JSON.parse(result.json).payload.content[0].text,text.text);assert.ok(!result.json.includes(url.slice(0,80)));
  for(const v of [record([{...real,type:'input_text'}]),record([text,{...real,image_url:url+'!'}]),
      {...record([real]),type:'unknown'}, { ...record([real]),extra:{image_url:url} },record([{...text,text:JSON.stringify(real)}])])assert.ok(!compact(v));
});
test('ordered content and image bytes participate in the clipped event pairing',()=>{
  const text={type:'input_text',text:'same'},img={type:'input_image',image_url:url};
  const original=compact(record([text,img]));
  const event=(content)=>compact({type:'event_msg',payload:{type:'item_completed',turn_id:'turn',item:{type:'UserMessage',content}}});
  const img2={type:'image',image_url:url},text2={type:'text',text:'same'};
  assert.equal(original.identity,event([text2,img2]).identity);
  assert.notEqual(original.identity,event([img2,text2]).identity);
  assert.notEqual(original.identity,event([text2,{...img2,image_url:url.replace('ERER','AAAA')}]).identity);
});
