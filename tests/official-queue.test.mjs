import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
test('official queue preserves message identity and uncertainty without starting turns', () => {
  const source = String.raw`
import importlib.util, os, sys, tempfile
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
class Fixture:
    def __init__(self, replies):
        self.replies = list(replies)
        self.methods = []
    def __enter__(self): return self
    def __exit__(self, *_): pass
    def call(self, method, params):
        self.methods.append(method)
        assert method in q.METHODS and params['threadId'] == thread
        if method == 'thread/queue/add':
            assert params['clientUserMessageId'] == request and params['input'] == content
        item = self.replies.pop(0)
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
run('check',[page([{**queued,'id':'unsafe-id'}])],unknown)
run('check',[page([{**queued,'input':[{'type':'text','text':text,'text_elements':[{'byteRange':1}]}]}])],unknown)
run('check',[page([]),page([row])],accepted)
run('check',[page([]),page([row,row])],unknown)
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
assert q.METHODS == {'initialize','thread/queue/add','thread/queue/list','thread/items/list'}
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
