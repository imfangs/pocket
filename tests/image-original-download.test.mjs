import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { originalImageSource, originalImageFilename, fetchOriginalAttachment, maxOriginalImageDownloadBytes } from '../src/imageOriginalDownload.ts';
import { createImageReadCache } from '../src/imageReadCache.ts';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '../src/clientVersion.ts';
const thread='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const src=`/api/tasks/${thread}/attachments/${id}`;
const sha=b=>createHash('sha256').update(b).digest('hex');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/b9sAAAAASUVORK5CYII=','base64');
const originalResponse=(bytes=png,extra={})=>new Response(bytes,{headers:{'Content-Type':'image/png','Content-Length':String(bytes.length),'X-Pocket-Machine':'ged','X-Pocket-Original-Available':'1','X-Pocket-File-Sha256':sha(bytes),...extra}});
test('only registered image capabilities select an original download; previews, paths, external URLs and diagrams do not',()=>{
 for(const value of [src,`/api/tasks/${thread}/images/${'a'.repeat(64)}`,`/api/tasks/${thread}/files/${'b'.repeat(64)}/image`])assert.ok(originalImageSource(value));
 for(const value of [src+'?preview=1',src+'?original=1',src+'/../file',src+'#x','https://example.com/a.png','blob:any','data:image/svg+xml,a','/Users/example/photo.png',`/api/tasks/${thread}/files/${'b'.repeat(64)}`])assert.equal(originalImageSource(value),null);
});
test('download names preserve format and cannot become a path or mislabeled HEIC, HTML or device file',()=>{
 assert.equal(originalImageFilename('Photo.heic','image/jpeg'),'Photo.jpg');assert.equal(originalImageFilename('Photo.jpeg','image/jpeg'),'Photo.jpeg');
 assert.equal(originalImageFilename('../secret/旅行.heic','image/heic'),'旅行.heic');assert.equal(originalImageFilename('C:\\files\\CON.png','image/png'),'image-CON.png');
 assert.equal(originalImageFilename('picture.html','image/png'),'picture.png');assert.equal(originalImageFilename('a\r\nb.jpg','image/jpeg'),'a__b.jpg');
 for(const mime of ['image/svg+xml','constructor','__proto__'])assert.throws(()=>originalImageFilename('p.svg',mime));
 assert.equal(originalImageFilename('p\u202e.exe','image/png'),'p_.png');assert.ok(originalImageFilename('x'.repeat(1000),'image/png').length<130);
});
test('original attachment GET preserves source bytes and UTF-8 filename, captured machine, diagnostic headers and no redirect policy',async()=>{
 const bytes=Buffer.from('synthetic original HEIC bytes');let count=0;
 const result=await fetchOriginalAttachment(src,'preview.jpg',{machine:'wandou',request:async(url,options)=>{
  count++;assert.equal(url,`/api/machines/wandou${src.slice(4)}?original=1`);assert.equal(options.method,'GET');assert.equal(options.credentials,'same-origin');assert.equal(options.redirect,'error');assert.equal(options.cache,'no-store');assert.equal(options.headers[CLIENT_VERSION_HEADER],CLIENT_VERSION);
  return originalResponse(bytes,{'X-Pocket-Machine':'wandou','Content-Type':'image/heic','Content-Disposition':"attachment; filename*=UTF-8''%E7%85%A7%E7%89%87.heic"});
 }});
 assert.equal(count,1);assert.equal(result.name,'照片.heic');assert.equal(result.blob.type,'image/heic');assert.equal(result.original,true);assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()),bytes);
});
test('old attachment servers save canonical JPEG with truthful filename and original=false',async()=>{
 const result=await fetchOriginalAttachment(src,'Photo.heic',{machine:'ged',request:async()=>new Response(png,{headers:{'Content-Type':'image/jpeg','X-Pocket-Machine':'ged'}})});
 assert.equal(result.name,'Photo.jpg');assert.equal(result.original,false);
});
test('source checksum and explicit original proof must match bytes; a success status cannot bypass verification',async()=>{
 await assert.rejects(fetchOriginalAttachment(src,'p.png',{machine:'ged',request:async()=>originalResponse(png,{'X-Pocket-File-Sha256':'f'.repeat(64)})}));
 await assert.rejects(fetchOriginalAttachment(src,'p.png',{machine:'ged',request:async()=>new Response(png,{headers:{'Content-Type':'image/png','X-Pocket-Machine':'ged','X-Pocket-Original-Available':'1'}})}));
});
test('authentication, wrong machine, stale source and moved file are refusals, never another-byte fallback',async()=>{
 for(const status of [401,403,404,409,410])await assert.rejects(fetchOriginalAttachment(src,'p.png',{machine:'ged',request:async()=>new Response('',{status,headers:{'X-Pocket-Machine':'ged'}})}),e=>e.status===status);
 await assert.rejects(fetchOriginalAttachment(src,'p.png',{machine:'wandou',request:async()=>originalResponse()}));
});
test('declared and streamed limits cancel the body before an oversized original can be handed off',async()=>{
 let cancelled=0;const stream=()=>new ReadableStream({cancel(){cancelled++;}});
 await assert.rejects(fetchOriginalAttachment(src,'p.png',{machine:'ged',request:async()=>new Response(stream(),{headers:{'Content-Type':'image/png','Content-Length':String(maxOriginalImageDownloadBytes+1),'X-Pocket-Machine':'ged'}})}),/20 MB/);assert.equal(cancelled,1);
 const body=new ReadableStream({start(c){c.enqueue(new Uint8Array(maxOriginalImageDownloadBytes+1));},cancel(){cancelled++;}});
 await assert.rejects(fetchOriginalAttachment(src,'p.png',{machine:'ged',request:async()=>new Response(body,{headers:{'Content-Type':'image/png','X-Pocket-Machine':'ged'}})}),/20 MB/);assert.equal(cancelled,2);
});
test('abort while receiving bytes cancels the stream and cannot return a partial original',async()=>{
 const controller=new AbortController();let cancel=false,started;
 const pending=new Promise(r=>{started=r;});
 const result=fetchOriginalAttachment(src,'p.png',{machine:'ged',signal:controller.signal,request:async()=>new Response(new ReadableStream({start(c){c.enqueue(png.subarray(0,10));started();},cancel(){cancel=true;}}),{headers:{'Content-Type':'image/png','X-Pocket-Machine':'ged'}})});
 await pending;controller.abort();await assert.rejects(result,e=>e.name==='AbortError');assert.equal(cancel,true);
});
test('a display lease exposes its exact validated original Blob and another download lease reuses it without a Mac GET',async t=>{
 let reads=0;const cache=createImageReadCache({storage:null,clearStorage:async()=>{},selectedMachine:()=> 'ged',request:async()=>{reads++;return new Response(png,{headers:{'Content-Type':'image/png','X-Pocket-Machine':'ged'}});},createObjectURL:()=> 'blob:fixture',revokeObjectURL:()=>{}});t.after(()=>cache.dispose());cache.authorize('ged','synthetic-source');
 const proof={src:`/api/tasks/${thread}/images/${'a'.repeat(64)}`,sha256:sha(png),mime:'image/png',size:png.length};
 const display=await cache.acquire(proof),download=await cache.acquire(proof);assert.equal(reads,1);assert.equal(display.blob,download.blob);assert.deepEqual(Buffer.from(await download.blob.arrayBuffer()),png);
 assert.equal(display.isCurrent(),true);assert.equal(download.isCurrent(),true);download.release();assert.equal(download.isCurrent(),false);assert.equal(display.isCurrent(),true);
 await cache.invalidate('ged');assert.equal(display.isCurrent(),false);cache.authorize('ged','new-source');assert.equal(display.isCurrent(),false);display.release();
});
