# Rustman

A fast, native Postman-like API client built with **[Native Shell (nsh.dev)](https://nsh.dev)** (`nsh 0.8.1`).

Rustman runs directly on macOS AppKit via NSH's native Rust core and QuickJS engine—providing CORS-free native HTTP requests, local filesystem persistence, multi-tab request editing, collections, environments, and Postman v2.1 / cURL interoperability in a lightweight native desktop app.

---

## Features

### HTTP Client Engine
- **Methods:** `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS` (strictly omits request bodies on `GET`/`HEAD`).
- **Bidirectional URL ↔ Query Params Sync:** Editing the URL updates the Params table and vice versa, preserving disabled parameters, hashes, duplicates, and `{{variable}}` templates.
- **Custom Headers & Quick Presets:** Arbitrary CORS-free headers (`User-Agent`, `Cookie`, `Origin`, custom headers) plus one-click presets (`JSON`, `Accept */*`, `No-Cache`, `User-Agent`).
- **Authentication:** `No Auth`, `Bearer Token`, `Basic Auth` (UTF-8 safe Base64), `API Key` (header or query), **OAuth 2.0** (authorization code with PKCE through a loopback redirect or a pasted one, client credentials, password, automatic refresh before expiry, token manager), **JWT Bearer** (HS/RS/PS/ES 256/384/512 from PEM keys), **HTTP Digest** (RFC 7616, answers the 401 challenge and reuses the nonce), **AWS Signature V4**, **Hawk** and **OAuth 1.0a** (HMAC, RSA, PLAINTEXT). Digest, SigV4, Hawk and OAuth 1.0a are signed by the Rust engine for every hop with the body as sent. Collections and folders have their own auth, which requests and subfolders set to **Inherit from parent** use; new requests in a collection inherit by default. Secrets are masked in the editor.
- **Request Bodies:**
  - `None`
  - `Raw` (`JSON`, `Text`, `XML`, `HTML`) with **Beautify** and **Minify** JSON actions and inline syntax validation
  - `x-www-form-urlencoded`
  - `form-data` (multipart text fields + native file picker attachments via `Picker.pickFiles`)
- **Rustman HTTP Engine (default):** Requests run on the Rust extension's own engine (`reqwest` on a dedicated `tokio` runtime, rustls with the system trust store, HTTP/1.1 and HTTP/2, system proxies), so they behave the same on macOS and Windows. Redirects are followed hop by hop and checked against `capabilities.network`; gzip, deflate and br bodies are decoded while `Content-Encoding` stays visible; bodies are capped at 100 MiB; and the response bar's **Timing** button shows DNS, Connect, Waiting, Download, protocol and received bytes. **Settings → HTTP engine** switches back to the system network stack (NSURLSession on macOS).
- **Path Variables:** `:name` segments of the URL path (`/users/:id`) get a value table in the Params tab; values support `{{variables}}`, are percent-encoded, and round-trip with Postman's `url.variable`.
- **Declarative Assertions & Extractors:** The request's **Assertions** tab checks the status, response time, size, headers, cookies, body text, regex captures or JSONPath (RFC 9535) values with operators such as equals, contains, comparisons, type, length, one-of and **JSON Schema** (draft-07 / 2020-12, no remote `$ref`), without writing scripts. Extractors save a JSONPath, header, cookie, regex, status or timing value into a local, environment, collection or global variable before the assertions and post-response scripts run. Both are evaluated by the Rust extension and export to Postman as equivalent `pm.test` code.
- **Cookie Manager:** Cookies that responses set are kept in the engine's workspace jar (saved as `http-cookies`), sent on later requests and WebSocket handshakes, and listed by domain in the Top Bar's **Cookies** view, where they can be added, deleted or cleared.
- **Execution Controls & Metrics:** Configurable timeout (`AbortSignal.timeout`), in-flight cancellation (`AbortController`), Follow Redirects toggle (`follow` vs `manual`), accurate latency (`ms`/`s`), UTF-8 byte size, status badge, final redirected URL, response headers, and comma-safe `Set-Cookie` parsing.
- **Response Viewer:** Syntax-colored **Pretty** JSON/XML viewer (selectable text with Word Wrap toggle), **Raw**, **Headers** (with copy), **Cookies** (Name, Value, Domain/Path, Expires/Max-Age, Flags), and one-click Copy Body / Copy Headers.
- **Variables & Interpolation:** Recursive `{{variable}}` interpolation across URL, Params, Headers, Auth, and Body with live resolved-URL preview and unresolved-variable warnings.
- **cURL Import & Export:** Shell-aware cURL parser (`-X`, `-H`, `-d`/`--data*`/`--json`, `-F`, `-u`, `-L`, `-A`, `-b`, `-G`, `-I`, multiline continuations) and cURL generator with variable interpolation.

### Collection Runner, Scenarios & Reports
- **Collection Runner:** **Run Collection…** / **Run Folder…** in the sidebar's ⋯ menu lists the HTTP requests in run order (each level's folders first, depth first), lets you uncheck and reorder them, and runs them with their collection, folder and request scripts, auth, assertions and extractors. `pm.execution.setNextRequest(name | id | null)` and `postman.setNextRequest` jump to another request of the run or end the iteration; `pm.execution.skipRequest()` skips one.
- **Run Settings:** environment (the active one, a fixed one, or none), iterations (up to 10,000), a delay between requests, what a failure does (continue, stop the iteration, stop the run), whether the run's global, collection and environment variable values are kept afterwards, an empty cookie jar or a copy of the workspace cookies (runs never write cookies back), and which steps keep a request/response snapshot.
- **Data-Driven Runs:** Import a CSV (RFC 4180: quotes, escapes, line breaks in fields, BOM) or a JSON array of objects as a data file; each iteration gets one row as `{{column}}` variables and `pm.iterationData`, and the last row repeats when there are more iterations than rows. Data files are stored in the database, so runs do not depend on files on disk.
- **Test Scenarios:** The sidebar's **Tests** section holds scenarios: ordered, nestable groups of request steps. A step references a saved request (always the current version, in its collection's scope) or keeps a copy to edit; it adds case variables (for that step only, over data and environment values), its own assertions and extractors, and retries. **Save as Scenario** turns a collection run into one; a request's ⋯ menu adds it to a scenario. Variables flow from step to step through the run.
- **Workflows:** Scenarios take control blocks besides requests and groups: **If / Else** (compare `{{templates}}` with the assertion operators, all or any of them, or a JS expression in the script sandbox), **Loop** (a number of times, for each item of a variable's JSON array, a JSONPath of the last response or the data file's rows, or while a condition holds; `{{$loop.index}}`, `{{item}}` and `{{item.field}}`, an exit condition and a pass limit), **Parallel** (branches that run at once with their own `pm.variables`, joined in branch order; environment and global variables are shared), **Delay**, **Script** (pm API with the last response), **Set Variables** and **Run Scenario** (another scenario's steps with the caller's variables; at most 10 deep, cycles refused). Runs stop at 100,000 steps or the maximum run time.
- **Workflow Canvas:** Scenarios open on a structured canvas: the flow laid out top-down (if/else and parallel blocks as columns between fork and join bars, loops and groups as frames, collapsible), with **+** points to insert requests or blocks, drag a card to move it, right-click for enable/disable, duplicate, wrap and delete, pan by dragging the background or scrolling, zoom with the buttons, Command + scroll or a pinch. A list view edits the same tree. Both share one undo history (⌘Z / ⇧⌘Z) and keyboard shortcuts (Delete, ⌘D, ⌘C / ⌘V, arrows). The canvas shows the latest run's results on each step, and a scenario run's report can switch to it.
- **Scheduled Tests:** The Tests section's **Schedules** run a scenario, collection or folder every N minutes, every hour, every day (or some weekdays) at a time, or on a five-field cron expression (lists, ranges, steps, names), in local time with daylight saving handled; the editor previews the next five times. Each schedule has its own environment, a policy for times missed while the app was not running or the Mac slept (skip, or run once when back; a miss is recorded), retries before a run counts as failed, and notifications (system notifications, or an in-app notice in unsigned builds; Feishu, DingTalk, WeCom, Slack or JSON webhooks, Feishu and DingTalk signed, on failure, recovery or every run). A schedule whose previous run is still going skips its turn; at most two scheduled runs go at once. Scheduled runs keep variables to themselves and start with an empty cookie jar. While schedules are on, closing the window leaves Rustman in the menu bar (Settings → Scheduled tests), whose menu shows the next run and pauses or resumes them; Settings can also open Rustman at login.
- **Reports:** Runs show live progress and keep a report: totals, pass rate, per-step status, timings, tests, script errors and (for failed steps by default) the request and response with `Authorization`, cookies, tokens and signatures masked. Filter by failed steps or iteration, and export a self-contained **HTML** page, **JUnit XML** (one test suite per iteration) or **JSON**, written by the Rust extension straight from the database to `~/.rustman/exports/`. The newest 500 reports are kept (adjustable in the Storage dialog).
- **Load Tests:** **Load Test…** in a collection's or folder's ⋯ menu, or **Load Tests → + New** in the Tests section, sends a scenario's or a collection's / folder's HTTP requests with many virtual users at once on a native Rust engine. Two models: **virtual users** (each loops the requests; stages ramp the count linearly) or an **arrival rate** (iterations start at the stages' rate whatever the server's speed, with VUs ready and at most; latency counts from when each was due, and iterations no VU could take are counted as dropped). Requests keep their auth (Bearer, Basic and API keys as headers; OAuth 2.0 and JWT values refreshed every minute; Digest, SigV4, Hawk and OAuth 1.0a signed per request), assertions and extractors (values stay with each VU); `{{$vu}}`, `{{$iteration}}`, `{{$timestamp}}`, `{{$randomInt}}`, `{{$guid}}` and data-file columns (rows in order, at random or each once) are filled per request. Scripts, conditions, parallel blocks and forEach/while loops are left out, and **Check** lists everything left out or without a value. Options: think time, an iteration limit, graceful stop, timeout, keep-alive, redirects, a cookie jar per VU, and thresholds (p50–p99, average, max, failed %, checks passed %, requests per second; for all requests or one step) that can stop the test when they fail. Before it starts, Rustman names the hosts and the peak load; hosts outside this Mac and private networks need your confirmation that you are authorized to test them. The dashboard shows requests per second (failed in red), p95 latency and active VUs per second, totals, per-step statistics, status codes, error kinds with hints, and thresholds; **Stop** lets running iterations finish, **Stop Now** cancels them. Results are kept: compare two runs of a test (overlaid markers and a difference table) and export **HTML**, **JSON** or **CSV**. Limits: 2,000 VUs by default (up to 10,000 in Settings → Load tests), an iterations-per-second cap, 2 hours; the engine raises the open-files limit and rejects a test the system cannot hold. On this Mac the engine reached about 70,000 requests per second against a local server (200 VUs, release build); a test whose requests cannot be sent at all (an invalid URL, a network rule) stops itself.

### Local Persistence & Organization
- **SQLite Persistent Storage (WAL):** Stores workspace data incrementally in normalized relational tables (`collections`, `folders`, `requests`, `environments`, `variables`, `history_entries`, `session_tabs`, `app_settings`, and `scenarios`, `data_files`, `run_reports`, `run_step_results`, `schedules` for tests) inside `~/.rustman/rustman.db` via the embedded `ext/rustman-native` Rust extension (`rusqlite` bundled), with seamless `Storage` fallback in headless environments.
- **Session Recovery:** Automatically persists open request tabs, unsaved drafts, active sub-tabs, and the active tab selection across app restarts.
- **Database Management & Backups:** Built-in **Storage / SQLite** dialog (accessible from the Top Bar and Status Bar) displaying table counts, DB/WAL size, configurable history retention (`200`–`5,000` entries, default `2,000`), `PRAGMA integrity_check` + foreign-key verification, hot online `.db` backups (`~/.rustman/backups/`), JSON workspace snapshots (`~/.rustman/exports/`), and `VACUUM` compaction.
- **Collections:** Nested folders & requests CRUD (create, rename, duplicate, delete), live search filter, active request tracking, and starter API examples out of the box.
- **Postman Collection v2.1 Import & Export:** Full recursive import (paste JSON or pick `.json` file) and export (copy to clipboard or save to `~/.rustman/exports/`).
- **Request History:** Automatically records sent requests (status, latency, byte size, errors, configurable up to 5,000 entries) with 1-click replay, individual delete, and Clear History.
- **Environments:** Multiple environments with active selector, quick variable preview popover in the Top Bar, inline variable editor, enable/disable toggles, and secret masking.

### Desktop Ergonomics
- Multi-tab request strip with dirty indicators, tab duplication, and resizable split panes (`Sidebar` | `Request` / `Response`).
- Dark and Light themes (`#ff6c37` accent).
- Keyboard shortcuts:
  - `Cmd+Enter` — Send active request
  - `Cmd+T` — New request tab
  - `Cmd+W` — Close active tab
  - `Cmd+S` — Save active request
  - `Cmd+I` — Open Import dialog (cURL / Postman)

---

## Project Structure

```text
Rustman/
├── .github/workflows/
│   ├── ci.yml                             # Push/PR check, test & release-bundle verification
│   └── release.yml                        # Stable & Beta release pipeline (macOS arm64/x86_64 + Windows x86_64)
├── assets/
│   └── icon.png                           # Shared 1024×1024 app icon (bundle, system tray & TopBar)
├── App.tsx                                # Root workspace shell, tray registration, split panes & keymap bindings
├── App.test.tsx                           # End-to-end workspace smoke test (headless & macOS)
├── nsh.json                               # NSH app manifest, icon, dark/light theme & capabilities
├── ext/rustman-native/src/http/           # Rust HTTP engine: transport, cookie jars, body decoding, timings
├── ext/rustman-native/src/checks/         # JSONPath / regex / JSON Schema assertions & extractors
├── ext/rustman-native/src/auth/           # Digest, SigV4, Hawk, OAuth 1.0a, JWT signing & OAuth loopback listener
├── ext/rustman-native/src/report/         # HTML / JUnit XML / JSON run report rendering
├── src/components/workflow/               # Workflow canvas (layout, slot-pooled views) & block settings
├── ext/rustman-native/src/repo/testing.rs # Scenarios, data files, paged run reports, schedules & load tests (schema v5)
├── ext/rustman-native/src/load/           # Load test engine: plans, VU / arrival-rate executor, HDR metrics, thresholds
├── tsconfig.json                          # Extends generated .nsh/tsconfig.json
└── src/
    ├── desktop/
    │   └── tray.ts                        # Native system tray integration sharing assets/icon.png
    ├── types/
    │   ├── models.ts                      # Domain models & immutable clone/factory helpers
    │   └── contracts.ts                   # StoreAdapter, WorkspaceStore & WorkspaceContext
    ├── net/
    │   └── networkStore.ts                # HTTP engine preference & persisted workspace cookie jar
    ├── auth/
    │   ├── oauth2.ts                      # OAuth 2.0 flows, PKCE & token requests
    │   └── oauthStore.ts                  # Token store: refresh, single-flight, browser authorization
    ├── loadtest/
    │   ├── compile.ts                     # Scenario / collection → engine plan (auth, variables, left-out blocks)
    │   └── loadTestStore.ts               # Configurations, the running test's snapshots, results & exports
    ├── scheduler/
    │   ├── cron.ts                        # Cron and simple triggers in wall-clock time (DST-aware)
    │   ├── notify.ts                      # Run summaries, notification rules, webhook presets & signing
    │   └── schedulerStore.ts              # Timers, missed runs, overlap, retries, notifications
    ├── testing/
    │   ├── runner.ts                      # Headless run executor: iterations, data rows, retries, failure policy
    │   ├── collectionRun.ts               # Collection run order, selection & save as scenario
    │   ├── scenarioOps.ts                 # Immutable step tree edits, labels, validation & cycle checks
    │   ├── editHistory.ts                 # Undo / redo with coalesced edits
    │   ├── dataFile.ts                    # CSV / JSON data file parsing
    │   ├── redact.ts                      # Secret masking for reports
    │   ├── repository.ts                  # SQLite & StoreAdapter storage of scenarios and reports
    │   └── testingStore.ts                # Scenarios, data files, live runs & reports
    ├── engine/
    │   ├── http.ts                        # Native CORS-free fetch execution, auth, body, timeout
    │   ├── transport.ts                   # Fetch adapters: Rustman HTTP engine & system stack
    │   ├── checks.ts                      # Assertion/extractor metadata & native evaluation
    │   ├── auth.ts                        # Auth inheritance, static auth & request signing
    │   ├── requestExecution.ts            # Headless request preparation & run variable threading
    │   ├── collectionTree.ts              # Scope chains, request lookup & collection run order
    │   ├── variables.ts                   # {{variable}} map, interpolation & unresolved checks
    │   ├── url.ts                         # Bidirectional URL <-> Query Params sync
    │   ├── curl.ts                        # Shell-aware cURL importer & exporter
    │   ├── format.ts                      # JSON/XML formatters, JSON tokenizer & Set-Cookie parser
    │   ├── index.ts                       # Engine barrel exports
    │   └── engine.test.ts                 # 29 engine unit & mocked-fetch tests
    ├── storage/
    │   ├── adapter.ts                     # Dual fs/promises (${dataDir}) + Storage KV adapter
    │   ├── postman.ts                     # Recursive Postman Collection v2.1 importer & exporter
    │   ├── seed.ts                        # Starter APIs collection & Starter/Local environments
    │   └── storage.test.ts                # 15 persistence, Postman v2.1 & store tests
    ├── state/
    │   └── workspace.ts                   # Reactive WorkspaceStore (signals, hydration, auto-save)
    └── components/
        ├── ui.tsx                         # Shared UI kit (DropdownMenu, ModalDialog, KeyValueTable, etc.)
        ├── TopBar.tsx                     # Brand, Import/Export cURL, active env selector & theme toggle
        ├── Sidebar.tsx                    # Collections tree, History list & Environments manager
        ├── TabBar.tsx                     # Multi-tab strip with duplicate & new tab actions
        ├── RequestBuilder.tsx             # Method/URL bar, Params, Auth, Headers, Body & Settings
        ├── ResponseViewer.tsx             # Status/metrics bar, Pretty/Raw/Headers/Cookies tabs
        ├── Modals.tsx                     # Import, Save Request, Export & Prompt modals
        ├── AssertionsEditor.tsx           # Assertions & variable extractors editor
        ├── AuthEditor.tsx                 # Auth editor for requests, WebSockets, folders & collections
        ├── TokenManager.tsx               # OAuth 2.0 token store view
        ├── CookieManager.tsx              # Workspace cookie jar viewer & editor
        ├── SettingsPanel.tsx              # App-wide settings (HTTP engine)
        ├── testing/                       # Tests sidebar, collection runner, scenario editor & report view
        ├── loadtest/                      # Load test editor and live dashboard / result view
        ├── RequestResponse.test.tsx       # 6 Request/Response UI integration tests
        └── SidebarModals.test.tsx         # 5 TopBar/Sidebar/Modals UI integration tests
```

---

## Commands

Requires **[nsh 0.8.1+](https://nsh.dev)** installed (`nsh --version`).

```bash
# Run interactively on macOS with hot reload
nsh run --target macos --window-size 1280x820

# Type-check with TypeScript 7 (also refreshes .nsh/types)
nsh check

# Bundle app (dev / release bytecode)
nsh build
nsh build --release

# Run all 56 automated headless tests
nsh test

# Run real native macOS window E2E test
nsh test App.test.tsx --target macos

# Package standalone macOS .app bundle (.nsh/out/Rustman.app)
nsh package --target macos
```

---

## Releases & Auto-Updates (Stable & Beta)

Rustman uses NSH 0.8.1's native `nsh/updater` module with **Ed25519 signed manifests** (`latest.json` + `latest.json.sig`) and **zstd delta patches** (`--previous`).

### In-App Auto-Updater
- Open **Software Updates** from the Top Bar (`Updates`), Status Bar (`vX.Y.Z · Stable/Beta`), or System Tray (`Check for Updates…`).
- Switch between **Stable** (GitHub `/releases/latest/download/latest.json`) and **Beta (Pre-release)** (rolling `beta` pre-release feed `/releases/download/beta/latest.json`).
- Switching back from Beta to Stable never downgrades; the app waits for the next SemVer-newer Stable release.
- Supports quiet startup checks (toggleable), Skip This Version, download progress tracking, **Install & Restart**, and **Install on Quit**.

### GitHub Actions Release Pipeline
`.github/workflows/release.yml` builds **macOS (`arm64` + `x86_64` `.tar.gz`, `.dmg`, `.zip`)** and **Windows (`x86_64` `.zip`)** packages, signs `latest.json` with `NSH_UPDATER_PRIVATE_KEY`, generates delta patches against the previous release when available, and publishes `SHA256SUMS.txt`.

#### Required Signing Secret
- `NSH_UPDATER_PRIVATE_KEY`: Ed25519 private key (`.secret` from `nsh keygen`) matching `"updater.publicKey"` in `nsh.json`.

#### Tag-based Releases
1. Update `"version"` in `nsh.json` and commit to `main`.
2. Push a SemVer tag:
   - **Stable release (marked Latest; also graduates the rolling `beta` feed if newer):**
     ```bash
     git tag v1.2.0 && git push origin v1.2.0
     ```
   - **Beta / Pre-release (marked Pre-release; updates rolling `beta` feed without replacing Latest):**
     ```bash
     git tag v1.2.0-beta.1 && git push origin v1.2.0-beta.1
     ```
   - **Windows only** (for when GitHub's macOS runners are unavailable): an annotated tag whose message has a `Platforms: windows` line. The release has no macOS builds, and macOS installs keep their version until a release that has them.
     ```bash
     git tag -a v1.2.0 -m "Release v1.2.0" -m "Platforms: windows" && git push origin v1.2.0
     ```

#### Manual Releases (`workflow_dispatch`)
Run the **Release** workflow manually from the GitHub Actions tab and choose:
- `dry-run` — builds all platforms and exercises signed manifest generation without publishing a Release.
- `beta` — publishes a GitHub Pre-release (auto-appends `-beta.<run_number>` if no suffix is given) and updates the rolling `beta` feed.
- `stable` — publishes a Latest GitHub Release.

and `platforms`: `all`, or `windows` to leave the macOS builds out.

---

## Platform Notes

- Upgrading to schema v2 (collection and folder auth) first copies the database to `~/.rustman/backups/rustman-v1-before-v2-<time>.db`.
- On macOS 13, NSH 0.8.1's macOS host makes its display link with `-[NSView displayLinkWithTarget:selector:]`, a macOS 14 API, so it used to abort whenever the app needed display frames (a long list filling in, a large response, wheel scrolling, edits). The app's Rust crate now adds that method on macOS 13 at startup (`ext/rustman-native/src/macos13.rs`): a stand-in display link driven by a run-loop timer that stops while nothing needs frames. macOS 14 and later use their own.
- Persisted workspace data and exported files are stored in `~/.rustman` (`dataDir: "${homeDir}/.rustman"` in `nsh.json`).
- All UI components are engineered to run cleanly on both macOS 14+ and macOS 13.7.x Ventura (`nsh 0.8.1`'s `nsh-macos-host`) by avoiding display-link animations, `NSView` teardown on interactive toggles, and rubber-band scroll bounce (`bounces={false}`).
