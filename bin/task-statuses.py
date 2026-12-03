"""Bounded, read-only status observations from the original desktop owner."""
from datetime import datetime
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import stat
import subprocess
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from bundled_cli import bundled_cli, desktop_app
from turn_failure import latest_turn_id
_spec = importlib.util.spec_from_file_location("pocket_status_bridge", Path(__file__).with_name("desktop-bridge.py"))
_bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bridge)
CONFIG = _bridge.CONFIG

MAX_INPUT_BYTES = 256 * 1024
MAX_IDS = 10000
MAX_CANDIDATES = 32
MAX_PRIORITY_IDS = 32
RESERVED_ORDINARY_CANDIDATES = 16
THREAD_ID_PATTERN = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", re.IGNORECASE)
TAIL_BYTES = 256 * 1024
EVENT_TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})")
VISIBLE_ITEMS = {"AgentMessage", "CommandExecution", "FileChange", "McpToolCall", "DynamicToolCall",
                 "WebSearch", "CollabAgentToolCall", "SubAgentActivity"}
WAIT_REQUESTS = {"request_user_input", "exec_approval_request", "apply_patch_approval_request",
                 "request_permissions", "elicitation_request"}
TOTAL_SECONDS = 4.7
PROBE_SECONDS = 1.15


class StatusCancelled(BaseException):
    """Cancellation must cross per-candidate error recovery without retrying."""


def now_ms():
    return int(time.time() * 1000)


def remaining(deadline):
    value = deadline - time.monotonic()
    if value <= 0:
        raise TimeoutError("status_budget_exhausted")
    return value


def verify_app():
    bundle = desktop_app(CONFIG["appPath"])
    app, info = bundle["path"], bundle["info"]
    return {"binary": str(bundled_cli(app)["executable"]),
            "main": str((app / "Contents/MacOS" / info["CFBundleExecutable"]).resolve())}


def app_process_ids(text, app):
    processes = {}
    for line in text.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            processes[int(parts[0])] = (int(parts[1]), parts[2])
    result = set()
    for pid, (parent, command) in processes.items():
        if command != app["binary"]:
            continue
        seen = {pid}
        for _ in range(8):
            if parent in seen or parent not in processes:
                break
            seen.add(parent)
            parent, ancestor = processes[parent]
            if ancestor == app["main"]:
                result.add(pid)
                break
    return result


def writable_rollouts(text, pids):
    paths, pid, access = set(), None, None
    for line in text.splitlines():
        if line.startswith("p"):
            pid = int(line[1:]) if line[1:].isdigit() else None
            access = None
        elif line.startswith("f"):
            access = None
        elif line.startswith("a"):
            access = line[1:]
        elif line.startswith("n") and pid in pids and access in ("w", "u"):
            paths.add(line[1:])
    return paths


def discover_candidates(home, allowed, deadline, app):
    processes = subprocess.run(["/bin/ps", "-ww", "-axo", "pid=,ppid=,comm="],
                               capture_output=True, text=True, timeout=min(1.5, remaining(deadline)), check=True)
    pids = app_process_ids(processes.stdout, app)
    if not pids:
        return {"available": False, "candidates": []}
    opened = subprocess.run(["/usr/sbin/lsof", "-nP", "-a", "-p", ",".join(map(str, sorted(pids))), "-F", "pfan"],
                            capture_output=True, text=True, timeout=min(1.5, remaining(deadline)))
    if opened.returncode not in (0, 1) or opened.returncode == 1 and not opened.stdout.strip():
        raise RuntimeError("open_files_unavailable")
    paths = writable_rollouts(opened.stdout, pids)
    db = sqlite3.connect((home / "state_5.sqlite").as_uri() + "?mode=ro", uri=True,
                         timeout=min(0.2, remaining(deadline)))
    try:
        db.execute("PRAGMA query_only=ON")
        columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
        if not {"id", "rollout_path", "archived", "source", "thread_source", "agent_path"}.issubset(columns):
            raise ValueError("source_schema_changed")
        order = "updated_at_ms" if "updated_at_ms" in columns else "updated_at" if "updated_at" in columns else "id"
        rows = db.execute(f"SELECT id,rollout_path,thread_source,agent_path FROM threads "
                          f"WHERE archived=0 AND source IN ('vscode','cli','exec','app') ORDER BY {order} DESC")
        candidates = []
        for thread_id, value, source, agent_path in rows:
            if thread_id not in allowed or source == "subagent" or agent_path not in (None, "", "/root"):
                continue
            if not isinstance(value, str) or not value:
                continue
            path = Path(value)
            path = path if path.is_absolute() else home / path
            if str(path) not in paths:
                continue
            candidates.append({"threadId": thread_id, "path": str(path)})
        return {"available": True, "candidates": candidates}
    finally:
        db.close()


def event_ms(row, sampled):
    value = row.get("timestamp")
    if not isinstance(value, str) or not EVENT_TIMESTAMP.fullmatch(value):
        return None
    try:
        timestamp = int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
        return timestamp if 0 < timestamp <= sampled else None
    except (ValueError, OverflowError, OSError):
        return None


def item_activity_ms(row, payload, thread_id, sampled):
    # Compact, exact-turn counterpart of the history reader's visible activity projection.
    if payload.get("thread_id") != thread_id:
        return None
    item = payload.get("item")
    if not isinstance(item, dict) or item.get("type") not in VISIBLE_ITEMS:
        return None
    if item.get("phase") == "analysis" or item.get("channel") == "analysis":
        return None
    if item["type"] == "AgentMessage":
        phases = (None, "commentary", "final", "final_answer")
        content = item.get("content")
        if item.get("phase") not in phases or item.get("channel") not in phases or not isinstance(content, list) or not any(
                isinstance(part, dict) and part.get("type") == "Text" and isinstance(part.get("text"), str)
                and part["text"].strip() for part in content):
            return None
    recorded = event_ms(row, sampled)
    completed = payload.get("completed_at_ms")
    # A late persistence or replay must retain the actual item time.
    return completed if recorded and type(completed) is int and 0 < completed <= recorded else None


def question_ids(payload):
    try:
        body = json.loads(payload["arguments"]) if "arguments" in payload else payload
        ids = [question["id"] for question in body["questions"]]
        if ids and all(isinstance(value, str) and value for value in ids) and len(set(ids)) == len(ids):
            return frozenset(ids)
    except (TypeError, ValueError, KeyError):
        pass
    return None


def answered_questions(output, expected):
    if not isinstance(output, str):
        return False
    try:
        answers = json.loads(output)["answers"]
        return (isinstance(answers, dict) and set(answers) == expected and
                all(isinstance(item, dict) and isinstance(item.get("answers"), list) and item["answers"] and
                    all(isinstance(value, str) and value.strip() for value in item["answers"])
                    for item in answers.values()))
    except (TypeError, KeyError, ValueError):
        return False


def recorded_observation(text, thread_id=None):
    state, current, context, pending_new_input = "unknown", None, None, False
    sampled = now_ms()
    recent, retired, blocked = None, set(), False
    pending_questions = {}
    complete_tail = text.endswith("\n")
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            # A skipped record could be the start of a newer turn.
            return {"state": "unknown", "latestTurnId": None}
        if not isinstance(row, dict) or not isinstance(row.get("payload"), dict):
            continue
        payload, kind = row["payload"], row.get("type")
        if thread_id and (kind == "session_meta" and payload.get("id") != thread_id or
                          kind == "event_msg" and payload.get("thread_id", thread_id) != thread_id):
            return {"state": "unknown", "latestTurnId": None}
        if kind == "turn_context" and isinstance(payload.get("turn_id"), str):
            context = payload["turn_id"]
            if context != current:
                if current:
                    retired.add(current)
                pending_questions.clear()
                recent, blocked = None, context in retired
                current, state, pending_new_input = context, "unknown", False
        event = payload.get("type") if kind == "event_msg" else None
        user_message = event == "user_message" or kind == "response_item" and payload.get("role") == "user"
        meta = payload.get("internal_chat_message_metadata_passthrough")
        scoped_turn = payload.get("turn_id") or (meta.get("turn_id") if isinstance(meta, dict) else None)
        tool = payload.get("name")
        wait = tool.removeprefix("functions.") if kind == "response_item" and payload.get("type") == "function_call" and isinstance(tool, str) else event
        call_id = payload.get("call_id")
        if wait in WAIT_REQUESTS and not (wait == "request_user_input" and payload.get("isBlocking") is False):
            recent = None
            ids = question_ids(payload) if wait == "request_user_input" else None
            if (ids and current and scoped_turn == current and isinstance(call_id, str) and call_id.strip() and
                    pending_questions.get(call_id, ids) == ids):
                pending_questions[call_id] = ids
            else:
                blocked = True
        elif (pending_questions and kind == "response_item" and payload.get("type") == "function_call_output" and
              scoped_turn == current and isinstance(call_id, str) and call_id in pending_questions and
              answered_questions(payload.get("output"), pending_questions[call_id])):
            del pending_questions[call_id]
            recent = None
        if user_message:
            input_turn = scoped_turn
            scoped = isinstance(input_turn, str) and THREAD_ID_PATTERN.fullmatch(input_turn)
            if scoped and input_turn != current:
                if current:
                    retired.add(current)
                pending_questions.clear()
                current, recent, blocked = input_turn, None, input_turn in retired
                pending_new_input = blocked
            elif not scoped:
                recent, blocked = None, True
            pending_new_input = pending_new_input or state in ("ended", "failed") or current is None
            state = "unknown"
        elif kind == "compacted" or event == "context_compaction":
            recent = None
            pending_new_input = pending_new_input or state in ("ended", "failed")
            state = "unknown"
        elif event in ("task_started", "turn_started"):
            turn = payload.get("turn_id") or context
            if turn is not None and not isinstance(turn, str):
                return {"state": "unknown", "latestTurnId": None}
            if turn != current:
                pending_questions.clear()
                if current:
                    retired.add(current)
            started = event_ms(row, sampled) if thread_id and isinstance(payload.get("turn_id"), str) and THREAD_ID_PATTERN.fullmatch(turn) else None
            if started and "started_at" in payload:
                seconds = payload["started_at"]
                started = seconds * 1000 if type(seconds) is int and 0 < seconds * 1000 <= started else None
            if current != turn or recent is None:
                blocked = (blocked and current == turn or not isinstance(turn, str) or turn in retired or
                           bool(recent and started and started < recent))
                recent = None if blocked else started
            current, state, pending_new_input = turn, "unconfirmed", False
        elif event in ("task_complete", "turn_complete", "turn_aborted"):
            turn = payload.get("turn_id") or context
            if pending_new_input or not isinstance(turn, str) or not turn:
                recent, blocked = None, True
                continue
            if current and turn != current:
                retired.add(turn)
                continue
            recent, blocked = None, True
            retired.add(turn)
            current, state = turn, "failed" if event in ("task_complete", "turn_complete") and isinstance(payload.get("error"), dict) else "ended"
        elif thread_id and event == "item_completed" and not blocked and not pending_new_input and not pending_questions:
            turn = payload.get("turn_id")
            if isinstance(turn, str) and THREAD_ID_PATTERN.fullmatch(turn) and turn not in retired:
                occurred = item_activity_ms(row, payload, thread_id, sampled)
                if occurred is not None:
                    if current is None or turn == current:
                        current, recent = turn, max(occurred, recent or 0)
                    else:
                        # Different turns' items without a new context/start have ambiguous order.
                        recent, blocked = None, True
    return {"state": state, "latestTurnId": current if isinstance(current, str) and 0 < len(current) <= 128 else None,
            **({"recentActivityAt": recent} if recent and complete_tail and not pending_questions else {})}


def recorded_state(text):
    return recorded_observation(text)["state"]


def read_recorded_state(home, thread_id, value, *, observation=False):
    unknown = lambda: {"state": "unknown", "latestTurnId": None} if observation else "unknown"
    try:
        path = Path(value).resolve(strict=True)
        if not path.is_relative_to(home / "sessions"):
            return unknown()
        with path.open("rb") as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode):
                return unknown()
            header = json.loads(stream.readline(65537))
            if header.get("type") != "session_meta" or header.get("payload", {}).get("id") != thread_id:
                return unknown()
            offset = max(0, before.st_size - TAIL_BYTES)
            stream.seek(offset)
            text = stream.read(TAIL_BYTES)
            if offset:
                text = text.split(b"\n", 1)[1] if b"\n" in text else b""
            after = os.fstat(stream.fileno())
        attributes = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        if attributes(before) != attributes(after) or attributes(after) != attributes(path.stat()):
            return unknown()
        result = recorded_observation(text.decode("utf8", errors="strict"), thread_id)
        return result if observation else result["state"]
    except (OSError, ValueError, TypeError, AttributeError):
        return unknown()


def native_status(state):
    runtime = state.get("threadRuntimeStatus")
    if not isinstance(runtime, dict):
        return "unknown"
    if runtime.get("type") in ("idle", "systemError"):
        try:
            turns = _bridge.ordered_turns(state)
            if latest_turn_id(turns) and turns[-1].get("status") == "failed":
                return "failed"
        except (ValueError, RuntimeError):
            pass
        return "idle" if runtime.get("type") == "idle" else "unknown"
    if runtime.get("type") != "active" or state.get("resumeState") != "resumed":
        return "unknown"
    flags = runtime.get("activeFlags", [])
    if not isinstance(flags, list) or any(not isinstance(flag, str) for flag in flags):
        return "unknown"
    if "waitingOnApproval" in flags:
        return "waiting_approval"
    if "waitingOnUserInput" in flags:
        return "waiting_input"
    try:
        turns = _bridge.ordered_turns(state)
        latest = turns[-1] if turns else None
        local = state.get("turns", [])
        local = local[-1] if isinstance(local, list) and local else None
        local_retry = state.get("turnHistory") is not None and isinstance(local, dict) and local.get("status") == "inProgress" and \
            isinstance(local.get("turnId"), str) and bool(local.get("turnId")) and local.get("turnId") != latest_turn_id(turns)
        if latest_turn_id(turns) and latest.get("status") == "failed" and not local_retry:
            return "failed"
    except (ValueError, RuntimeError, TypeError):
        pass
    return "running"


def native_observation(state):
    result = {"status": native_status(state), "statusSource": "desktop"}
    try:
        turn_id = latest_turn_id(_bridge.ordered_turns(state))
        if turn_id is not None:
            result["latestTurnId"] = turn_id
    except (ValueError, RuntimeError):
        pass
    return result


def select_candidates(discovered, allowed, priority_ids, rotation):
    candidates = {}
    for candidate in discovered:
        thread_id = candidate["threadId"]
        if thread_id in allowed and thread_id not in candidates:
            candidates[thread_id] = candidate
    priority = [candidates[thread_id] for thread_id in priority_ids if thread_id in candidates]
    priority_set = set(priority_ids)
    ordinary = [candidate for thread_id, candidate in candidates.items() if thread_id not in priority_set]
    # Alternating the first probe tier must advance each tier once per pair.
    # Advancing on every round would visit only even/odd entries under a budget
    # that allows just one probe. With a single tier, every round advances it.
    offset = rotation // 2 if priority and ordinary else rotation

    def rotate(values):
        start = offset % len(values) if values else 0
        return values[start:] + values[:start]

    # Reserve ordinary coverage without dropping known hot states when there
    # are too few ordinary owners to fill that reservation.
    priority_limit = MAX_CANDIDATES - min(RESERVED_ORDINARY_CANDIDATES, len(ordinary))
    priority = rotate(priority)[:priority_limit]
    ordinary = rotate(ordinary)[:MAX_CANDIDATES - len(priority)]
    return priority + ordinary


def probe_order(pending, priority_ids, rotation):
    priority_set = set(priority_ids)
    priority = [item for item in pending if item[0]["threadId"] in priority_set]
    ordinary = [item for item in pending if item[0]["threadId"] not in priority_set]
    groups = (priority, ordinary) if rotation % 2 == 0 else (ordinary, priority)
    # Preserve ordinary probes even when several hot owners consume their full
    # per-owner timeout. The entire batch still has the same total deadline.
    for index in range(max(len(priority), len(ordinary))):
        for group in groups:
            if index < len(group):
                yield group[index]


class TaskStatusIPC(_bridge.NavigatorIPC):
    def __init__(self, path, deadline):
        self.deadline = deadline
        try:
            super().__init__(path)
            self.owner_lookup_timeout = min(0.8, remaining(deadline))
        except BaseException:
            if hasattr(self, "socket"):
                self.socket.close()
            raise

    def exact(self, size):
        result = bytearray()
        while len(result) < size:
            timeout = remaining(self.deadline)
            owner_deadline = getattr(self, "_owner_deadline", None)
            if owner_deadline is not None:
                timeout = min(timeout, remaining(owner_deadline))
            self.socket.settimeout(timeout)
            chunk = self.socket.recv(size - len(result))
            if not chunk:
                raise EOFError("app_disconnected")
            result.extend(chunk)
        return result

    def status(self, thread_id):
        response = self.request("thread-owner-discovery", {"hostId": "local", "conversationId": thread_id}, 1)
        owner = response.get("handledByClientId")
        if not isinstance(owner, str) or not owner:
            raise ValueError("missing_owner")
        try:
            # A cancellation can arrive as soon as the subscription is sent,
            # before set_following returns. Cover that window with cleanup too.
            self.set_following(thread_id, owner, True)
            while True:
                remaining(self.deadline)
                message = self.receive()
                # NavigatorIPC retains full snapshots for history. This helper does not.
                self.snapshots.clear()
                params = message.get("params", {})
                if message.get("method") == "client-status-changed" and params.get("clientId") == owner and params.get("status") == "disconnected":
                    raise EOFError("owner_disconnected")
                if message.get("type") != "broadcast" or message.get("method") != "thread-stream-state-changed":
                    continue
                if message.get("sourceClientId") != owner:
                    continue
                if params.get("hostId") != "local" or params.get("conversationId") != thread_id:
                    continue
                change = params.get("change", {})
                if change.get("type") != "snapshot":
                    continue
                state = change.get("conversationState")
                if not isinstance(state, dict) or state.get("id") != thread_id or state.get("hostId") != "local":
                    raise ValueError("snapshot_identity_mismatch")
                remaining(self.deadline)
                return native_observation(state)
        finally:
            # Detach even after a read timeout; never keep an idle writer alive.
            try:
                self.socket.settimeout(0.05)
                self.set_following(thread_id, owner, False)
            except (OSError, TimeoutError):
                # Closing the connection also releases following. Cleanup must
                # not replace an in-flight cancellation with a recoverable error.
                pass
            finally:
                self.following.pop(thread_id, None)


def execute(data, *, discover=discover_candidates, verify=verify_app, client_factory=TaskStatusIPC,
            budget_seconds=TOTAL_SECONDS):
    result = {"available": False, "checkedAt": now_ms(), "states": [],
              "scannedCandidates": 0, "checkedCandidates": 0}
    deadline = time.monotonic() + budget_seconds
    try:
        if not isinstance(data, dict) or set(data) - {"codexHome", "threadIds", "excludedThreadIds", "priorityThreadIds", "rotation"}:
            return result
        ids, excluded = data.get("threadIds"), data.get("excludedThreadIds", [])
        valid_ids = lambda values: isinstance(values, list) and len(values) <= MAX_IDS and all(
            isinstance(value, str) and 0 < len(value) <= 128 for value in values)
        if not valid_ids(ids) or not valid_ids(excluded) or not isinstance(data.get("codexHome"), str):
            return result
        priority_ids, rotation = data.get("priorityThreadIds", []), data.get("rotation", 0)
        if (not isinstance(priority_ids, list) or len(priority_ids) > MAX_PRIORITY_IDS or
                any(not isinstance(value, str) or not THREAD_ID_PATTERN.fullmatch(value) for value in priority_ids) or
                type(rotation) is not int or not 0 <= rotation < 2147483648):
            return result
        priority_ids = list(dict.fromkeys(value.lower() for value in priority_ids))
        home = Path(data["codexHome"])
        if not home.is_absolute():
            return result
        home = home.resolve(strict=True)
        app = verify()
        allowed = set(ids) - set(excluded)
        if not allowed:
            result["available"] = True
            return result
        discovery = discover(home, allowed, deadline, app)
        if not discovery["available"]:
            return result
        result["available"] = True
        candidates = select_candidates(discovery["candidates"], allowed, priority_ids, rotation)
        result["scannedCandidates"] = len(candidates)
        result["states"] = [{"threadId": row["threadId"], "status": "unknown", "checkedAt": now_ms()} for row in candidates]
        pending, failed_refinements = [], []
        for candidate, observation in zip(candidates, result["states"]):
            if deadline - time.monotonic() <= 0.08:
                break
            recorded = read_recorded_state(home, candidate["threadId"], candidate["path"], observation=True)
            if recorded["state"] in ("ended", "failed"):
                observation.update(status="failed" if recorded["state"] == "failed" else "idle", checkedAt=now_ms(), statusSource="rollout")
                if recorded["latestTurnId"] is not None:
                    observation["latestTurnId"] = recorded["latestTurnId"]
                # A failed durable turn remains visible without an owner. A
                # read-only refinement can observe a newer active retry first.
                if recorded["state"] == "failed":
                    failed_refinements.append((candidate, observation))
            else:
                if recorded.get("recentActivityAt"):
                    observation.update(statusSource="rollout", latestTurnId=recorded["latestTurnId"],
                                       recentActivityAt=recorded["recentActivityAt"])
                pending.append((candidate, observation))
        # Cheap terminal evidence must not wait behind a slow owner lookup.
        for candidate, observation in [*probe_order(pending, priority_ids, rotation), *probe_order(failed_refinements, priority_ids, rotation)]:
            if deadline - time.monotonic() <= 0.08:
                break
            result["checkedCandidates"] += 1
            try:
                with client_factory(home / "ipc/ipc.sock", min(deadline, time.monotonic() + PROBE_SECONDS)) as client:
                    status = client.status(candidate["threadId"])
                # Injected legacy adapters may still return only the status.
                if observation["status"] == "failed" and (status.get("status") if isinstance(status, dict) else status) == "unknown":
                    continue
                if observation.pop("recentActivityAt", None) is not None:
                    observation.pop("latestTurnId", None)
                    observation.pop("statusSource", None)
                if isinstance(status, dict):
                    observation.update(status=status.get("status", "unknown"), checkedAt=now_ms())
                    turn_id = status.get("latestTurnId")
                    if isinstance(turn_id, str) and 0 < len(turn_id) <= 128:
                        observation["latestTurnId"] = turn_id
                    if status.get("statusSource") == "desktop":
                        observation["statusSource"] = "desktop"
                else:
                    observation.update(status=status, checkedAt=now_ms(), statusSource="desktop")
            except Exception as error:
                if str(error) == "owner_disconnected" and observation.pop("recentActivityAt", None) is not None:
                    observation.pop("statusSource", None)
                    observation.pop("latestTurnId", None)
                observation["checkedAt"] = now_ms()
        return result
    except StatusCancelled:
        result["available"] = False
        for observation in result["states"]:
            observation.update(status="unknown", checkedAt=now_ms())
        return result
    except Exception:
        return result
    finally:
        result["checkedAt"] = now_ms()


def interrupted(*_):
    raise StatusCancelled("status_observation_cancelled")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGALRM, interrupted)
    signal.setitimer(signal.ITIMER_REAL, 5.0)
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        result = execute(json.loads(raw)) if len(raw) <= MAX_INPUT_BYTES else execute(None)
    except (StatusCancelled, Exception):
        result = execute(None)
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
    print(json.dumps(result, separators=(",", ":")))
