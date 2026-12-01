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
assert q.METHODS == {'initialize','thread/queue/add','thread/queue/list','thread/items/list','thread/list'}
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
