# Developing Pocket

Start with the README, compatibility contract, and privacy/security boundaries. This source is a macOS single-owner Alpha: reading projections and desktop execution are separate responsibilities, and a successful synthetic test does not verify a new user's desktop or phone.

## Code map

| Area | Entry points and responsibility |
| --- | --- |
| Startup and access | `index.html`, `public/startup.css`, `src/startup.ts`, `src/AccessGate.tsx`; visible HTML shell, validated client profile and bounded first App import |
| Application and navigation | `src/App.tsx`, `src/catalogReader.ts`, `src/useTaskOperations.ts`; computer/source identity, catalog reads, dialogs and navigation |
| Conversation and submission | `src/Conversation.tsx`, `src/Outbox.tsx`, `src/submissionReceipt.ts`; preserve draft/request identity through direct send, queue, recovery and cancellation |
| Reading and versions | `src/pocketReadState.ts`, `src/readObservation.ts`, `src/conversationFeed.ts`, `server/pocket-content.mjs`; displayed content, content versions, cached projections and read intent |
| Source and storage | `server/source.mjs`, `server/source-scope.mjs`, `server/history.mjs`, `server/store.mjs`; read Codex sources without changing them, maintain Pocket's own private database |
| Original desktop control | `server/desktop.mjs`, `server/lifecycle.mjs`, `server/bridge-config.mjs`, `bin/desktop-bridge.py`, `vendor/codex-bridge/`; existing owner/turn/model permissions and persistent receipts |
| HTTP and optional relay | `server/index.mjs`, `server/deployment-config.mjs`, `edge/worker.mjs`, `bin/tunnel.mjs`; loopback, authentication, Host/Origin/CSRF and registered computer routing |
| Self-hosted gateway | `relay/`, `shared/relay-policy.mjs`, `bin/pocket-relay.mjs`; public build serving and raw same-origin private-loopback streams without a cloud executor or data store |
| Files and rendering | `server/attachments.mjs`, `server/message-images.mjs`, `src/MessageMarkdown.tsx`, `src/ImageViewer.tsx`; registered file capabilities and bounded rendering |
| Setup and service | `bin/pocket.mjs`, `bin/pocket-config.mjs`, `bin/pocket-service.mjs`; private configuration, diagnostics, and owned service lifecycle |
| Distribution | `bin/package-source.mjs`, `bin/source-privacy.mjs`, `bin/dependency-notices.mjs`; source allowlist, private-value checks and dependency notices |

## A useful local loop

Use Node.js 26.x and the locked dependency graph. `npm run dev` binds Vite to loopback and proxies `/api` to `127.0.0.1:4397`. This does not start a fixture API; point it only at an installation you intentionally use. For experiments without private conversations, use the synthetic browser harness instead.

Run focused tests for the behavior you change, `npm run build` for frontend changes, and `npm run test:browser` for interactions. `node .github/scripts/test-synthetic.mjs` selects the CI contracts that do not require an installed Codex desktop. Full `npm test` retains the installed-desktop suites and uses isolated homes plus the native-open blocking helper. Browser tests intercept requests at a synthetic origin and never forward unsupported endpoints to a real service; see the [browser suite](../tests/browser/README.md).

Keep request IDs, owner/turn identity, version floors, input selection/IME and reading anchors intact. Unknown results are checked by their original receipt, not retried under a new ID. Test setup should use fixture data and temporary directories; changing an API's tests must not remove production identity or permission checks to make CI green.

## Startup recovery

The HTML boot screen uses styles inlined by Vite from `public/startup.css`, so it can paint before JavaScript, client configuration or application CSS responds. The CSS-free `src/startup.ts` entry loads the public profile, theme and language independently. Only a successfully loaded, present and normalized profile permits the main module to run; failed or missing configuration must never select a fallback computer. Keep the existing script CSP and use the already allowed inline styles.

The shell retains its explicit Reopen link and current URL through pending resources. After authentication, the first lazy App import has a 20-second deadline and displays the existing reload screen on failure. A late import cannot mount App after that deadline. These are startup-only recovery paths: a mounted App retains its drafts and ownership, and network or version events never automatically reload it. Browser regressions in `tests/browser/startup.test.mjs` use intercepted resources and synthetic authentication to check paint, configuration failure, shell handoff and late-module behavior in Chromium and WebKit.

Pages preparation validates the actual version manifest's unique, existing content-hashed JS/CSS files and routes only those exact paths through the Worker. A complete 200 with the matching MIME can receive a single public one-year immutable policy; query variants, ranges, redirects, HTML fallbacks and sensitive response headers cannot. The Worker copies the build's exact global security policy because `_headers` does not apply to its responses. Only its eligible internal ASSETS request drops conditional validators to migrate an old zero-age cache through a checked 200; the browser request, update probes and API conditions remain unchanged. HTML, configuration, version, Service Worker, fixed-name support assets and private data keep their existing routes.

The HTTP-cache regression uses a task-local server and isolated persistent Chromium/WebKit test profiles without Playwright route interception or Service Workers. It compares two separate navigations and resource GET counters, including explicit fresh version checks, then removes the profiles. Intercepted fixtures disable the HTTP cache; the installed WebKit's ephemeral contexts also omitted these cached responses. Neither can establish a warm-cache result, and the test does not establish physical iPhone/PWA process-restart behavior.

## Entry providers and parallel origins

The Mac API can opt into the official Codex text queue with `NAVIGATOR_OFFICIAL_QUEUE=1`. The composer probes this capability independently of desktop history. When live history identifies an active turn and the Mac supports turn-bound input, Send immediately binds new text to the turn displayed at the tap. An expired observation or a missing active ID on an older capable Mac triggers a read of the original executor. A changed turn leaves the text available for editing. If the page still shows saved history, a capable Mac checks for a reconnected original executor at send time. When both a target turn and a fresh live sending path are unavailable, the primary action for new plain text uses `POST /api/tasks/:id/send` with `intent: "queue-and-open"` when the Mac advertises `canSendAndOpen`. A queue-capable older Mac still accepts the existing queue endpoint. When delivery is unavailable, the user can explicitly choose to save the text in Pocket's own outbox.

When the selected Mac advertises `canSendAttachments`, the same send request can include an ordered list of uploaded attachment UUIDs. The Mac resolves those files in the target conversation, validates their bytes, and checks the native receipt against the text and ordered content. The `canReserveNativeAttachments` capability also supports submitting during uploads. The server binds that request to its delivery route at admission. Once all files pass verification, the queue worker hands off the same UUID to Codex. Cancellation or editing before handoff is revision-checked. A definite rejection releases the uploads for draft recovery.

Pocket checks the signed bundled CLI and local thread store. It records the UUID before calling the official queue RPC. Only a confirmed new native enqueue can request that macOS open the original conversation. The opening attempt is recorded separately before invoking the opener. A duplicate or uncertain submission returns the original receipt. After a lost or failed open, the user can open the chat from its information menu. The explicit `open-only` intent invokes Launch Services independently of legacy dispatch. Pocket confirms consumption from the matching native user item and turn. The metadata client has no operation to run or resume a thread.

The saved transcript can include a display-only `receiptEchoId` when a visible plain-text input and the adjacent native user item match unambiguously in the original turn. The phone uses that ID to check the original receipt as soon as the bubble appears. A verified acceptance removes the matching feedback card and refreshes the conversation if its bubble is still missing. Draft cleanup belongs to the exact draft submitted in that browser session, including after returning to the chat.

This works across local processes using the same Codex state store. A separately connected reader's loaded-thread list and runtime status describe its own process. The queue does not extend Pocket's authority over the original desktop's active turn or pending approvals. [Official queue watcher](https://github.com/openai/codex/blob/581161ab41e643d942e1e1b5f561034060bf18e3/codex-rs/ext/queue/src/service.rs)

The opt-in `original-core` desktop transport connects only an already running official UNIX WebSocket. It never starts a daemon/executor, calls `thread/resume`, or substitutes an AppTools sender. Explicit `legacy-ipc` and existing configurations without a transport retain the original validated legacy path; an unknown selector is rejected. Selecting `original-core` never falls back to legacy execution when its proof is missing.

`server/core-rpc.mjs` owns bounded JSON-RPC correlation using the exact `ws` dependency; server requests have a separate namespace and receive no automatic decisions. `server/core-control.mjs` owns the private, SHA-pinned proof-provider interface and connection epochs. Owner proofs require fresh socket/PID/process-start, official Core version, original desktop attachment and App-loaded target evidence. Every proof callback receives only a read facade. Settings come from an authoritative original-App read or a continuous same-epoch official settings notification; absent values are not replaced by global configuration or defaults. A separately verified same-actor/no-overrides inheritance proof may be used only for its tested permission, collaboration, goal and approval-routing scope. Without a valid proof, reads cannot grant write capability.

`server/original-core.mjs` preserves `DesktopService.request(payload)`: the existing `payload.requestId` becomes `clientUserMessageId` without changing text. Active input uses a fresh `expectedTurnId`; automatic, manual and interrupted-resume delivery retain their existing gates. Full before/after model, cwd, effort and proof fingerprints are checked. An owned durable `CoreAttempts` claim is written before dispatch; a lost acknowledgment stays unknown and can only be reconciled through complete official user-message echoes. Duplicate UUIDs, conflicting content and incomplete pagination cannot establish acceptance. Native UUID support is not native idempotency. Outbound data never becomes an authoritative history echo.

Normal reading and fresh submission preflight inspect at most 200 recent native items, rather than enumerating a conversation's entire history. Unknown Core claims may search at most 1,600 items; reaching that bound preserves the unknown result and never repeats a write, even when one matching echo is visible. Legacy Pocket `unknown` or `accepted` receipts also prevent a new Core claim when the newer transport ledger has no entry.

The existing bounded saved-history projection retains rich message metadata, stable IDs and rollout pagination. A native reply can extend a shared message or add a newer tail only through exact, consistently ordered message-ID anchors; empty saved history uses the bounded native projection. Similar text cannot reorder messages, shorten a newer reply or transfer a receipt to another bubble. Saved text does not confer authority: displayed request IDs require complete official UUID evidence or an already acknowledged durable native turn, plus the exact message ID, turn and input. The display's `hasMore` remains separate from completeness of a receipt search.

This slice exposes live status/history and basic text start/steer only after binding. It does not advertise model changes, approvals, questions, compact/stop or attachment dispatch before those contracts are implemented. Independent bundled-CLI metadata capabilities keep their separate validation. Cold conversations may still be opened by the original desktop's existing GUI deep link; Pocket then observes that App's loaded Core instead of loading the thread itself. Production activation and App-mode migration require separate owner-reviewed configuration and actual status/query/receipt acceptance; source fixtures alone do not establish that result.

`shared/relay-policy.mjs` shares machine paths, approved headers, cookie names, response identity and timeout classes between Cloudflare and the Node gateway. Pages preparation inlines pure helpers to retain a standalone Worker. Cloudflare keeps its KV/registration/Quick Tunnel rules and the legacy default-machine identity tolerance; the new Node private mapping requires an exact machine response. Node uses raw HTTP(S) streams to preserve compressed bytes/headers, cancels departing reads and keeps forwarded writes uncertain on lost replies without replaying them.

Mac `additionalPublicOrigins` is a private deployment-policy field; it never changes the primary/client origin or public profile. Every declared alias has exact HTTPS/port admission and same-request Host/Origin checks, including alias-only legacy deployments. Retain registered Cloudflare transport compatibility and reject forwarded local bearer. Test with isolated Mac homes and fake cloud targets; live API/config/service switching belongs to the installation owner, with its original data and unknown receipts preserved.

## Incremental type checking

Run `npm run typecheck` to check both the frontend and the backend pilot. Use `typecheck:client` or `typecheck:server` for a focused loop. CI runs both. Node.js 26 types are an explicit development dependency; browser types stay separate from Node globals.

The backend still runs `.mjs` directly, without a new compilation step. `tsconfig.server.json` uses strict checking with `checkJs: false`; the pilot modules opt in with `// @ts-check`. The current scope is the bounded dispatch response, stop/queue-pause receipts, and upload-manifest admission. Imported legacy JavaScript remains outside the checked implementation scope. Do not describe this pilot as complete backend type coverage.

`shared/submission-contracts.ts` contains only shared types. The frontend reuses its receipt/status and upload presentation types; checked backend implementations use JSDoc imports. Upload admission entries are separate from UI progress descriptors. External JSON remains `unknown` until validated, and a read/cached projection never authorizes execution. SQLite row assertions are limited to Pocket-owned tables and their known writes; they do not validate arbitrary bridge data.

`tests/types/server-contracts.ts` includes positive contracts and `@ts-expect-error` cases for missing request/turn identity, incorrect status fields, and premature turn claims. These samples fail compilation if a previously rejected shape becomes accepted. Keep runtime race, cancellation, upload-original verification and unknown-receipt tests: static types cannot establish those behaviors.

## Native approval choices

Approval responses belong to the original desktop request. `bin/request_actions.py` projects only known native choices into `approvalOptions`, with an opaque ID bound to the conversation, host, full request fingerprint and exact native response. The frontend submits `{responseId, optionId}`; it cannot author a command policy or permission profile. The bridge re-reads the original owner, regenerates the choices and resolves that exact ID before responding. Reused response IDs retain their original selection, and unknown outcomes are checked rather than replayed.

Explicit native decision lists take precedence, including empty lists. Installed native defaults are used only where their behavior has been verified. Session command approvals, exact command prefixes, network rules, future changes to the same files, directory requests and turn/session permission profiles retain their distinct scopes. A tool's refusal and cancellation are separate decisions. These choices do not change the global access mode. The native `grantRoot` contract retains its upstream uncertainty about actual enforcement; passing the original response does not claim broader behavior has been proven.

Legacy clients keep their once-only `choices`/`decision` path and normal request keys remain byte compatible so accepted/unknown receipts survive an update. A present empty or malformed `approvalOptions` list never falls back to an invented grant. Missing file review data, oversized content or ambiguous/unencodable text removes grants while preserving available refusals. Keep rules, hosts, directories and permission scopes fully reviewable; test approvals with synthetic peers, not real user requests.

## Desktop snapshot compatibility

The bundled transport accepts the verified local snapshot protocol versions 11 and 13. Acceptance still requires the original owner, targeted client, local host, conversation ID and valid state envelope. Version numbers must be integers; unknown versions are rejected. Version 13 retains the consumed snapshot/canonical-history fields and the existing mutation RPC versions, so this adaptation does not change sending, stopping, settings or approval semantics.

Keep explicit bridge-module overrides under the installation owner's control. Using Pocket's bundled modules pins transport behavior to its source release and avoids changes in another live tools checkout affecting the service. Local compatibility patches record their current hash separately from the original upstream hash in `vendor/codex-bridge/provenance.json`.

## Runtime activity clocks

The optional native `runtimeActivity.lastActionAt` records only timestamped visible replies and command, tool, file or delegation activity from the current turn. Reasoning, analysis, compaction and status reads do not reset it. The broader `lastEventAt` remains compatible with older clients and is never treated as an action clock by the current frontend. Missing action timing is unknown, not proof that no work occurred.

The frontend separates time since an observable action, time since visible output, active-call duration and observation freshness. It retains proven timestamps within the same source/turn, uses the Mac sample plus local monotonic elapsed time, and does not renew activity from a refresh or frozen sample. An active call with no result is not evidence of healthy progress or business success. The three-dot disclosure stays collapsed by default; its refresh is read-only and preserves the draft and reading position.

The primary caption pairs one latest observable action description with its own event time. The native descriptor uses fixed safe categories and never returns command arguments, paths, results or reasoning. Visible reply excerpts refer to the exact existing message; neither an older descriptor nor an unrelated message may borrow a newer clock. Long background calls do not replace the latest progress. Native completion markers accept legacy item-ID arrays and version-13 boolean maps; only strict `true` closes a call, and a completion marker alone does not manufacture a completion timestamp.

An unknown send outcome is passively checked through its original receipt GET, paced per request and source view. Passive `not_found` evidence keeps the submission unknown; it cannot authorize resending. Existing POST ownership, acceptance priority and auth/read cancellation remain in effect, and the checker never repeats a send or clears a paused queue.

## Unavailable attachment names

Unregistered native attachments expose `unavailableAttachments` with only a display name and `image`/`file` kind. Names come from the trusted desktop/recorded attachment metadata; directories, URLs and file capabilities are excluded. A missing name remains a generic attachment card. The existing generic text placeholder remains compatible with older clients; `unavailableAttachmentPlaceholder` identifies that generated suffix so newer clients replace it with named cards without removing authored text. The frontend retains only this descriptive metadata in its reading cache. Registered Pocket uploads and proven attachment envelopes keep their existing renderer paths, and submission identity remains intact.

## New-chat attachments

New-chat attachments are selected locally before a conversation ID exists. The create request includes only `initialAttachmentUploads` declarations (`id`, `name`, `size`, `mime`), with the existing 16-file/20 MiB limits. The lifecycle service reserves the first message and its upload gate only after native creation is verified. `supportsInitialAttachments` in create options gates the UI for older backends. An empty query is valid when the manifest is nonempty; the title, directory, model and permission rules stay unchanged.

The authenticated App owns the selected Files through dialog closure and pending creation. A matching created-thread/first-message/manifest receipt hands them to `adoptReserved`, preserving the original upload and message IDs without another reserve POST. Pointer previews remain local Blob URLs; selected Files are not a reading-cache or disk-cache entry. Cancellation, retirement, changed machine or mismatched receipts must not start adoption. Recheck the current input owner when scheduled adoption actually runs. Browser refresh cannot restore a lost browser File; the durable Mac queue remains visible and cannot dispatch until its attachments are verified.

Image downloads use the immutable Blob of the decoded, visible frame and its live cache lease guard. Revocation, lease retirement, gallery changes and closing the viewer prevent a late local-file handoff. Uploaded images instead read the same authenticated attachment capability with `?original=1` to preserve source formats such as HEIC. That variant checks the original upload directory, size, SHA and signature, and returns filename, MIME and SHA headers. Legacy records without complete source proof return the available canonical format with `X-Pocket-Original-Available: 0`; a recorded original that is missing or changed fails. Neither this presentation feature nor a cached Blob grants new Mac paths or execution permissions. Downloads stay outside the Service Worker and public assets.

## Draft image previews and code highlighting

Image drafts with a picker `File` display a local thumbnail before upload finishes. The local object URL belongs to that draft view and is released on removal, source replacement, decode failure, thread departure or handoff to a confirmed attachment. Local previews do not change upload status, mint file capabilities, or write to the authenticated image cache. Confirmed attachments continue through the existing verified reader; recovered drafts without a local `File` retain the existing placeholder or confirmed preview.

Code blocks keep their original text, language label, copy action and horizontal scroll region. Prism languages load on demand; unsupported languages, load failures and blocks longer than 65,536 UTF-16 code units render as plain text. Tokens become React text/span nodes, not executable markup. Deferred highlighting and appended source must preserve a live code selection; scope, language and replacement-source changes cannot inherit another code snapshot. Mermaid keeps its own rendering policy. Highlighting never changes the original bytes used by the copy action.

Mermaid's Diagram and Source controls select explicit modes. Touching a loading source fallback does not persist a source preference: an active pointer, source focus or noncollapsed selection holds the current text only for that reading interaction. Releasing it allows an already rendered diagram to appear. Pointer origin is tied to the current source node and reset on replacement; Tab and reading keys preserve subsequent keyboard focus. The diagram worker, output limits, inert SVG images and existing retry behavior remain unchanged. Browser regressions cover delayed rendering, touch cancellation, selection, blur and replacement-node keyboard reading.

Focused regressions live in `tests/browser/draft-image-preview.test.mjs` and `tests/browser/code-highlighting.test.mjs`. Run them against the same production build as the remaining interaction suite; include Chromium and WebKit for local Blob decoding, delayed grammar loads, selection identity and narrow-screen geometry.

A remote cancellation receipt settles the send request, not local attachment cleanup or recovery. Preserve `attachment_cleanup_pending` and `attachment_recovery_pending` on an already cancelled submission until the attachment owner calls `finishCancelledUpload`. Upload browser tests explicitly wait for the initial cleanup response and a subsequent cancelled receipt before checking recovery, so a successful in-flight PUT cannot silently switch the scenario into the separate ready-to-draft path.

## Source and notice checks

```sh
npm run privacy:check
npm run privacy:check -- --staged
npm run licenses:check
```

After changing dependencies, install the exact graph, run `npm run licenses:update`, and review the declarations, retained original bytes and unresolved entries. Inventory coverage is not a legal opinion. The build retains notices as downloadable text assets; they are not injected into conversation content.

Private maintainer configuration and historical operational notes can remain on the original checkout at ignored paths. A fresh clone need not have them. Do not fix a missing local note by adding it to Git; publish only the generic contract or troubleshooting guidance a contributor needs. Source snapshots and a Git repository with history have different disclosure scopes; see [source/history disclosure](PUBLIC_HISTORY.md).
