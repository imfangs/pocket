# Pocket compatibility (Alpha)

Pocket's current target is **macOS and one trusted owner using their own Mac and phone**. The web stack is portable, but live controls depend on the signed Codex desktop app and its original conversation owner. Linux/Windows desktop control, multi-tenant hosting and a fully containerized Codex desktop are not supported targets.

This is a support and evidence boundary for experimental source. An unverified installation can be tried and its results reported; publishing Alpha source does not require pretending every environment has passed native or physical-phone acceptance.

## Environment contract

| Layer | Declared contract | Evidence and limits |
| --- | --- | --- |
| Node.js | **26.x**, including built-in SQLite | Required by the Pocket startup CLI; other major versions are not supported |
| Python | **3.11+**, standard library | Uses `tomllib`; current development checks use Python 3.14; interpreter paths are machine-owned |
| Desktop | Official signed Codex desktop, distributed as Codex.app or ChatGPT.app. Set a private `appPath` for a custom location. | Opening a thread requires the official bundle identity and thread links. Live control also requires a connection to the original executor. |
| Source | `state_5.sqlite` thread metadata and the built-in Pinned section, with legacy pin metadata for earlier versions | The catalog and the installation check use the same read-only pin lookup |
| Architecture | Apple Silicon is the current native evidence base | Intel needs independent native verification |
| Browser | Current Chromium and WebKit; responsive PWA | Synthetic interaction/layout evidence; actual mobile browser and PWA behavior require device checks |
| Remote access | Your trusted same-origin HTTPS proxy or private network entry | Host/Origin/CSRF/authentication must pass on the actual route; local doctor does not test that route |

Keep macOS logged in and the Mac online. Codex login and model access belong to your account; Pocket supplies neither. Source and bridge configuration details are in [SELF_HOSTING.md](SELF_HOSTING.md) and [中文指南](SELF_HOSTING.zh-CN.md).

## Desktop versions and capabilities

The bundled CLI behavior list in `bin/bundled_cli.py` currently records `0.153.4`, `0.162.0-alpha.17.2`, `0.163.0-alpha.10.2` and `0.164.0-alpha.11.1`. This records tested CLI contracts, not a guarantee that every RPC or phone workflow works on every desktop build.

A working but unverified CLI version produces a warning; version-list membership alone does not block it. Actual App identity, compatibility, owner, request identity and result checks still govern controls. Missing source or schema incompatibility yields diagnostics, not a database rewrite or a replacement agent taking over the conversation.

Bridge helper snapshots carry provenance and SHA-256 hashes under `vendor/codex-bridge/`. After a Codex upgrade, check the actual protocol and relevant installed-desktop suites in addition to fixtures. A green synthetic CI run cannot certify a new desktop build.

Pocket checks saved history, the Codex message queue and the connection to the original executor separately. On a Mac with a compatible queue, ordinary Send can deliver to the original conversation even when its live status is unavailable. A busy conversation normally takes the next message after its current turn finishes. Interrupting that turn, steering it immediately or answering a live approval requires access to its executor.

If a turn needs immediate attention and Pocket shows only queued delivery, you can return to the original Mac. If you have paired that Mac with ChatGPT on your iPhone, you can also open Codex in ChatGPT and choose the same computer and conversation. Pairing and available controls follow the official client's setup. [Codex mobile access](https://learn.chatgpt.com/docs/remote-connections#set-up-mobile-access)

Pocket reports an unavailable desktop connection and preserves the original requests. It does not replace the executor, redirect an existing conversation to another socket, or silently substitute a control interface with different prompt, permission or receipt semantics. Compatibility is determined by the actual capability and identity checks rather than desktop version-list membership.

## Known product limits

Pocket reads project assignments and native unread hints from the desktop’s current settings database when present. Earlier installations use their JSON settings file. Clearing an assignment in the current store takes precedence over an older export. Where the desktop has no explicit assignment, Pocket can use the project recorded on the native thread. Some managed worktrees appear unassigned in the desktop sidebar even though the native thread still names a project.

**Pinned** shows the selected Mac’s active Codex pins. If you hide some of those chats in Pocket, the sidebar counts the visible ones and the Pinned view reports how many are hidden. You can find them in **Hidden**.

When the live connection is unavailable, Pocket can show an asynchronous question and its options from the saved Codex conversation, including on earlier history pages. A submitted answer appears at its original place in the conversation. Answering requires a current request from the original desktop.

When Pocket can identify the official desktop writing the conversation, a turn start or an eligible activity recorded in the past three minutes can put it in the Running filter with a recent-activity label. The filter distinguishes those conversations from ones the desktop directly confirms. After three minutes without new activity, Pocket shows the last recorded time. It uses the event time even when the phone refreshes. A recorded completion, failure or interruption is displayed with its original time. Live controls still require a connection to the executor.

With notifications enabled, Pocket can use a recorded completion or failure for a watched conversation. When a user sends through the official queue and immediately closes Pocket, the Mac can match the original request to its Codex turn before notifying. If a receipt or the matching end of that turn is missing, delivery can remain unconfirmed. The bounded history window and notification expiry apply. Push service acceptance and the alert appearing on a physical phone require separate verification.

While composing, **Steer this turn** targets the turn shown on the phone. If the desktop has already moved on, Pocket preserves the input. **Check and send** checks whether the original session can accept the message now and otherwise queues it.

On a Mac with the official Codex queue enabled, **Queue** and the first message of a newly created conversation can reach the original desktop when its live control connection is unavailable. A Mac advertising attachment support also accepts files and images uploaded to that conversation. After Codex acknowledges the enqueue, Pocket can ask the official app to open the chat. An older queue-only Mac may need the chat opened manually. A busy chat can wait until its current turn ends. Live steering, stopping and approvals each require their own working control channel.

On a Mac that supports withdrawal, a Pocket message still waiting in the Codex queue offers **Withdraw**. Pocket keeps a separate receipt for the withdrawal. When the original conversation has already received the message, Pocket shows that outcome and preserves its turn. An uncertain withdrawal can be checked again with its original operation ID. A confirmed withdrawal releases that submission’s attachment claims and preserves the uploaded originals.

The native attachment route accepts up to 16 registered uploads, up to 20 MiB per file, with a combined limit of 20 MiB for images after conversion. Ordinary documents count toward the per-file and file-count limits. When a Mac supports upload reservations, the user can submit before uploads finish and leave the conversation. Completed uploads and a matching user item in the original Codex turn are reported separately.

A manual **Check status** for a Codex queue receipt searches up to 1,600 recent native conversation items. Automatic checks search up to 200. Both use the original request ID and submission boundary, keep the same time and image-frame limits, and leave inconclusive delivery unconfirmed.

- Pocket outbox and desktop queue are separate. An accepted submission is not proof that a model turn completed; unconfirmed results must be checked by the original request ID before replay.
- Pocket reading watermarks are browser/origin, machine and source scoped. Native read-state writeback is not stable; cross-phone read synchronization is unavailable. Clearing site data or reinstalling the PWA loses browser state.
- Rename, creation, approvals, questions, stop and model-setting controls depend on the original desktop's available capabilities. Pocket does not advertise cross-model switching.
- Archive/restore can wait for a writer held by the desktop. Restoring a linked root is rejected when the native operation would restore an associated subtree or the scope cannot be confirmed; independent/leaf restore remains conditional on native capability.
- History is local and bounded. Missing cloud-only history is not invented. Pagination supports sources up to 512 MiB and ordinary records up to 8 MiB. For recognized native user-image records, the reader can omit inline image encoding while retaining up to 256 KiB of structured metadata from a record up to 32 MiB.
- File access remains conversation-bound and subject to macOS folder permissions. Foreground Codex access does not prove background Node access; see the self-hosting guide's image troubleshooting.

## What has and has not been validated

On macOS 27.2.1 arm64, a 390px WebKit client and a temporary Pocket API exercised the official desktop 26.1120.50957 (build 30866) with bundled CLI `0.171.0-alpha.13.2`. An input submitted during a live turn ran in the next turn of the original conversation. A separate message successfully used the desktop's read-only thread tool to return that conversation's ID and title. These checks used an already running desktop and the native queue. Real-time steering through an enhanced launcher and behavior after relaunch still require their own tests.

On this build the official queue list rejects reads after archive. Pocket can still confirm that an earlier submission reached its turn. It verifies the thread's archived status, then checks the original request ID and full text in official history against the position recorded before submission. Missing evidence leaves the receipt unknown. A receipt can be confirmed even when the turn later ends early.

Synthetic tests and Chromium/WebKit browser checks cover controlled fixtures. Installed-desktop suites exercise the configured App/CLI and IPC contracts on an isolated compatible Mac. Existing personal deployments provide installation-specific evidence; none of these establishes universal compatibility.

Independent first installation on a new Mac, Intel native acceptance, physical-phone keyboard/IME, home-screen PWA, lock-screen notification recovery, long-running weak-network behavior and a complete data-preserving upgrade/rollback still need separate verification. Report the source/build, OS, desktop, interpreter, browser/device and action tested when adding evidence. Use authorized test conversations and preserve unknown-result safety.
