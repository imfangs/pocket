"""Submit registered user input to Codex's durable queue. The original client runs the queued turn."""
import base64
import hashlib
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import time
import tempfile

sys.dont_write_bytecode = True
from attachment_input import (MAX_ATTACHMENT_BYTES, attachment_files_current, submission_input, valid_attachments)
from bridge_config import load_bridge_config
from bundled_cli import bundled_cli
from model_settings import valid_thread_id


METHODS = frozenset({'initialize', 'thread/queue/list', 'thread/queue/add', 'thread/queue/delete', 'thread/items/list', 'thread/list'})
# Two independently admitted 20 MiB image messages fit as base64 plus metadata.
MAX_FRAME = 64 * 1024 * 1024
PAGE_SIZE = 50
RECENT_HISTORY_ITEMS = 200
DEEP_HISTORY_ITEMS = 1600


class Unavailable(Exception):
    pass


class FrameTooLarge(Unavailable):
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


def withdrawal_schema(requests, params, response, bundle):
    def dto(value, fields):
        if (not isinstance(value, dict) or value.get('type') != 'object' or
                set(value) - {'$schema', 'title', 'description', 'type', 'properties', 'required', 'additionalProperties'} or
                value.get('additionalProperties', False) is not False or
                sorted(value.get('required', [])) != sorted(fields) or
                set(value.get('properties', {})) != set(fields)):
            return False
        return all(isinstance(field, dict) and field.get('type') == fields[key] and
                   not set(field) - {'type', 'description', 'title'}
                   for key, field in value['properties'].items())

    variants = []
    for branch in requests.get('oneOf', []):
        method = branch.get('properties', {}).get('method', {}) if isinstance(branch, dict) else {}
        names = method.get('enum')
        if not isinstance(names, list) or len(names) != 1 or not isinstance(names[0], str):
            return False  # An open-ended branch would make method selection ambiguous.
        if names[0] == 'thread/queue/delete':
            variants.append(branch)
    if len(variants) != 1:
        return False
    variant = variants[0]
    props = variant['properties']
    if (variant.get('type') != 'object' or set(variant) - {'type','properties','required','title','description','additionalProperties'} or
            set(props['method']) - {'type','enum','title','description'} or sorted(variant.get('required', [])) != ['id', 'method', 'params'] or
            set(props) != {'id', 'method', 'params'} or props['method'].get('type') != 'string' or
            props['method'].get('enum') != ['thread/queue/delete'] or
            props['id'] != {'$ref':'#/definitions/RequestId'} or
            props['params'] != {'$ref':'#/definitions/ThreadQueueDeleteParams'}):
        return False
    request_fields = {'threadId':'string', 'queuedSubmissionId':'string'}
    definitions = bundle.get('definitions', {})
    return (dto(requests.get('definitions', {}).get('ThreadQueueDeleteParams'), request_fields) and
            params.get('title') == 'ThreadQueueDeleteParams' and response.get('title') == 'ThreadQueueDeleteResponse' and
            dto(params, request_fields) and dto(response, {'deleted':'boolean'}) and
            definitions.get('ThreadQueueDeleteParams') == params and definitions.get('ThreadQueueDeleteResponse') == response)


def stat_identity(path):
    st = os.stat(path)
    return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)


class OfficialQueue:
    def __init__(self, home):
        self.home = home
        self.process = None
        self.binary = None
        self.binary_stat = None
        self.db_stat = None
        self.buffer = b''
        self.sequence = 0
        self.deadline = time.monotonic() + 10
        self.tainted = False

    def begin_request(self, timeout=10):
        self.deadline = time.monotonic() + timeout

    def is_reusable(self, home):
        if (self.tainted or self.process is None or self.process.poll() is not None or
                self.home != home or not self.binary):
            return False
        try:
            no_managed_socket(self.home)
            if bundled_cli(load_bridge_config()['appPath'])['executable'] != self.binary:
                return False
            if stat_identity(self.binary) != self.binary_stat:
                return False
            db = os.stat(self.home / 'state_5.sqlite')
            if (db.st_dev, db.st_ino) != self.db_stat:
                return False
            # Any unsolicited bytes left in stdout make frame alignment uncertain.
            if self.buffer or select.select([self.process.stdout], [], [], 0)[0]:
                return False
            return True
        except (OSError, ValueError, KeyError, TypeError, Unavailable):
            return False

    def __enter__(self):
        binary = self.binary = signed_cli()
        self.binary_stat = stat_identity(binary)
        env = child_environment(self.home)
        no_managed_socket(self.home)
        db = self.home / 'state_5.sqlite'
        if not db.is_file():
            raise Unavailable()
        db_st = os.stat(db)
        self.db_stat = (db_st.st_dev, db_st.st_ino)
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

    def supports_withdrawal(self):
        # Experimental methods differ by installed CLI. Discover the signed
        # binary's actual contract without touching any real queue item.
        try:
            with tempfile.TemporaryDirectory(prefix='pocket-queue-schema-') as tmp:
                subprocess.run([self.binary, 'app-server', 'generate-json-schema', '--experimental', '--out', tmp],
                               env=child_environment(self.home), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               check=True, timeout=4)
                root = Path(tmp)
                params = json.loads((root / 'v2/ThreadQueueDeleteParams.json').read_text())
                reply = json.loads((root / 'v2/ThreadQueueDeleteResponse.json').read_text())
                methods = json.loads((root / 'ClientRequest.json').read_text())
                aggregate = json.loads((root / 'codex_app_server_protocol.v2.schemas.json').read_text())
                return withdrawal_schema(methods, params, reply, aggregate)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
            return False

    def write(self, frame):
        self.process.stdin.write((json.dumps(frame, separators=(',', ':')) + '\n').encode())
        self.process.stdin.flush()

    def read_frame(self):
        # Parse one bounded line without repeatedly copying or scanning its full image payload.
        # Drain an oversized line so a read-only paginated request can retry with fewer items.
        data = bytearray()
        oversized = False
        try:
            while time.monotonic() < self.deadline:
                if not self.buffer:
                    if not select.select([self.process.stdout], [], [], max(0, self.deadline - time.monotonic()))[0]:
                        break
                    self.buffer = os.read(self.process.stdout.fileno(), 256 * 1024)
                    if not self.buffer:
                        break
                chunk, newline, self.buffer = self.buffer.partition(b'\n')
                if len(data) + len(chunk) > MAX_FRAME:
                    oversized = True
                    data.clear()
                if not oversized:
                    data.extend(chunk)
                if newline:
                    if oversized:
                        raise FrameTooLarge()
                    return json.loads(data)
            raise Unavailable()
        except BaseException:
            self.tainted = True
            raise

    def call(self, method, params):
        if method not in METHODS:
            raise ValueError('Unsupported queue operation')
        if method in ('thread/queue/add', 'thread/queue/delete'):
            no_managed_socket(self.home)
        self.sequence += 1
        self.tainted = True
        self.write({'id': self.sequence, 'method': method, 'params': params})
        while time.monotonic() < self.deadline:
            frame = self.read_frame()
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
                rpc_error = RpcError(error.get('code'), specific_reason=specific)
                self.tainted = False
                raise rpc_error
            if not isinstance(frame.get('result'), dict):
                raise Unavailable()
            reply = frame['result']
            self.tainted = False
            return reply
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


def matching_image(item, asset):
    if not isinstance(item, dict) or item.get('detail') is not None:
        return False
    if item.get('type') == 'localImage':
        return (set(item) <= {'type', 'path', 'detail'} and item.get('path') == asset['path'] and
                attachment_files_current([asset]))
    url = item.get('url')
    prefix = 'data:' + asset['mime'] + ';base64,'
    encoded_size = 4 * ((asset['size'] + 2) // 3)
    if (item.get('type') != 'image' or set(item) - {'type', 'url', 'detail'} or
            not isinstance(url, str) or len(url) != len(prefix) + encoded_size or not url.startswith(prefix)):
        return False
    digest = hashlib.sha256()
    decoded_size = 0
    for offset in range(len(prefix), len(url), 64 * 1024):
        block = base64.b64decode(url[offset:offset + 64 * 1024], validate=True)
        digest.update(block)
        decoded_size += len(block)
    return decoded_size == asset['size'] and digest.hexdigest() == asset['sha256']


def matching_input(actual, text, attachments):
    expected = submission_input(text, attachments)
    if not isinstance(actual, list) or len(actual) != len(expected) or not isinstance(actual[0], dict):
        return False
    item = actual[0]
    if (item.get('type') != 'text' or item.get('text') != expected[0]['text'] or
            set(item) - {'type', 'text', 'text_elements'} or item.get('text_elements', []) != []):
        return False
    images = (asset for asset in attachments if asset['kind'] == 'image')
    return all(matching_image(part, asset) for part, asset in zip(actual[1:], images))


def matches_queue(item, request_id, text, attachments):
    return (isinstance(item, dict) and item.get('clientUserMessageId') == request_id and
            valid_thread_id(item.get('id')) and matching_input(item.get('input'), text, attachments))


def pages(rpc, method, thread, max_pages, limit=PAGE_SIZE):
    params = {'threadId': thread, 'limit': limit}
    if method == 'thread/items/list':
        params['sortDirection'] = 'desc'
    cursors = set()
    budget = max_pages * limit
    while budget > 0:
        try:
            page = rpc.call(method, params)
        except FrameTooLarge:
            if params['limit'] <= 1:
                raise
            params['limit'] = min(2, params['limit'] - 1)
            continue
        budget -= params['limit']
        data, cursor = page.get('data'), page['nextCursor']
        if not isinstance(data, list) or len(data) > params['limit'] or not all(isinstance(i, dict) for i in data):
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


def accepted_after(rpc, thread, before, request_id, text, attachments, *, strict=False, deep_history=False, observe_absence=False):
    # The ledger supplies the exact pre-submission head. Codex orders this API
    # newest first. An old claim without a head needs the entire history.
    anchors = baseline_keys(before) if before is not None else []
    keys, seen, turns = [], set(), set()
    candidate = None
    ambiguous_input = False
    # Keep image pages inside the frame budget. All pages share the RPC deadline.
    limit = 2 if any(a['kind'] == 'image' for a in attachments) else PAGE_SIZE
    budget = DEEP_HISTORY_ITEMS if deep_history else RECENT_HISTORY_ITEMS
    for batch, complete in pages(rpc, 'thread/items/list', thread, budget // limit, limit):
        for row in batch:
            key = item_key(row)
            if key in seen or (keys and key[0] != keys[-1][0] and key[0] in turns):
                raise Unavailable()
            turns.add(key[0])
            seen.add(key)
            keys.append(key)
            item = row['item']
            if item['type'] != 'userMessage' or anchors and anchors[0] in seen:
                continue
            if item.get('clientId') == request_id:
                # Two sightings before the first anchor cannot prove unique delivery.
                if candidate is not None or not matching_input(item.get('content'), text, attachments):
                    if strict:
                        raise Unavailable()
                    return None
                candidate = key
            elif observe_absence:
                content = item.get('content')
                if not isinstance(content, list) or not content or matching_input(content, text, attachments):
                    # A possible echo without the original client ID cannot settle where the message went.
                    ambiguous_input = True
        if anchors and all(anchor in seen for anchor in anchors):
            start = keys.index(anchors[0])
            if keys[start:start + len(anchors)] != anchors:
                raise Unavailable()
            if before['atStart'] and (not complete or start + len(anchors) != len(keys)):
                raise Unavailable()
            if observe_absence and ambiguous_input and candidate is None:
                raise Unavailable()
            return candidate
        if complete and not anchors:
            return candidate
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


def check(rpc, thread, request_id, text, before, attachments, *, expected_queue_id=None, report_absence=False, deep_history=False):
    queued_id = None
    manual_observation = deep_history and report_absence
    queue_ids = set()
    queue_identities_complete = True
    complete = False
    saw_page = False
    archived = False
    try:
        images = any(a['kind'] == 'image' for a in attachments)
        for batch, complete in pages(rpc, 'thread/queue/list', thread, 200 if images else 8, 2 if images else PAGE_SIZE):
            saw_page = True
            if any(not isinstance(i.get('clientUserMessageId'), str) for i in batch):
                return result('unknown')
            for item in batch:
                if manual_observation:
                    queue_id = item.get('id')
                    if not valid_thread_id(queue_id) or queue_id in queue_ids or not item['clientUserMessageId']:
                        queue_identities_complete = False
                    else:
                        queue_ids.add(queue_id)
                if expected_queue_id and item.get('id') == expected_queue_id and item['clientUserMessageId'] != request_id:
                    return result('unknown')
                if item['clientUserMessageId'] != request_id:
                    continue
                if queued_id is not None or not matches_queue(item, request_id, text, attachments):
                    return result('unknown')
                queued_id = item['id']
    except RpcError as error:
        # Only the initial, rejected queue lookup may lead to a separate
        # read-only proof. Its error does not tell us why the queue is unreadable.
        if not error.generic_invalid_request or saw_page or before is None or not archived_in_store(rpc, thread):
            return result('unknown')
        archived = True
    if not archived and not complete:
        return result('unknown')
    if queued_id is not None:
        if expected_queue_id is None:
            return result('native_queued', queueId=queued_id)
        if queued_id != expected_queue_id:
            return result('unknown')
        if manual_observation:
            return result('native_queued', queueId=queued_id)
    candidate = accepted_after(rpc, thread, before, request_id, text, attachments,
                               strict=expected_queue_id is not None, deep_history=deep_history,
                               observe_absence=manual_observation and not archived)
    if candidate and (not archived or archived_in_store(rpc, thread)):
        turn_id, item_id = candidate
        return result('accepted', turnId=turn_id, **({'itemId': item_id} if attachments else {}))
    if queued_id is not None:
        return result('native_queued', queueId=queued_id)
    if report_absence and not archived and before is not None:
        if manual_observation:
            if not before['anchors'] or not queue_identities_complete:
                return result('unknown')
            return result('absent', threadId=thread, requestId=request_id, queueId=expected_queue_id)
        return result('absent', requestId=request_id, queueId=expected_queue_id)
    return result('unknown')


def withdrawal_capable(rpc):
    try:
        return callable(getattr(rpc, 'supports_withdrawal', None)) and rpc.supports_withdrawal() is True
    except (OSError, TypeError, ValueError, subprocess.SubprocessError):
        return False


def withdraw(rpc, thread, request_id, queue_id, text, before, attachments):
    if not withdrawal_capable(rpc):
        return result('not_dispatched', code='unsupported')
    # Require a complete unique correlated native item, not just a caller's
    # knowledge of a queue UUID. An original user item wins over deletion.
    baseline_keys(before)
    observed = check(rpc, thread, request_id, text, before, attachments, expected_queue_id=queue_id)
    if observed['state'] == 'accepted':
        return observed
    if observed.get('queueId') != queue_id or observed['state'] != 'native_queued':
        return result('not_dispatched', code='queue_unverified')
    if attachments and not attachment_files_current(attachments):
        return result('not_dispatched', code='queue_unverified')
    try:
        reply = rpc.call('thread/queue/delete', {'threadId': thread, 'queuedSubmissionId': queue_id})
    except RpcError as e:
        return result('not_dispatched', code='unsupported') if e.code == -32601 else result('unknown')
    except (OSError, ValueError, TypeError, Unavailable, subprocess.SubprocessError):
        return result('unknown')
    if not isinstance(reply, dict) or set(reply) != {'deleted'} or type(reply['deleted']) is not bool:
        return result('unknown')
    if reply['deleted']:
        return result('withdrawn', requestId=request_id, queueId=queue_id)
    # Codex returned false. A later exact user echo can disambiguate this race.
    return result('not_removed', code='not_found')


def execute(data, connect=OfficialQueue):
    if not isinstance(data, dict) or set(data) - {'operation', 'codexHome', 'threadId', 'requestId', 'text', 'baseline', 'attachments', 'queueId', 'inspectWithdrawal', 'historyDepth'}:
        return result('rejected')
    operation, thread = data.get('operation'), data.get('threadId')
    if (operation not in ('probe', 'baseline', 'add', 'check', 'withdraw', 'withdraw-check') or ('baseline' in data and operation not in ('check', 'withdraw', 'withdraw-check')) or not valid_thread_id(thread)
            or ('queueId' in data and operation not in ('withdraw', 'withdraw-check') and not
                (operation == 'check' and data.get('historyDepth') == 'deep' and valid_thread_id(data['queueId']) and
                 'baseline' in data and not data.get('attachments'))) or
            ('historyDepth' in data and (operation != 'check' or data['historyDepth'] != 'deep')) or
            ('inspectWithdrawal' in data and (operation != 'probe' or type(data['inspectWithdrawal']) is not bool)) or
            (operation in ('withdraw', 'withdraw-check') and (not valid_thread_id(data.get('queueId')) or 'baseline' not in data)) or
            not isinstance(data.get('codexHome'), str) or not Path(data['codexHome']).is_absolute()):
        return result('rejected')
    request_id, text = data.get('requestId'), data.get('text')
    attachments = data.get('attachments', [])
    if (not valid_attachments(attachments) or any(not valid_thread_id(a['id']) for a in attachments) or
            'attachments' in data and operation not in ('add', 'check', 'withdraw', 'withdraw-check') or
            sum(a['size'] for a in attachments if a['kind'] == 'image') > MAX_ATTACHMENT_BYTES):
        return result('unknown' if operation == 'check' else 'rejected')
    if operation in ('check', 'add', 'withdraw', 'withdraw-check') and (not valid_thread_id(request_id) or not isinstance(text, str)
                                  or not text.strip() and not attachments or len(text) > 16000):
        return result('rejected')
    uncertain = operation in ('check', 'withdraw-check')
    try:
        with connect(Path(data['codexHome']).resolve(strict=True)) as rpc:
            if operation == 'withdraw-check':
                baseline_keys(data['baseline'])
                return check(rpc, thread, request_id, text, data['baseline'], attachments,
                             expected_queue_id=data['queueId'], report_absence=True)
            if operation == 'withdraw':
                try:
                    return withdraw(rpc, thread, request_id, data['queueId'], text, data['baseline'], attachments)
                except (OSError, ValueError, KeyError, TypeError, Unavailable, subprocess.SubprocessError, RpcError):
                    # withdraw() handles uncertain errors after it enters the delete call.
                    return result('not_dispatched', code='queue_unverified')
            if operation == 'check':
                return check(rpc, thread, request_id, text, data.get('baseline'), attachments,
                             expected_queue_id=data.get('queueId'), report_absence='queueId' in data,
                             deep_history=data.get('historyDepth') == 'deep')
            if operation == 'baseline':
                return result('available', baseline=baseline(rpc, thread))
            if operation == 'probe':
                page = rpc.call('thread/queue/list', {'threadId': thread, 'limit': 1})
                if (isinstance(page.get('data'), list) and len(page['data']) <= 1 and 'nextCursor' in page and
                        (page['nextCursor'] is None or isinstance(page['nextCursor'], str))):
                    return result('available', **({'canWithdrawOwnQueued': True} if data.get('inspectWithdrawal') and withdrawal_capable(rpc) else {}))
                return result('unavailable')
            if attachments and not attachment_files_current(attachments):
                return result('rejected')
            uncertain = True
            reply = rpc.call('thread/queue/add', {'threadId': thread, 'clientUserMessageId': request_id,
                                                  'input': submission_input(text, attachments)})
            item = reply.get('queuedSubmission')
            if matches_queue(item, request_id, text, attachments):
                return result('native_queued', queueId=item['id'])
    except RpcError as error:
        # Parameter/validation and unsupported-method errors precede enqueue.
        # Internal errors can be reported after storage has accepted the item.
        if operation == 'add' and uncertain and error.code in (-32601, -32602, -32600):
            return result('rejected')
    except (OSError, ValueError, KeyError, TypeError, AttributeError, Unavailable, subprocess.SubprocessError):
        pass
    return result('unknown' if uncertain else 'unavailable')


def serve_worker(connect=OfficialQueue, idle_timeout=45.0):
    """Handle sequential JSONL queue requests over one verified app-server session.

    Re-checks binary identity, SQLite inode and managed-socket absence before
    each call, resets the per-request deadline, drops the session on any
    transport error, and exits cleanly once idle.
    """
    session = None
    session_home = None
    fd = sys.stdin.fileno()
    buf = bytearray()

    def drop_session():
        nonlocal session, session_home
        if session is not None:
            try:
                session.close()
            finally:
                session = None
                session_home = None

    class BorrowedSession:
        def __init__(self, home):
            self.home = home
            self.healthy = True

        def __enter__(self):
            nonlocal session, session_home
            if session is None or session_home != self.home or not session.is_reusable(self.home):
                drop_session()
                created = connect(self.home)
                created.__enter__()
                session = created
                session_home = self.home
            session.begin_request(10)
            return session

        def __exit__(self, exc_type, exc, tb):
            # Preserve clean frame boundaries: tear down on any unexpected
            # transport/process error, tainted session, or buffered unread bytes;
            # typed RPC refusals leave stdio framed only when untainted and empty.
            if exc_type not in (None, RpcError) or session is None or session.tainted or session.buffer:
                drop_session()
            return False

    try:
        while True:
            while b'\n' not in buf:
                if len(buf) > 256 * 1024:
                    sys.stdout.write(json.dumps(result('rejected')) + '\n')
                    sys.stdout.flush()
                    return
                ready = select.select([fd], [], [], idle_timeout)[0]
                if not ready:
                    return
                chunk = os.read(fd, 64 * 1024)
                if not chunk:
                    return
                buf.extend(chunk)
            line, _, rest = buf.partition(b'\n')
            buf = bytearray(rest)
            if not line.strip():
                continue
            if len(line) > 256 * 1024:
                response = result('rejected')
            else:
                try:
                    response = execute(json.loads(line), connect=BorrowedSession)
                except (ValueError, RecursionError):
                    response = result('rejected')
            sys.stdout.write(json.dumps(response) + '\n')
            sys.stdout.flush()
    finally:
        drop_session()


if __name__ == '__main__':
    if '--worker' in sys.argv[1:]:
        def _handle_sigterm(_signum, _frame):
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            raise SystemExit(0)
        signal.signal(signal.SIGTERM, _handle_sigterm)
        raw_idle = os.environ.get('POCKET_QUEUE_WORKER_IDLE_SEC', '45')
        try:
            idle = max(1.0, min(300.0, float(raw_idle)))
        except ValueError:
            idle = 45.0
        serve_worker(idle_timeout=idle)
    else:
        try:
            payload = sys.stdin.buffer.read(256 * 1024 + 1)
            print(json.dumps(execute(json.loads(payload)) if len(payload) <= 256 * 1024 else result('rejected')))
        except (ValueError, RecursionError):
            print(json.dumps(result('rejected')))
