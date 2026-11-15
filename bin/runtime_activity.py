"""Display-only activity metadata from the validated latest desktop turn.

Tool completion means the call returned, not that the user's task succeeded.
An in-progress call may still be waiting or stalled. Never copy its body,
command, arguments, output, settings, or reasoning into this projection.
"""
import math
import re
import shlex

_controls = re.compile(r"[\x00-\x1f\x7f]")
_event_types = frozenset({"agentMessage", "reasoning", "commandExecution", "mcpToolCall",
                          "fileChange", "collabAgentToolCall", "subAgentActivity", "contextCompaction"})
_operation_types = {"commandExecution": "command", "mcpToolCall": "tool", "fileChange": "file",
                    "collabAgentToolCall": "delegation"}
_action_types = frozenset({"commandExecution", "mcpToolCall", "fileChange", "collabAgentToolCall", "subAgentActivity"})
_shell_syntax = re.compile(r"[;&|<>`$(){}\\*?\[\]#]")
_tool_labels = {"search": "search", "web_search": "search", "file_search": "search",
                "read_file": "read", "read_resource": "read", "get_file": "read",
                "get_status": "check", "check_status": "check", "status": "check",
                "build": "build", "build_project": "build", "test": "test", "run_tests": "test",
                "render": "render", "render_image": "render", "render_pdf": "render"}
_known_shells = frozenset({"sh", "bash", "zsh", "/bin/sh", "/bin/bash", "/bin/zsh",
                          "/usr/bin/sh", "/usr/bin/bash", "/usr/bin/zsh"})
_git_mutating_options = {
    "commit": frozenset({"-m", "--message", "-n", "--no-verify", "-a", "--all", "--amend"}),
    "push": frozenset({"-f", "--force", "-u", "--set-upstream", "--tags", "--all", "--force-with-lease",
                       "-q", "--quiet", "-v", "--verbose"}),
}


def command_label(value, _unwrap_shell=True):
    """Classify one simple command; never return its words or inspect files."""
    if (not isinstance(value, str) or len(value) > 4096 or _controls.search(value)
            or _shell_syntax.search(value)):
        return "command"
    try:
        words = shlex.split(value)
    except ValueError:
        return "command"
    if not words or len(words) > 64:
        return "command"
    executable, args = words[0].rsplit("/", 1)[-1], words[1:]
    if any(arg in ("-h", "--help", "--version", "--dry-run")
           or arg.startswith(("--help=", "--version=", "--dry-run=")) for arg in args):
        return "command"
    if _unwrap_shell and words[0] in _known_shells:
        # Parse one literal command body, never evaluate the shell. The inner
        # parser applies the same syntax limits and cannot unwrap again.
        return command_label(args[1], _unwrap_shell=False) if len(args) == 2 and args[0] in ("-c", "-lc") else "command"
    if executable in ("npm", "pnpm", "yarn", "bun"):
        if args[:1] in (["install"], ["ci"]):
            return "install"
        if args[:1] == ["test"] or args[:2] in (["run", "test"], ["run", "test:unit"], ["run", "test:browser"]):
            return "test"
        if args[:2] == ["run", "build"]:
            return "build"
    if executable in ("node", "nodejs") and args[:1] == ["--test"]:
        return "test"
    if executable in ("cat", "head", "tail"):
        return "read"
    if executable in ("rg", "grep"):
        return "search"
    if executable in ("ps", "pgrep"):
        return "check"
    if executable == "git" and args:
        if args[0] in _git_mutating_options:
            # Unknown options stay generic, including preview abbreviations
            # and push's short -n clusters. Commit's -n means no-verify.
            allowed = _git_mutating_options[args[0]]
            if any(arg.startswith("--dry") or arg.startswith("-") and arg not in allowed for arg in args[1:]):
                return "command"
        return {"status": "git-status", "diff": "git-status", "log": "git-status",
                "commit": "git-commit", "push": "git-publish"}.get(args[0], "command")
    return "command"


def tool_label(value):
    return _tool_labels.get(value, "tool") if identifier(value) else "tool"


def identifier(value):
    return (isinstance(value, str) and 0 < len(value) <= 128 and value.strip() == value
            and not _controls.search(value))


def timestamp(value, observed_at, start=None):
    if type(value) not in (int, float) or not 0 <= value <= observed_at or not math.isfinite(value):
        return None
    if start is not None and value < start:
        return None
    return value


def mapped(turn, name, item_id):
    values = turn.get(name)
    return values.get(item_id) if isinstance(values, dict) and identifier(item_id) else None


def runtime_activity(turn, observed_at):
    if (not isinstance(turn, dict) or not identifier(turn.get("turnId"))
            or turn.get("status") not in ("inProgress", "completed", "failed", "interrupted")
            or type(observed_at) not in (int, float) or observed_at < 0):
        return None
    try:
        if not math.isfinite(observed_at):
            return None
    except OverflowError:
        return None
    start = timestamp(turn.get("turnStartedAtMs"), observed_at)
    result = {"turnId": turn["turnId"], "lastEventAt": start, "lastMessageAt": None,
              "lastActionAt": None, "activeOperation": None}
    completed = turn.get("completedItemIds")
    # Native snapshots use ID-to-boolean maps; only true confirms a returned
    # call. Retain legacy lists without turning either form into event timing.
    if isinstance(completed, dict):
        completed = {key for key, value in completed.items() if identifier(key) and value is True}
    elif isinstance(completed, list):
        completed = {value for value in completed if identifier(value)}
    else:
        completed = set()
    items = turn.get("items")
    if not isinstance(items, list):
        return result
    selected_at, latest_action_key = -1, (-1, 0, -1)
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        kind, item_id = item.get("type"), item.get("id")
        if not isinstance(kind, str) or kind not in _event_types:
            continue
        started = timestamp(item.get("startedAtMs"), observed_at, start)
        ended = timestamp(item.get("completedAtMs"), observed_at, start)
        starts, ends = [started], [ended]
        if kind == "agentMessage":
            starts.append(timestamp(mapped(turn, "aeonAssistantMessageStartedAtMsById", item_id), observed_at, start))
            ends.append(timestamp(mapped(turn, "agentMessageCompletedAtMsById", item_id), observed_at, start))
        elif kind == "commandExecution":
            starts.append(timestamp(mapped(turn, "commandExecutionStartedAtMsById", item_id), observed_at, start))
        valid_starts = [value for value in starts if value is not None]
        valid_ends = [value for value in ends if value is not None]
        times = [value for value in starts + ends if value is not None]
        if times:
            result["lastEventAt"] = max(times + ([result["lastEventAt"]] if result["lastEventAt"] is not None else []))
            visible_message = kind == "agentMessage" and item.get("phase") != "analysis" and isinstance(item.get("text"), str) and bool(item["text"].strip())
            if visible_message:
                result["lastMessageAt"] = max(times + ([result["lastMessageAt"]] if result["lastMessageAt"] is not None else []))
            # Thought/analysis/compaction timestamps remain compatible events,
            # but cannot renew an action age or prove productive execution.
            if visible_message or kind in _action_types:
                result["lastActionAt"] = max(times + ([result["lastActionAt"]] if result["lastActionAt"] is not None else []))
            if identifier(item_id) and (visible_message or kind in _action_types):
                action_kind = "message" if visible_message else _operation_types.get(kind, "delegation")
                label = (command_label(item.get("command")) if kind == "commandExecution"
                         else tool_label(item.get("tool")) if kind == "mcpToolCall" else action_kind)
                events = []
                if visible_message:
                    events.append({"kind": action_kind, "state": "updated", "at": max(times),
                                   "label": label, "messageId": item_id})
                elif kind == "subAgentActivity":
                    events.append({"kind": action_kind, "state": "updated", "at": max(times), "label": label})
                else:
                    if valid_starts:
                        events.append({"kind": action_kind, "state": "started", "at": max(valid_starts), "label": label})
                    if valid_ends:
                        status = item.get("status")
                        end_state = "failed" if status == "failed" else "updated" if status in ("declined", "interrupted") else "completed"
                        events.append({"kind": action_kind, "state": end_state,
                                       "at": max(valid_ends), "label": label})
                # Equal-time visible updates win, then returns, then starts;
                # equal-priority ties retain the native order. No poll/turn clock
                # or completion flag supplies an event's time or raw body.
                for event in events:
                    priority = 3 if action_kind == "message" else 2 if event["state"] in ("completed", "failed") else 1
                    key = (event["at"], priority, index)
                    if key >= latest_action_key:
                        result["latestAction"], latest_action_key = event, key
        operation = _operation_types.get(kind)
        # Require a real start time for a call-level label. Legacy snapshots
        # without timing still retain the turn's independent runtime state.
        if (operation is not None and turn["status"] == "inProgress" and item.get("status") == "inProgress"
                and identifier(item_id) and item_id not in completed and valid_starts
                and item.get("completed") is not True and item.get("completedAtMs") is None):
            candidate_at = max(valid_starts)
            if candidate_at >= selected_at:
                result["activeOperation"] = {"kind": operation, "startedAt": candidate_at}
                selected_at = candidate_at
    return result
