"""Submit text to Codex's durable queue. The original client runs the queued turn."""
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import time

sys.dont_write_bytecode = True
from bridge_config import load_bridge_config
from bundled_cli import bundled_cli
from model_settings import valid_thread_id


METHODS = frozenset({'initialize', 'thread/queue/list', 'thread/queue/add', 'thread/items/list', 'thread/list'})
MAX_FRAME = 8 * 1024 * 1024
PAGE_SIZE = 50


class Unavailable(Exception):
    pass


class RpcError(Exception):
    def __init__(self, code, *, specific_reason=False):
        self.code = code
        self.generic_invalid_request = type(code) is int and code == -32600 and not specific_reason


def signed_cli():
    if sys.platform != 'darwin':
        raise Unavailable()
    binary = bundled_cli(load_bridge_config()['appPath'])['executable']
    requirement = 'anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "codex"'
    subprocess.run(['/usr/bin/codesign', '--verify', '--strict', '-R=' + requirement, str(binary)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=4)
    return binary


def child_environment(home):
    env = dict(os.environ, CODEX_HOME=str(home))
    env.pop('CODEX_THREAD_ID', None)
    # A daemon can represent a different installation. Never silently select
    # our own transport if the existing manager/endpoint hasn't been verified.
    if any(k.startswith('CODEX_') and ('SOCKET' in k or 'DAEMON' in k) and v for k, v in env.items()):
        raise Unavailable()
    if env.get('CODEX_SQLITE_HOME') and Path(env['CODEX_SQLITE_HOME']).resolve() != home:
        raise Unavailable()
    return env


def no_managed_socket(home):
    try:
        (home / 'app-server-control' / 'app-server-control.sock').lstat()
    except FileNotFoundError:
        return
    raise Unavailable()


class OfficialQueue:
    def __init__(self, home):
        self.home = home
        self.process = None
        self.buffer = b''
        self.sequence = 0
        self.deadline = time.monotonic() + 10

    def __enter__(self):
        binary = signed_cli()
        env = child_environment(self.home)
        no_managed_socket(self.home)
        db = self.home / 'state_5.sqlite'
        if not db.is_file():
            raise Unavailable()
        self.process = subprocess.Popen([binary, 'app-server', '--stdio'], cwd=self.home, env=env,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            initialized = self.call('initialize', {'clientInfo': {'name': 'pocket_queue', 'version': '1'},
                                                   'capabilities': {'experimentalApi': True}})
            if initialized.get('codexHome') != str(self.home):
                raise Unavailable()
            self.write({'method': 'initialized'})
            # Check the database opened by this signed process; do not override
            # sqlite_home or infer the store from the requested home alone.
            subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(self.process.pid), '--', str(db)],
                           check=True, timeout=3, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return self
        except BaseException:
            self.close()
            raise

    def write(self, frame):
        self.process.stdin.write((json.dumps(frame, separators=(',', ':')) + '\n').encode())
        self.process.stdin.flush()

    def call(self, method, params):
        if method not in METHODS:
            raise ValueError('Unsupported queue operation')
        if method == 'thread/queue/add':
            no_managed_socket(self.home)
        self.sequence += 1
        self.write({'id': self.sequence, 'method': method, 'params': params})
        while time.monotonic() < self.deadline:
            if b'\n' not in self.buffer:
                wait = max(0, self.deadline - time.monotonic())
                if not select.select([self.process.stdout], [], [], wait)[0]:
                    break
                chunk = os.read(self.process.stdout.fileno(), 65536)
                if not chunk or len(self.buffer) + len(chunk) > MAX_FRAME:
                    raise Unavailable()
                self.buffer += chunk
                continue
            line, self.buffer = self.buffer.split(b'\n', 1)
            frame = json.loads(line)
            if 'method' in frame:
                if 'id' in frame:  # This client cannot answer tools or approvals.
                    raise Unavailable()
                continue
            if frame.get('id') != self.sequence:
                raise Unavailable()
            if isinstance(frame.get('error'), dict):
                error = frame['error']
                # Preserve explicit/unknown typed refusals. Localized messages
                # neither authorize an alternative read nor prove archive state.
                specific = error.get('data') not in (None, {}) or bool(set(error) - {'code', 'message', 'data'})
                raise RpcError(error.get('code'), specific_reason=specific)
            if not isinstance(frame.get('result'), dict):
                raise Unavailable()
            return frame['result']
        raise Unavailable()

    def close(self):
        if self.process is None:
            return
        try:
            self.process.stdin.close()
        except OSError:
            pass
        try:
            self.process.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            try:
                self.process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.process.stdout.close()

    def __exit__(self, *_):
        self.close()


def result(state, **details):
    return {'state': state, **details}


def matching_input(actual, text):
    if not isinstance(actual, list) or len(actual) != 1 or not isinstance(actual[0], dict):
        return False
    item = actual[0]
    return (item.get('type') == 'text' and item.get('text') == text and
            set(item) <= {'type', 'text', 'text_elements'} and item.get('text_elements', []) == [])


def matches_queue(item, request_id, text):
    return (isinstance(item, dict) and item.get('clientUserMessageId') == request_id and
            valid_thread_id(item.get('id')) and matching_input(item.get('input'), text))


def pages(rpc, method, thread, max_pages, limit=PAGE_SIZE):
    params = {'threadId': thread, 'limit': limit}
    if method == 'thread/items/list':
        params['sortDirection'] = 'desc'
    cursors = set()
    for _ in range(max_pages):
        page = rpc.call(method, params)
        data, cursor = page.get('data'), page['nextCursor']
        if not isinstance(data, list) or len(data) > limit or not all(isinstance(i, dict) for i in data):
            raise Unavailable()
        if cursor is not None and (not isinstance(cursor, str) or not cursor or cursor in cursors):
            raise Unavailable()
        yield data, cursor is None
        if cursor is None:
            return
        cursors.add(cursor)
        params = {**params, 'cursor': cursor}


def item_key(row):
    item = row.get('item')
    if not isinstance(item, dict) or not isinstance(item.get('type'), str) or not item['type']:
        raise Unavailable()
    item_id, turn = item.get('id'), row.get('turnId')
    if not isinstance(item_id, str) or not 0 < len(item_id) <= 512 or not valid_thread_id(turn):
        raise Unavailable()
    return turn, item_id


def baseline(rpc, thread):
    rows, at_start = next(pages(rpc, 'thread/items/list', thread, 1, limit=2))
    keys = [item_key(row) for row in rows]
    if len(keys) != len(set(keys)) or (not at_start and len(keys) != 2):
        raise Unavailable()
    return {'anchors': [{'turnId': turn, 'itemId': item} for turn, item in keys], 'atStart': at_start}


def baseline_keys(value):
    if not isinstance(value, dict) or set(value) != {'anchors', 'atStart'} or type(value['atStart']) is not bool:
        raise Unavailable()
    anchors = value['anchors']
    if not isinstance(anchors, list) or len(anchors) > 2 or (not value['atStart'] and len(anchors) != 2):
        raise Unavailable()
    keys = []
    for anchor in anchors:
        if (not isinstance(anchor, dict) or set(anchor) != {'turnId', 'itemId'} or
                not valid_thread_id(anchor['turnId']) or not isinstance(anchor['itemId'], str) or
                not 0 < len(anchor['itemId']) <= 512):
            raise Unavailable()
        keys.append((anchor['turnId'], anchor['itemId']))
    if len(keys) != len(set(keys)):
        raise Unavailable()
    return keys


def recent_after(rpc, thread, before):
    # The ledger supplies the exact pre-submission head. Codex orders this API
    # newest first. An old claim without a head needs the entire history.
    anchors = baseline_keys(before) if before is not None else []
    rows, keys, seen, turns = [], [], set(), set()
    for batch, complete in pages(rpc, 'thread/items/list', thread, 4):
        for row in batch:
            key = item_key(row)
            if key in seen or (keys and key[0] != keys[-1][0] and key[0] in turns):
                raise Unavailable()
            turns.add(key[0])
            seen.add(key)
            keys.append(key)
            rows.append(row)
        if anchors and all(anchor in seen for anchor in anchors):
            start = keys.index(anchors[0])
            if keys[start:start + len(anchors)] != anchors:
                raise Unavailable()
            if before['atStart'] and (not complete or start + len(anchors) != len(keys)):
                raise Unavailable()
            return rows[:start]
        if complete and not anchors:
            return rows
    raise Unavailable()


def archived_in_store(rpc, thread):
    for archived, expected_ids in ((True, [thread]), (False, [])):
        page = rpc.call('thread/list', {'archived': archived, 'includedThreadIds': [thread], 'limit': 1,
                                        'modelProviders': [], 'useStateDbOnly': True})
        data = page.get('data')
        if (page.get('nextCursor', False) is not None or not isinstance(data, list) or
                any(not isinstance(row, dict) for row in data) or [row.get('id') for row in data] != expected_ids):
            return False
    return True


def check(rpc, thread, request_id, text, before):
    rows = []
    complete = False
    saw_page = False
    archived = False
    try:
        for batch, complete in pages(rpc, 'thread/queue/list', thread, 8):
            saw_page = True
            rows.extend(batch)
    except RpcError as error:
        # Only the initial, rejected queue lookup may lead to a separate
        # read-only proof. Its error does not tell us why the queue is unreadable.
        if not error.generic_invalid_request or saw_page or before is None or not archived_in_store(rpc, thread):
            return result('unknown')
        archived = True
    if (not archived and not complete) or any(not isinstance(i.get('clientUserMessageId'), str) for i in rows):
        return result('unknown')
    queued = [i for i in rows if i['clientUserMessageId'] == request_id]
    if queued:
        if len(queued) == 1 and matches_queue(queued[0], request_id, text):
            return result('native_queued', queueId=queued[0]['id'])
        return result('unknown')
    items = recent_after(rpc, thread, before)
    matches = [row for row in items if row['item']['type'] == 'userMessage' and row['item'].get('clientId') == request_id]
    if (len(matches) == 1 and matching_input(matches[0]['item'].get('content'), text) and
            (not archived or archived_in_store(rpc, thread))):
        return result('accepted', turnId=matches[0]['turnId'])
    return result('unknown')


def execute(data, connect=OfficialQueue):
    if not isinstance(data, dict) or set(data) - {'operation', 'codexHome', 'threadId', 'requestId', 'text', 'baseline'}:
        return result('rejected')
    operation, thread = data.get('operation'), data.get('threadId')
    if (operation not in ('probe', 'baseline', 'add', 'check') or ('baseline' in data and operation != 'check') or not valid_thread_id(thread)
            or not isinstance(data.get('codexHome'), str) or not Path(data['codexHome']).is_absolute()):
        return result('rejected')
    request_id, text = data.get('requestId'), data.get('text')
    if operation in ('check', 'add') and (not valid_thread_id(request_id) or not isinstance(text, str)
                                  or not text.strip() or len(text) > 16000):
        return result('rejected')
    uncertain = operation == 'check'
    try:
        with connect(Path(data['codexHome']).resolve(strict=True)) as rpc:
            if operation == 'check':
                return check(rpc, thread, request_id, text, data.get('baseline'))
            if operation == 'baseline':
                return result('available', baseline=baseline(rpc, thread))
            if operation == 'probe':
                page = rpc.call('thread/queue/list', {'threadId': thread, 'limit': 1})
                if (isinstance(page.get('data'), list) and len(page['data']) <= 1 and 'nextCursor' in page and
                        (page['nextCursor'] is None or isinstance(page['nextCursor'], str))):
                    return result('available')
                return result('unavailable')
            uncertain = True
            reply = rpc.call('thread/queue/add', {'threadId': thread, 'clientUserMessageId': request_id,
                                                  'input': [{'type': 'text', 'text': text, 'text_elements': []}]})
            item = reply.get('queuedSubmission')
            if matches_queue(item, request_id, text):
                return result('native_queued', queueId=item['id'])
    except RpcError as error:
        # Parameter/validation and unsupported-method errors precede enqueue.
        # Internal errors can be reported after storage has accepted the item.
        if operation == 'add' and uncertain and error.code in (-32601, -32602, -32600):
            return result('rejected')
    except (OSError, ValueError, KeyError, TypeError, AttributeError, Unavailable, subprocess.SubprocessError):
        pass
    return result('unknown' if uncertain else 'unavailable')


if __name__ == '__main__':
    try:
        payload = sys.stdin.buffer.read(256 * 1024 + 1)
        print(json.dumps(execute(json.loads(payload)) if len(payload) <= 256 * 1024 else result('rejected')))
    except (ValueError, RecursionError):
        print(json.dumps(result('rejected')))
