# Browser regression smoke

This suite runs the compiled Pocket application against a small synthetic service. It keeps high-value interactions reproducible without a real Mac API, account, clipboard or native conversation.

```sh
npm ci
npx playwright install chromium webkit
npm run test:browser
```

On Linux, Playwright may require its documented browser system dependencies (`npx playwright install --with-deps chromium webkit`). Browser installation is explicit; the test command never downloads browsers or starts a real Pocket service.

The default runner builds to `.local/qa/browser-dist`, then runs Chromium and WebKit sequentially. It writes the build ID, results and test log to `.local/qa/browser-smoke/`. Every run first replaces old results with a non-passing `running` record and clears old logs. Build, manifest, browser startup and cleanup failures all finish with a failed record; a previous green result cannot stand in for a new run. To check an existing build or select one engine:

```sh
POCKET_BROWSER_DIST=/absolute/path/to/built-pocket npm run test:browser
POCKET_TEST_BROWSERS=chromium npm run test:browser
POCKET_BROWSER_OUTPUT=.local/qa/my-check npm run test:browser
```

The suite includes these core flows in Chromium and WebKit:

- list → conversation → return, and new-query autofocus;
- information loading geometry and repeated-open caching;
- sending in an existing conversation;
- sending in an empty conversation;
- deliberate top pull, bounded history loading and return to latest;
- slow history after moving away;
- slow history while writing a draft;
- swipe to hide, category counts, confirmed IndexedDB cold start, and unhide;
- failed hiding and navigation/focus continuity during a pending write;
- keyboard unhide of an archived conversation without unarchiving it;
- nested information dialog title focus, keyboard close control and Escape ownership;
- editing, cancelled swipes and neutral touch return under both motion preferences;
- keyboard return focus and immediate reopening of another conversation;
- return callbacks that do not steal focus from newly opened search or dialogs.

Additional scenarios cover authentication ownership, version floors, current questions, attachment recovery, file/image/HTML previews and newer cached-source handoffs. The runner selects the current test files; this guide does not freeze the suite to an old scenario count.

The send scenarios keep one DOM row through pending, accepted, exact echo and an old queue snapshot. History tests keep the same scroll root and ensure prepared results do not override newer reading/input intent. Return-focus scenarios use Chromium native CDP touch input and WebKit synthetic touch events; the other touch scenarios use synthetic events. These exercise the actual event bindings without establishing physical iPhone keyboard, inertia or PWA behavior.

`fixture.mjs` intercepts every request at `https://pocket.test`. Only static files inside the chosen build and explicitly implemented synthetic APIs are available. Static responses apply the chosen build's `_headers`, including CSP; document navigation checks the actual header and the navigation flow confirms that an inline script is blocked. Unsupported header-rule syntax fails explicitly rather than silently dropping policy.

External requests and unknown APIs fail the suite. Service workers are disabled; no real network request is forwarded. Add a synthetic handler only when a new tested user flow needs it. Each scenario includes startup in its failure reporting and closes its browser/context even when setup only partly completes. The runner forwards interruption to its own child process group and records an interrupted result.

Seven fast infrastructure tests also protect header matching, setup/cleanup failures, stale-result replacement, failed builds, command startup and interruption. They use temporary directories and fake browser/command adapters, with no native conversation actions. Runs sharing the default output directory should be sequential; use separate `POCKET_BROWSER_OUTPUT` paths for separate builds.

This is intentionally separate from `npm test`: ordinary domain/protocol tests remain fast and do not require browser installation. Keep detailed domain edge cases in those tests; add a browser flow when DOM identity, focus, geometry or user intent is the behavior being protected.

`public-asset-http-cache.test.mjs` uses a real loopback HTTP server and dedicated persistent test profiles, with no route interception or Service Workers. It seeds the old zero-age responses, checks migration, then verifies zero additional asset GETs on a second document navigation while HTML/config/version remain fresh. The installed WebKit's ephemeral context did not retain the HTTP responses; a persistent task-only profile gives this test the ordinary browser cache. Profiles and the server are closed and removed afterward. This is cache-mechanism evidence, not physical iPhone/PWA process-restart acceptance.

HTML file preview regression adds static page/source switching, approved embedded images, original-byte download, isolation and local rrweb privacy verification. Only these iframe scenarios use `safeFrameServiceWorkers`: a guarded register stub blocks actual Service Workers without Playwright's opaque-frame getter error. Ordinary scenarios keep the original block policy; no browser exception is suppressed.
