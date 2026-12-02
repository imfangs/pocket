import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
test('official queue preserves message identity and uncertainty without starting turns', () => {
  const source = String.raw`
import importlib.util, json, os, sys, tempfile
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, 'bin')
spec = importlib.util.spec_from_file_location('official_queue', 'bin/official-queue.py')
q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)
thread = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
request = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
queue_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
turn = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
text = '继续\n(同一段正文)'
content = [{'type':'text', 'text':text, 'text_elements':[]}]
queued = {'id':queue_id, 'clientUserMessageId':request, 'input':content}
row = {'turnId':turn, 'item':{'id':'native-item', 'type':'userMessage', 'clientId':request, 'content':content}}
class WireError:
    def __init__(self, code, message=None, data=None):
        self.error = {'code':code}
        if message is not None: self.error['message'] = message
        if data is not None: self.error['data'] = data
    def raise_from_frame(self, method, params):
        transport = q.OfficialQueue(Path('/synthetic'))
        transport.write = lambda frame: None
        transport.buffer = json.dumps({'id':1, 'error':self.error}).encode() + b'\n'
        return transport.call(method, params)
class Fixture:
    def __init__(self, replies):
        self.replies = list(replies)
        self.methods = []
    def __enter__(self): return self
    def __exit__(self, *_): pass
    def call(self, method, params):
        self.methods.append(method)
        assert method in q.METHODS
        item = self.replies.pop(0)
        if method == 'thread/list':
            flag, item = item
            assert params == {'archived':flag,'includedThreadIds':[thread],'limit':1,'modelProviders':[],'useStateDbOnly':True}
        else: assert params['threadId'] == thread
        if method == 'thread/queue/add':
            assert params['clientUserMessageId'] == request and params['input'] == content
        if isinstance(item, WireError): return item.raise_from_frame(method, params)
        if isinstance(item, Exception): raise item
        return item

def page(data, cursor=None): return {'data':data, 'nextCursor':cursor}

def run(op, replies, expected, **fields):
    fx = Fixture(replies)
    body = {'operation':op,'codexHome':os.getcwd(),'threadId':thread}
    if op != 'probe': body.update(requestId=request, text=text)
    result = q.execute({**body, **fields}, lambda home: fx)
    assert result == expected, (result, expected)
    assert not fx.replies
    assert fx.methods.count('thread/queue/add') <= 1
    return fx.methods

available = {'state':'available'}
unknown = {'state':'unknown'}
native = {'state':'native_queued', 'queueId':queue_id}
accepted = {'state':'accepted', 'turnId':turn}
assert run('probe', [page([])], available) == ['thread/queue/list']
assert run('add', [{'queuedSubmission':queued}], native) == ['thread/queue/add']
run('add',[{'queuedSubmission':{**queued,'input':[{'type':'text','text':'different'}]}}],unknown)
run('add',[q.RpcError(-32603)],unknown)
run('add',[q.RpcError(-32602)],{'state':'rejected'})
run('add',[BrokenPipeError()],unknown)
assert run('check',[page([],'a'),page([queued])],native) == ['thread/queue/list'] * 2
run('check',[page([queued,queued])],unknown)
run('check',[page([queued],'more'),page([queued],'still-more')],unknown)
run('check',[page([{**queued,'id':'unsafe-id'}])],unknown)
run('check',[page([{**queued,'input':[{'type':'text','text':text,'text_elements':[{'byteRange':1}]}]}])],unknown)
run('check',[page([]),page([row])],accepted)
run('check',[page([]),page([row,row])],unknown)
run('check',[page([]),page([row],'more'),page([{**row,'item':{**row['item'],'id':'another-user-item'}}],'still-more')],unknown)
run('check',[page([]),page([{**row,'item':{**row['item'],'clientId':'missing'}}])],unknown)
run('check',[page([]),page([{**row,'item':{**row['item'],'content':[{'type':'text','text':'other'}]}}])],unknown)
run('check',[page([]),page([{**row,'turnId':'wrong'}])],unknown)
run('check',[page([]),page([row], '1'),page([], '2'),page([], '3'),page([], '4')],unknown)
run('check',[page([], 'same'),page([], 'same')],unknown)
run('check',[q.Unavailable()],unknown)
run('probe',[],{'state':'rejected'}, endpoint='ws://example.invalid')
run('add',[],{'state':'rejected'},requestId='../file')
run('add',[],{'state':'rejected'},text='  ')
# A claim captures the already-observed head. An unread older history page
# cannot hide a second turn after that verified boundary.
old_turn = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
last = {'turnId':old_turn,'item':{'type':'agentMessage','id':'latest'}}
prior = {'turnId':old_turn,'item':{'type':'userMessage','id':'previous'}}
heads = [{'turnId':old_turn,'itemId':'latest'},{'turnId':old_turn,'itemId':'previous'}]
base = {'anchors':heads,'atStart':False}
# A deep query may describe one known queue admission without settling the send.
manual = {'queueId':queue_id, 'historyDepth':'deep', 'baseline':base}
absent = {'state':'absent','threadId':thread,'requestId':request,'queueId':queue_id}
assert run('check',[page([]),page([last,prior],'older')],absent,**manual) == ['thread/queue/list','thread/items/list']
run('check',[page([queued])],native,**manual)
run('check',[page([]),page([row,last,prior],'older')],accepted,**manual)
run('check',[page([]),page([last])],unknown,**manual)
run('check',[page([], 'partial'),q.Unavailable()],unknown,**manual)
run('check',[page([dict(queued,clientUserMessageId=turn)])],unknown,**manual)
other_queue = dict(queued,id=old_turn,clientUserMessageId=turn)
run('check',[page([other_queue],'next'),page([other_queue]),page([last,prior])],unknown,**manual)
run('check',[page([dict(other_queue,id=None)]),page([last,prior])],unknown,**manual)
run('check',[page([]),page([dict(row,item=dict(row['item'],clientId=turn)),last,prior])],unknown,**manual)
run('check',[page([]),page([dict(row,item=dict(row['item'],content=[])),last,prior])],unknown,**manual)
run('check',[page([]),page([last,prior])],unknown,baseline=base,historyDepth='deep')
run('check',[],{'state':'rejected'},queueId=queue_id,baseline=base)
run('baseline',[page([last,prior],'older')],{'state':'available','baseline':base})
run('baseline',[page([last,last])],{'state':'unavailable'})
run('baseline',[page([])],{'state':'available','baseline':{'anchors':[],'atStart':True}})
run('baseline',[page([last])],{'state':'available','baseline':{'anchors':heads[:1],'atStart':True}})
run('check',[page([]),page([row,last,prior],'many-older')],accepted,baseline=base)
run('check',[page([]),page([row,last],'between'),page([prior],'many-older')],accepted,baseline=base)
run('check',[page([]),page([row])],accepted,baseline={'anchors':[],'atStart':True})
run('check',[page([]),page([row,last])],accepted,baseline={'anchors':heads[:1],'atStart':True})
run('check',[page([]),page([last,prior,row])],unknown,baseline=base) # echo before submission
run('check',[page([]),page([row,prior,last])],unknown,baseline=base) # reversed anchor order
run('check',[page([]),page([row,last,{'turnId':old_turn,'item':{'id':'moved','type':'agentMessage'}},prior])],unknown,baseline=base)
run('check',[page([]),page([row,last])],unknown,baseline=base) # anchor no longer available
run('check',[page([]),page([row,last,prior])],unknown,baseline={'anchors':heads[:1],'atStart':True})
run('check',[page([]),page([row,last,prior],'older')],unknown,baseline={'anchors':heads,'atStart':True})
run('check',[page([]),page([row,{**row,'item':{**row['item'],'id':'another-user-item'}},last,prior])],unknown,baseline=base)
run('check',[page([]),page([row],'1'),page([], '2'),page([], '3'),page([], '4')],unknown,baseline=base)
run('check',[page([])],unknown,baseline={'anchors':[{},{}], 'atStart':False})
# Older items are immutable fixture data. Fail if a check requests a different
# ordering, writes anything, widens image frames, or relies on a cursor offset.
class LongHistory(Fixture):
    def __init__(self, rows, limit=50, expire_on=None):
        super().__init__([])
        self.rows, self.limit, self.expire_on = rows, limit, expire_on
        self.history_pages = 0
    def call(self, method, params):
        assert params['threadId'] == thread
        if method == 'thread/queue/list': return page([])
        assert method == 'thread/items/list' and params['sortDirection'] == 'desc'
        assert params['limit'] == self.limit
        start = int(params.get('cursor', 'page-0').split('-')[1])
        end = start + self.limit
        self.history_pages += 1
        if self.history_pages == self.expire_on:
            expired = q.OfficialQueue.__new__(q.OfficialQueue)
            expired.sequence, expired.deadline = 0, 0
            expired.write = lambda _: None
            return expired.call(method, params)
        return page(self.rows[start:end], 'page-' + str(end) if end < len(self.rows) else None)

def late_result(later, tail, *, deep=True, expire_on=None):
    commands = [{'turnId':turn, 'item':{'type':'commandExecution','id':'cmd-'+str(i)}} for i in range(later)]
    fx = LongHistory(commands + tail, expire_on=expire_on)
    payload = {'operation':'check','threadId':thread,'requestId':request,'text':text,
               'baseline':base,'codexHome':os.getcwd(), **({'historyDepth':'deep'} if deep else {})}
    return q.execute(payload,lambda _:fx), fx.history_pages

for n in (198,397):
    assert late_result(n,[row,last,prior],deep=False) == (unknown,4)
    assert late_result(n,[row,last,prior]) == (accepted,(n+3+49)//50)
assert late_result(1597,[row,last,prior]) == (accepted,32)
assert late_result(1598,[row,last,prior]) == (unknown,32)
assert late_result(397,[row,last])[0] == unknown
assert late_result(397,[row,prior,last])[0] == unknown
assert late_result(397,[row,{**row,'item':{**row['item'],'id':'duplicate'}},last,prior])[0] == unknown
assert late_result(397,[row,last,prior],expire_on=5) == (unknown,5)
for op in ('add','withdraw','withdraw-check','probe','baseline'):
    run(op,[],{'state':'rejected'},historyDepth='deep')
run('check',[],{'state':'rejected'},historyDepth=16000)

# The original app can archive its thread in the very turn that consumes our
# queued input. Its signed queue endpoint now rejects reads of this thread.
# Only the numeric request error starts the independent archive check. Its
# English/translated diagnostic (or lack thereof) is not an archive signal.
archived = (True, page([{'id':thread}]))
not_active = (False, page([]))
proof = [archived,not_active]
expected_methods = ['thread/queue/list','thread/list','thread/list','thread/items/list','thread/list','thread/list']
for denied in [WireError(-32600),WireError(-32600,'此操作暂时不可用'),WireError(-32600,'a changed diagnostic',{})]:
    assert run('check',[denied,*proof,page([row,last,prior],'older'),*proof],accepted,baseline=base)==expected_methods
denied = WireError(-32600)
run('check',[denied,*proof,page([row,last],'between'),page([prior],'older'),*proof],accepted,baseline=base)
run('check',[denied,*proof,page([row]),*proof],accepted,baseline={'anchors':[],'atStart':True})
run('check',[denied],unknown)  # A missing pre-submission boundary cannot be reconstructed here.
for error in [WireError(-32603),WireError(-32602),WireError(403),WireError(-32001),
              WireError(-32600,'request denied',{'type':'unauthorized'}),WireError(-32600,data={'code':'unknownNewReason'})]:
    run('check',[error],unknown,baseline=base)
run('check',[page([], 'another-page'),denied],unknown,baseline=base)
for bad in [page([]),page([{'id':turn}]),page([{'id':thread}],'more'),{'data':[{'id':thread}]},q.Unavailable()]:
    run('check',[denied,(True,bad)],unknown,baseline=base)
for bad in [page([{'id':thread}]),page([{'id':turn}]),page([],'more'),{'data':[]},q.Unavailable()]:
    run('check',[denied,archived,(False,bad)],unknown,baseline=base)
run('check',[denied,*proof,page([row,last,prior]),(True,page([]))],unknown,baseline=base)  # restored while reading
run('check',[denied,*proof,page([row,last,prior]),archived,(False,page([{'id':thread}]))],unknown,baseline=base)
run('check',[denied,*proof,page([last,prior,row])],unknown,baseline=base)
run('check',[denied,*proof,page([row,last])],unknown,baseline=base)
run('check',[denied,*proof,page([row,{**row,'item':{**row['item'],'id':'duplicate'}},last,prior])],unknown,baseline=base)
run('check',[denied,*proof,page([{**row,'item':{**row['item'],'content':[{'type':'text','text':'other'}]}},last,prior])],unknown,baseline=base)
run('check',[denied,*proof,page([{**row,'turnId':'invalid'},last,prior])],unknown,baseline=base)
run('check',[denied,*proof,page([row],'1'),page([],'2'),page([],'3'),page([],'4')],unknown,baseline=base)
assert q.METHODS == {'initialize','thread/queue/add','thread/queue/delete','thread/queue/list','thread/items/list','thread/list'}
with tempfile.TemporaryDirectory() as d:
    home = Path(d)
    q.no_managed_socket(home)
    socket = home / 'app-server-control' / 'app-server-control.sock'
    socket.parent.mkdir()
    socket.symlink_to(home/'missing')
    try: q.no_managed_socket(home)
    except q.Unavailable: pass
    else: raise AssertionError('An unverified daemon endpoint must block the embedded path')
`;
  const proc = spawnSync('python3', ['-c', source], { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.equal(proc.status, 0, proc.stderr || proc.error?.message);
});

test('registered mixed inputs require the exact original file envelope and every normalized image hash in order', () => {
  const source = String.raw`
import base64,hashlib,importlib.util,json,sys,tempfile,uuid
from pathlib import Path
sys.dont_write_bytecode=True
sys.path.insert(0,'bin')
spec=importlib.util.spec_from_file_location('q','bin/official-queue.py');q=importlib.util.module_from_spec(spec);spec.loader.exec_module(q)
def uid():return str(uuid.uuid4())
class Fixture:
    def __init__(self,replies):self.replies=list(replies);self.methods=[]
    def __enter__(self):return self
    def __exit__(self,*_):pass
    def call(self,method,params):
        self.methods.append(method)
        if method=='thread/queue/add':assert params['input']==expected
        reply=self.replies.pop(0)
        if isinstance(reply,Exception):raise reply
        return reply
def page(data,more=None):return {'data':data,'nextCursor':more}
with tempfile.TemporaryDirectory() as d:
    root=Path(d).resolve();docs=[];bytes_by_id={}
    for name,data,kind,mime in [('a.PnG',b'\x89PNG\r\n\x1a\nA','image','image/png'),('note.txt',b'synthetic','file','text/plain'),('c.png',b'\x89PNG\r\n\x1a\nB','image','image/png')]:
        f=root/name;f.write_bytes(data);i=uid();bytes_by_id[i]=data;docs.append({'id':i,'name':name,'path':str(f),'sha256':hashlib.sha256(data).hexdigest(),'size':len(data),'kind':kind,'mime':mime})
    rid,tid,turn,qi,item_id=[uid() for _ in range(5)]
    before={'anchors':[],'atStart':True}
    for text in ['', '  Exact input\nwith a final newline\n']:
        expected=q.submission_input(text,docs)
        normalized=[expected[0]]+[{'type':'image','url':'data:'+a['mime']+';base64,'+base64.b64encode(bytes_by_id[a['id']]).decode(),'detail':None} for a in docs if a['kind']=='image']
        def run(op, replies):
            fx=Fixture(replies)
            out=q.execute({'operation':op,'codexHome':d,'threadId':tid,'requestId':rid,'text':text,'attachments':docs,
                           **({'baseline':before} if op=='check' else {})},lambda home:fx)
            assert not fx.replies and fx.methods.count('thread/queue/add')==(op=='add')
            return out
        queued={'clientUserMessageId':rid,'id':qi,'input':normalized}
        accepted={'state':'accepted','turnId':turn,'itemId':item_id}
        def record(parts):return {'turnId':turn,'item':{'type':'userMessage','id':item_id,'clientId':rid,'content':parts}}
        assert run('add',[{'queuedSubmission':queued}])=={'state':'native_queued','queueId':qi}
        assert run('add',[BrokenPipeError()])=={'state':'unknown'}
        assert run('check',[page([queued])])=={'state':'native_queued','queueId':qi}
        assert run('check',[page([]),page([record(normalized)])])==accepted
        for wrong in [[{**normalized[0],'text':normalized[0]['text']+' '},*normalized[1:]],
                      [normalized[0],normalized[2],normalized[1]],normalized[:2],
                      [normalized[0],{**normalized[1],'url':'https://example.invalid/same.png'},normalized[2]],
                      [normalized[0],{**normalized[1],'detail':'high'},normalized[2]],
                      [normalized[0],{**normalized[1],'url':normalized[2]['url']},normalized[2]]]:
            assert run('check',[page([]),page([record(wrong)])])=={'state':'unknown'}
        assert run('check',[page([]),page([record(normalized),{**record(normalized),'item':{**record(normalized)['item'],'id':uid()}}])])=={'state':'unknown'}
    # Deep recovery has a larger total item budget while each image page is
    # still capped at two records, including when the original is an attachment.
    commands=[{'turnId':turn,'item':{'id':'cmd-'+str(i),'type':'commandExecution'}} for i in range(200)]
    image_rows=commands + [record(normalized)]
    class ImagePages(Fixture):
        def call(self,method,params):
            self.methods.append(method)
            assert params['limit']==2
            if method=='thread/queue/list': return page([])
            assert method=='thread/items/list' and params['sortDirection']=='desc'
            start=int(params.get('cursor','0')); end=start+2
            return page(image_rows[start:end],str(end) if end<len(image_rows) else None)
    for deep in (False,True):
        fx=ImagePages([])
        payload={'operation':'check','codexHome':d,'threadId':tid,'requestId':rid,'text':text,
                 'attachments':docs,'baseline':before,**({'historyDepth':'deep'} if deep else {})}
        assert q.execute(payload,lambda _:fx)==(accepted if deep else {'state':'unknown'})
        assert fx.methods.count('thread/items/list')==(101 if deep else 100)
    # A crowded read exceeding the bounded frame is retried only as a smaller read;
    # a queue write with an oversized/lost acknowledgement is never retried.
    assert run('check',[q.FrameTooLarge(),page([], 'more'),page([queued])])=={'state':'native_queued','queueId':qi}
    assert run('add',[q.FrameTooLarge()])=={'state':'unknown'}
    Path(docs[0]['path']).unlink()
    assert run('check',[page([]),page([record(normalized)])])==accepted
    fx=Fixture([])
    assert q.execute({'operation':'add','codexHome':d,'threadId':tid,'requestId':uid(),'text':text,'attachments':docs}, lambda home:fx)['state']=='rejected'
    assert fx.methods==[]
`;
  const proc=spawnSync('python3',['-c',source],{cwd:root,encoding:'utf8',timeout:10000});
  assert.equal(proc.status,0,proc.stderr || proc.error?.message);
});

test('native helper deletes only the unique registered queue item and preserves uncertainty after transport loss',()=>{
  const source=String.raw`
import importlib.util,os,sys,uuid
from pathlib import Path
sys.path.insert(0, str(Path('bin').resolve()))
spec=importlib.util.spec_from_file_location('official_queue',Path('bin/official-queue.py'));q=importlib.util.module_from_spec(spec);spec.loader.exec_module(q)
thread,rid,qid,turn=[str(uuid.uuid4()) for _ in range(4)]
text='Owned original';inputs=[{'type':'text','text':text,'text_elements':[]}]
item={'id':qid,'clientUserMessageId':rid,'input':inputs}
page=lambda rows:{'data':rows,'nextCursor':None}
user={'turnId':turn,'item':{'id':'user-item','type':'userMessage','clientId':rid,'content':inputs}}
class Rpc:
 def __init__(self,answers,capable=True):self.answers=answers;self.calls=[];self.capable=capable
 def __enter__(self):return self
 def __exit__(self,*a):pass
 def supports_withdrawal(self):return self.capable
 def call(self,method,p):
  self.calls.append(method);assert p['threadId']==thread and method in q.METHODS
  if method=='thread/queue/delete':assert p=={'threadId':thread,'queuedSubmissionId':qid}
  data=self.answers.pop(0)
  if isinstance(data,Exception):raise data
  return data
def check(answers,expected,deletes=0,capable=True):
 rpc=Rpc(answers,capable);value=q.execute({'operation':'withdraw','threadId':thread,'codexHome':os.getcwd(),'requestId':rid,'queueId':qid,'text':text,'baseline':{'atStart':True,'anchors':[]}},lambda h:rpc)
 assert value==expected,(value,expected);assert rpc.calls.count('thread/queue/delete')==deletes;assert not rpc.answers
check([page([item]),page([]),{'deleted':True}],{'state':'withdrawn','requestId':rid,'queueId':qid},1)
check([page([item]),page([]),{'deleted':False}],{'state':'not_removed','code':'not_found'},1)
for response in [q.Unavailable(),None,{'deleted':1},{},q.RpcError(-32600)]:check([page([item]),page([]),response],{'state':'unknown'},1)
check([page([]),page([user])],{'state':'accepted','turnId':turn})
check([page([item]),page([user])],{'state':'accepted','turnId':turn})
for mismatch in [[{**item,'id':str(uuid.uuid4())}],[item,item],[item,{**item,'clientUserMessageId':str(uuid.uuid4())}],[{**item,'input':[]}]]:
 check([page(mismatch)],{'state':'not_dispatched','code':'queue_unverified'})
check([page([item]),page([{**user,'item':{**user['item'],'content':[]}}])],{'state':'not_dispatched','code':'queue_unverified'})
check([],{'state':'not_dispatched','code':'unsupported'},capable=False)
assert 'thread/queue/update' not in q.METHODS and 'thread/queue/reorder' not in q.METHODS and 'turn/start' not in q.METHODS
`;
  const proc=spawnSync('python3',['-B','-c',source],{cwd:root,encoding:'utf8',timeout:12000});assert.equal(proc.status,0,proc.stderr||proc.error?.message);
});

test('withdrawal discovery requires one actual delete branch referring to the exported string-ID DTO and a required boolean result',()=>{
  const source=String.raw`
import copy,importlib.util,json,sys
from pathlib import Path
sys.path.insert(0,str(Path('bin').resolve()))
spec=importlib.util.spec_from_file_location('queue_schemas',Path('bin/official-queue.py'));q=importlib.util.module_from_spec(spec);spec.loader.exec_module(q)
params={'type':'object','title':'ThreadQueueDeleteParams','properties':{'threadId':{'type':'string'},'queuedSubmissionId':{'type':'string'}},'required':['threadId','queuedSubmissionId']}
response={'type':'object','title':'ThreadQueueDeleteResponse','properties':{'deleted':{'type':'boolean'}},'required':['deleted']}
method={'type':'object','required':['id','method','params'],'properties':{'id':{'$ref':'#/definitions/RequestId'},'method':{'type':'string','enum':['thread/queue/delete']},'params':{'$ref':'#/definitions/ThreadQueueDeleteParams'}}}
requests={'oneOf':[method],'definitions':{'ThreadQueueDeleteParams':params}}
bundle={'definitions':{'ThreadQueueDeleteParams':params,'ThreadQueueDeleteResponse':response}}
assert q.withdrawal_schema(requests,params,response,bundle)
for patch in ['wrongRef','wrongIdType','missingId','optional','duplicate','wrongResult','union','wildcard','missingFromBundle','wrongLinkedParams']:
 a,b,c,d=copy.deepcopy((requests,params,response,bundle))
 if patch=='wrongRef':a['oneOf'][0]['properties']['params']={'$ref':'#/definitions/Other'}
 if patch=='wrongIdType':b['properties']['threadId']={'type':'integer'}
 if patch=='missingId':del b['properties']['queuedSubmissionId']
 if patch=='optional':c['required']=[]
 if patch=='duplicate':a['oneOf'].append(a['oneOf'][0])
 if patch=='wrongResult':c['properties']['deleted']={'type':'string'}
 if patch=='union':b['properties']['threadId']={'type':['string','integer']}
 if patch=='wildcard':a['oneOf'].append({'type':'object','properties':{'method':{'type':'string'}}})
 if patch=='missingFromBundle':del d['definitions']['ThreadQueueDeleteResponse']
 if patch=='wrongLinkedParams':a['definitions']['ThreadQueueDeleteParams']={'type':'number'}
 assert not q.withdrawal_schema(a,b,c,d),patch
`;
  const proc=spawnSync('python3',['-B','-c',source],{cwd:root,encoding:'utf8',timeout:10000});assert.equal(proc.status,0,proc.stderr||proc.error?.message);
});
