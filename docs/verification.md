# Port Master verification record (Task 9)

Date: 2026-12-26. Host: macOS (darwin), branch `feature/port-master-v1`.

This record covers the automated unit/integration suites, the real macOS
end-to-end flow, the standalone smoke script and packaging/syntax checks. It
also records the user-authorized installation and real DSH Desktop GUI
verification in the **Final installed DSH Desktop verification** section at the
end. Earlier chronological sections retain their "pending approval / not
installed yet" wording for the rounds when they were written; the final section
is authoritative for the current installed state.

Verified tree: base `278a756` + `cea47e2` (dual-runtime fixture fix) +
`b8215e8` (e2e test, smoke script and this file) + the docs-guard test commit
that accompanies this record. No production files under `src/`, `index.js`,
`client.js`, `locale/`, `icon.svg`, `package.json` or `cordis.patch.yml` were
changed in Task 9. No install was performed and `~/.dsh` / the active profile
was not modified.

## Runtimes

| Runtime | Command | Observed |
| --- | --- | --- |
| PATH Node | `node --version` | `v20.18.3` |
| Installed DSH Electron Node | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --version` | `v24.22.3` |

`DSH_NODE_EXECUTABLE` resolves to
`/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`.

## Full test suites (both runtimes)

From the repository root, on the verified tree:

| Runtime | Exact command | Result |
| --- | --- | --- |
| Node 20 | `npm test` (runs `node --test tests/*.test.js`) | **285 tests, 285 pass, 0 fail, 0 skipped**, exit 0, duration 4291 ms; e2e subtest 4203.7 ms |
| Electron Node 24 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **285 tests, 285 pass, 0 fail, 0 skipped**, exit 0, duration 3950 ms; e2e subtest 3825.2 ms |

The count grew from 284 to 285 because `tests/e2e-macos.test.js` is picked up
by `npm test` and by the Electron command. The 285th test is the real macOS
flow described below.

### Docs-guard compatibility found after adding `docs/verification.md`

An earlier post-commit full Node 20 run produced **284 pass, 1 fail**:
`tests/client-static.test.js` → “client.js parses as JavaScript and the docs
directory has no detail document”, because its guard treated every
non-`docs/superpowers/` file as a shipped detail page and saw the new
`docs/verification.md`. This was a test expectation conflict with Task 9's
required verification record, not a product bug (`docs/` is not in
`package.json` `files`, confirmed by `npm pack --dry-run`).

Fix (test-only, separate commit): the guard explicitly allow-lists
`docs/verification.md` and still rejects any other non-plan document under
`docs/`. Observed after the fix:
`node --test tests/client-static.test.js` → 11/11 pass;
`ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/client-static.test.js`
→ 11/11 pass; both full suites → 285/285 pass (the final table above).

## Dual-runtime fixture portability (test-only fix)

Before the fix, the same Electron Node 24 command on `278a756` produced
**284 tests, 270 pass, 14 fail**, all fourteen in
`tests/controller-restart.test.js`. Diagnosis: that file used
`const NODE = process.execPath`; under Electron `process.execPath` is inside
`/Applications/DeepSeek Harness.app`, so the Task 2 classifier correctly
treated the fixture process as protected DSH runtime and inferred no recipe.

Fix (commit `cea47e2`, test-only):

- `scripts/plain-node.mjs` resolves the first executable `node` on `PATH`
  outside `/Applications`, `/System` and `.app/Contents/` (falling back to
  `process.execPath` only when that itself is not protected). On this machine
  it resolves to `/Users/shibi/.nvm/versions/node/v20.18.3/bin/node`.
- `tests/controller-restart.test.js` uses `resolvePlainNode()` for its fake
  fixture command/executable instead of `process.execPath`.

Observed after the fix:

- `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/controller-restart.test.js`
  → 27 tests, 27 pass, 0 fail; `node --test tests/controller-restart.test.js`
  → 27 tests, 27 pass, 0 fail.
- Electron Node 24 full suite before adding e2e: 284 tests, 284 pass, 0 fail.
- PATH Node 20 full suite before adding e2e: 284 tests, 284 pass, 0 fail.

Production protection was not weakened (`src/classify.js` and `src/runtime.js`
are untouched). The real DSH protection tests still pass in both full runs,
for example:

```sh
node --test --test-name-pattern="protects the current DSH|tool-launched Vite|DSH advertised|protects the DSH" tests/classify.test.js
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test --test-name-pattern="protects the current DSH|tool-launched Vite|DSH advertised|protects the DSH" tests/classify.test.js
```

Observed in both runtimes: **3 matched tests, 3 pass, 0 fail** (the Vite
descendant-is-a-candidate test plus the current-DSH-pid/ancestor and
advertised-port/DSH-dir protection tests; other names are reported skipped by
`--test-name-pattern`, not by the normal full run).

## Real macOS end-to-end test

File: `tests/e2e-macos.test.js`, sharing the flow in `scripts/e2e-smoke.mjs`.
It uses the real `createMacScanner`, real `createController`, a real
`createRecipeStore` pointing at a temp file and
`buildRuntimeProtection({ env: process.env, execPath: process.execPath, ... })`
for the test process. The fixture project under
`<realpath(os.tmpdir())>/port-master-e2e-*/project` contains:

- `package.json`: `{ "name": "port-master-e2e-fixture", "private": true, "devDependencies": { "vite": "^5.4.0" } }`
  (minimal dev-service evidence);
- `server.js` launched with argv exactly `[NODE, 'server.js']`, binding
  `PORT` from `process.env.PORT` when present, otherwise the port stored in
  `configured-port.txt`; it serves HTTP 200 and closes on SIGTERM;
- `configured-port.txt` set to the one free port obtained by binding loopback
  port 0 (and checked free on both loopbacks). No ports `3000`/`5173` are
  assumed or hardcoded.

Verified flow and observed results:

1. External fixture spawned without `PORT` (so it reads `configured-port.txt`)
   is seen by `controller.getSnapshot()` as candidate `source=external`,
   project `port-master-e2e-fixture`, framework `vite`, on the original
   ephemeral port.
2. `controller.stopService({ targetId })` returns `ok=true`,
   `restartSaved=true`, `canRestart=true`, `reason=null`. The fixture PID is
   gone, the port is closed, and the persisted recipe on disk has
   `argv=[NODE, "server.js"]`, `cwd=<temp project>`, `port=<original>`.
3. `controller.restartRecipe({ recipeId })` returns `ok=true`,
   `requestedPort=actualPort=<original>`, `service.source=managed`. A new
   owned child (parent PID = test/script process) is listening on the original
   port, HTTP 200 is observed, and the snapshot lists the managed URL
   `http://localhost:<original>`.
4. The managed fixture is stopped (PID gone, original port free). A second
   owned fixture (occupant) is started with `PORT=<original>`. The recipe is
   restarted: the occupant stays alive and still answers HTTP 200 on the
   original port; the restarted recipe becomes `source=managed` on an actual
   port different from the original (env `PORT` override, argv unchanged),
   `actualPort === requestedPort`, `actualPort !== originalPort`, and both the
   service URL and saved recipe use the actual port. The snapshot lists the
   occupant as external on the original port and the new managed service on
   the actual port.

Full-suite result for this test: passes under Node 20 (**4203.7 ms** in the
final full run) and Electron Node 24 (**3825.2 ms** in the final full run);
standalone run `node --test tests/e2e-macos.test.js` passed in ~3.8–4.2 s. No
product defect was found and no production change was needed.

### Harness bug found while writing the test

The first run of the new e2e test failed one of the test's own assertions
(`managedStop.portFree` was `false`). The flow was correct; the helper later
computed `portFree` after the occupant had started on the original port. The
helper now records the managed-stop PID-gone/port-free booleans at stop time.
This was a test-observation bug, not a product bug.

## Standalone smoke script

File: `scripts/e2e-smoke.mjs` (`node scripts/e2e-smoke.mjs` runs the same
`runE2eFlow`, prints concise observations and exits non-zero on failure).
Exact commands and observed results on the verified tree:

### Node 20

```sh
node scripts/e2e-smoke.mjs
```

Exit 0, duration 3854 ms (process wall time ~3.9 s). Observed summary:

```text
Port Master macOS e2e smoke: PASS
  candidate: pid=81195 project=port-master-e2e-fixture framework=vite port=51676 source=external url=http://localhost:51676
  stop: ok=true restartSaved=true canRestart=true pidGone=true portFree=true argv=["/Users/shibi/.nvm/versions/node/v20.18.3/bin/node","server.js"]
  restart: ok=true requested=51676 actual=51676 source=managed pid=81445 parent=81193 url=http://localhost:51676
  port change: ok=true requested=51677 actual=51677 original=51676 occupantPid=81745 occupantAlive=true occupantHttp=200 source=managed url=http://localhost:51677
  cleanup: disposed=true fixturesGone=true portsFree=true ports=51676,51677 forcedKills=0
```

### Electron Node 24

```sh
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/e2e-smoke.mjs
```

Exit 0, duration 3790 ms (process wall time ~3.9 s). Observed summary:

```text
Port Master macOS e2e smoke: PASS
  candidate: pid=82145 project=port-master-e2e-fixture framework=vite port=51726 source=external url=http://localhost:51726
  stop: ok=true restartSaved=true canRestart=true pidGone=true portFree=true argv=["/Users/shibi/.nvm/versions/node/v20.18.3/bin/node","server.js"]
  restart: ok=true requested=51726 actual=51726 source=managed pid=82395 parent=82143 url=http://localhost:51726
  port change: ok=true requested=51727 actual=51727 original=51726 occupantPid=82694 occupantAlive=true occupantHttp=200 source=managed url=http://localhost:51727
  cleanup: disposed=true fixturesGone=true portsFree=true ports=51726,51727 forcedKills=0
```

Ephemeral ports and PIDs vary between runs; the values above are the ones
observed for the recorded run. Both runs chose the fixture Node from PATH
(`/Users/shibi/.nvm/versions/node/v20.18.3/bin/node`) even under Electron Node
24, never the protected DSH app executable.

### Cleanup evidence

Both runtimes reported `disposed=true fixturesGone=true portsFree=true` with
`forcedKills=0`; the controller's `dispose()` stopped managed children and the
direct owned fixtures exited on SIGTERM (SIGKILL fallback is implemented only
for stubborn owned fixtures and was not needed). A post-run check after both
smokes found:

- no `port-master-e2e-*` directories left under the temp root;
- none of the recorded fixture PIDs (`81195, 81445, 81745, 81844, 82145,
  82395, 82694, 82797`) present in `ps`;
- `lsof -nP -iTCP:51676 -iTCP:51677 -iTCP:51726 -iTCP:51727 -sTCP:LISTEN`
  returned no listeners;
- no process command line containing `port-master-e2e-`.

No unrelated process (including existing user Vite services) was signalled;
the occupant-survives-restart assertion and the controller's fresh-scan
allow-list are the direct evidence that only owned fixtures were acted on.
No external network was used and no `sudo` was run.

## Syntax, manifest and packaging checks

All commands below exited 0 on the verified tree:

```sh
node --check index.js && node --check client.js
for f in src/*.js src/scanner/*.js scripts/*.mjs tests/e2e-macos.test.js tests/controller-restart.test.js; do node --check "$f"; done
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --check scripts/e2e-smoke.mjs
```

Observed: entry points, all source/scanner modules and the changed
script/test files pass `--check` under Node 20; the smoke script also passes
Node 24 `--check`.

```sh
for f in locale/*.json package.json; do node -e "JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'))" "$f"; done
```

Observed: all JSON parses.

Manifest validation (exports and `files` targets exist, locales parse):

```text
exports: ., ./client, ./locale/*.json, ./icon
main: ./index.js | client: ./client.js | icon: ./icon.svg
dsh.bundle.patch: ./cordis.patch.yml | locale json: en.json, zh.json
files entries: 8 | missing: none
```

Package dry run:

```sh
npm pack --dry-run --json
```

Observed: exit 0, **24 files** would be packed; `has scripts=false
has tests=false has docs=false` (only `index.js`, `client.js`, `src/**`,
`locale/*.json`, `icon.svg`, `cordis.patch.yml`, `README.md`, `LICENSE`,
`package.json`). `scripts/` and `tests/` are not shipped.

```sh
git diff --check
```

Observed: exit 0, no whitespace errors.

## Not verified yet — pending explicit user approval

The bundle has **not** been installed into any DSH profile by Task 9. No
`plugin_manager install_bundle`, no profile file edit, and no change to
`~/.dsh` was made. The following remain pending and are **not claimed as
passed**:

- real DSH profile/bundle installation (including `application` and
  `cordis_inspect` confirmation of the registered `port-master` row and
  read-only tools);
- authenticated HTTP route dispatch through the DSH Host/Web bridge;
- the visible sidebar page in the real DSH GUI;
- light/dark themes and zh/en locale rendering in the live GUI;
- icon and package metadata rendering in DSH;
- end-to-end UX review in the installed app.

These require explicit user approval before any install or profile change.

## Final fix wave (post-review, 2026-12-26)

Scope: fix all five Important findings from
`.superpowers/sdd/2026-12-26-port-master/final-review.md` on
`feature/port-master-v1` at base `4adad41`. Code/test/README fix commit:
`aea0ed7` (`fix: resolve final review findings`). This section records the
verification of that commit; the Task 9 text above remains the historical
record of `4adad41` and is not retroactively changed. No dependency, package
manifest, locale metadata or profile changes; no install was performed.

### Findings → fixes → regression coverage

| Final-review finding | Fix | Added/changed tests |
| --- | --- | --- |
| 1. Restart recipes could save the listener cwd instead of the launch-root cwd | `src/classify.js` now records `launchCwd` from the identity-verified root process (`rootCwd ?? display cwd`); `src/recipes.js` infers recipes from `launchCwd` first and falls back to `cwd` only when no usable root cwd exists. Display/detail cwd stays listener-first. | `tests/classify.test.js`: root vs listener subdirectory cwd, plus fallback when the root has no usable cwd (+2). `tests/recipes.test.js`: inference uses launch cwd and ignores an unusable launch cwd (+2). `tests/controller-restart.test.js`: external `npm run dev` at `mono` with listener in `mono/web`; stop saves `cwd=mono`, restart spawns with `cwd=mono` (+1). |
| 2. Page omitted DSH's macOS top clearance | `.port-master .pm-shell` top padding is now `calc(28px + var(--dsh-frame-top-clearance, 0px))`; no new colors. | `tests/client-static.test.js`: asserts the exact padding contract and 0px fallback (+1). |
| 3. Stop confirmation omitted extra ports/addresses | New pure client helper `stopAddressesOf(service)` derives the primary URL plus one address per additional observed port (same scheme/host); both stop and force-stop dialog bodies now use `{urls}` joined by the localized `list.separator` (`、` / `, `). | `tests/client-logic.test.js`: VM logic test for single-port, multi-port, 127.0.0.1, https, malformed/missing URLs (+1). `tests/client-static.test.js`: zh/en `stop.body`/`stop.forceBody` use `{urls}`, separator and dialog wiring (+1). |
| 4. Scanner failure during dispose skipped terminating managed children | `terminateManagedRecords` now falls back when its pre-kill scan fails: it signals only the live direct child PID proven by the still-live Node child handle, still SIGTERM→bounded SIGKILL. Stale `knownTree` descendants are never signalled without a fresh identity check. `dispose` marks records gone only when no unverified descendants remain; `cancelStart` under a failed scanner reports `stop-unconfirmed` after terminating the live child instead of silently succeeding. | `tests/controller-restart.test.js`: scanner rejects during `dispose`, live managed child terminated, recycled/unverified PID untouched and never signalled (+1); `cancelStart` scanner-failure path terminates the live starting child but returns `stop-unconfirmed` and keeps the recipe out of recents (+1). Existing dispose, cancel, force and PID-recycling tests still pass. |
| 5. Failed post-restart recipe update was silent | `updateRecipeAfterLaunch` now returns `{saved, warning}`; `restartRecipe` keeps existing `recipeSaved` semantics and adds `recipeSaveWarning: {code, message}` while `ok:true` (codes `recipe-store-write-failed` / `recipe-store-unavailable`). Client `restartSuccessStatus` keeps the success copy/actual URL and adds a localized warning detail (`status.restartedNotSaved`, zh/en) with a warning-accented status style. | `tests/controller-restart.test.js`: fallback 4100→4101 with failing upsert returns `ok:true`, `recipeSaved:false`, warning, new port running, old occupant alive and old persisted port unchanged (+1); missing upsert returns the unavailable warning (+1). `tests/client-logic.test.js`: warning present/absent and missing-URL cases (+1). `tests/client-static.test.js`: wiring, zh/en copy, warning tone CSS (+1, same test as finding 3's static check). |

Test count: **285 → 298** (+13). New file `tests/client-logic.test.js`
executes `client.js` in a `node:vm` context with a stub module loader and a
minimal React stand-in to test only the pure helpers above; it does not
render React or a DOM. `tests/client-static.test.js` remains file-level
contract checking. Neither can prove the appearance or behavior of the page
inside an installed DSH desktop app.

### Observed results on `aea0ed7` (macOS / darwin)

| Runtime | Exact command | Observed |
| --- | --- | --- |
| PATH Node 20.18.3 | `npm test` | **298 tests, 298 pass, 0 fail, 0 skipped**, exit 0, duration 4285.5 ms (includes the real macOS e2e test) |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **298 tests, 298 pass, 0 fail, 0 skipped**, exit 0, duration 3965.0 ms |
| PATH Node 20.18.3 | `node scripts/e2e-smoke.mjs` | exit 0, `Port Master macOS e2e smoke: PASS`, duration 3860 ms; stop `restartSaved=true`, restarts on 56528, port-change restart on 56529 with occupant alive/HTTP 200, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/e2e-smoke.mjs` | exit 0, PASS, duration 3788 ms; same flow on ephemeral ports 56622/56623, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| PATH Node 20.18.3 | `node scripts/plain-node.mjs`-resolved fixture; `node --check client.js` and `node --check` over `index.js`, `src/*.js`, `src/scanner/*.js`, `scripts/*.mjs`, `tests/*.test.js` | all exit 0 |
| PATH Node 20.18.3 | JSON parse of `locale/*.json` and `package.json`; `git diff --check` | all exit 0, no whitespace errors |

Re-run on the docs commit `1c2f1e9` (identical runtime/source files, only this
record added): Node 20 `npm test` **298/298 pass**, 4297.2 ms; Electron Node
24 full suite **298/298 pass**, 3978.1 ms; `node scripts/e2e-smoke.mjs` PASS,
3893 ms on ephemeral ports 57314/57315 with `disposed=true fixturesGone=true
portsFree=true forcedKills=0`; `node --check client.js` and
`git diff --check HEAD~2..HEAD` exit 0.

The real macOS e2e flow still uses a direct `node server.js` fixture (root
and listener cwd are the same directory), so it does not by itself exercise
differing root/listener cwds; that case is covered by the classify,
recipe-inference and controller tests above. The e2e flow confirms that the
changed recipe/controller behavior did not regress real stop/restart,
port-fallback, occupant-survival or dispose cleanup.

### Residual limits / not verified

- The dispose fallback is deliberately best-effort and safety-first: without
  a successful scan it can signal only the live direct child handle. It never
  signals descendants known only from the last scan (their PIDs may have been
  recycled). If the direct root already exited while descendants survive and
  the scanner is still failing, those descendants are not terminated; records
  with such unverified descendants remain attached rather than being claimed
  gone. Normal (scanner-healthy) dispose still terminates and verifies the
  whole managed tree.
- The save warning depends on the new `recipeSaveWarning` field; it is shown
  alongside the success status and never relabels the start as failed.
- `--dsh-frame-top-clearance` is asserted only as a CSS contract here; actual
  overlap-free rendering in the installed macOS DSH desktop, real profile
  installation, authenticated route dispatch, visible sidebar entry, live
  light/dark themes and real keyboard/focus behavior remain **unverified and
  are not claimed**. They require explicit user approval before any install.

## Residual fix round after scoped re-review (2026-12-26)

Scope: the user authorized one additional small fix round for the two residual
findings in the scoped re-review of the final fix wave. Fix commit `9adf771`
(`fix: guard fallback force escalation and cancel verification`) on
`feature/port-master-v1`, on top of `62c19fc`. Only `src/controller.js`,
`tests/controller-restart.test.js` and this verification record changed; fixes
1, 2, 3 and 5 from the prior wave are untouched, and no install/profile changes
were made.

### Residual findings → fixes → regression coverage

| Re-review finding | Fix | Added regression tests (`tests/controller-restart.test.js`) |
| --- | --- | --- |
| 1. Dispose fallback could force-escalate numeric remaining PIDs without rechecking the child handle; a direct child that exits and has its PID reused during the grace period could be SIGKILLed as a stranger. | `terminateManagedRecords` still only SIGTERM→grace→force, but in the scanner-failure fallback the force step now uses `fallbackForcePids(records, remaining)`: it recomputes `liveManagedChildPid` right before escalation and targets only PIDs still proven by a live direct child handle. A numeric `remaining` entry whose child handle has exited (or whose PID was recycled) is dropped; no force call is made for it. The normal scanner-healthy path is unchanged. | “dispose fallback never force-signals a direct child pid recycled during the grace period”: managed root `5000` plus tracked descendant `5001`; during the first grace the root emits exit and PID `5000` is reused by `/usr/bin/unrelated`; asserts only one control call (`[5000]`, force false), no force call, recycled `5000` untouched, `5001` not blind-signalled, recipe hidden while the tracked descendant survives, and a later healthy `dispose()` stops only `5001` while the recycled stranger survives. |
| 2. `cancelStart` after a failed pre-kill scan computed verification from a null `beforeState`; if the post-kill scan recovered it saw no survivors, marked the record gone and could return success/promote the recipe while tracked descendants survived. | `cancelStartUnlocked` now branches on `termination.beforeState`: healthy path unchanged; fallback path verifies against `knownManagedTree(records)` built from each record's last identity-verified `knownTree` (same `startedAt` matching; a recycled PID with a different start is not a survivor, unknown identity is conservative), cached `knownPorts` (recorded in `trackOwnedTree` from listeners on identity-verified tracked PIDs), `actualPort`, and the launch's `requestedPort`. `pidsStillPresent` and `portsStillListening` run on that data; if anything survives or a known owned port is still held it returns `ok:false, code:'still-running'` and never calls `markManagedGone`, so the record stays attached, recipe stays hidden/not promoted and later cleanup can finish. | (a) “cancelStart fallback verification detects a surviving tracked descendant after the scanner recovers”: timed-out start with tracked descendant `5001`; pre-kill scan rejects, fallback terminates root `5000`, scan recovers for verification; asserts `ok:false`, `still-running`, `stillRunning:true`, `5001` alive, recipe not in recent, starting record still tracked; a later healthy `cancelStart` stops `5001` and succeeds. (b) “... detects a still-held known owned port ...”: ready managed service on `4100`; fallback stops root, scanner recovers with an unrelated process `6000` listening on `4100`; asserts `ok:false`/`still-running`, `6000` untouched, recipe hidden; after releasing `4100`, healthy `cancelStart` succeeds and promotes the recipe. (c) “... detects a late listener on the requested launch port ...”: timed-out start; an untracked descendant `5002` begins listening on the requested port `4100` after the timeout; fallback stops the root, scanner recovers; asserts `ok:false`/`still-running`, `5002` not signalled blind, recipe hidden, record still tracked. |

Test count: **298 → 302 (+4)**, all in `tests/controller-restart.test.js`.
The prior wave's fixes 1, 2, 3 and 5 and their tests are unchanged and still
pass.

### Observed results on `9adf771` (macOS / darwin)

| Runtime | Exact command | Observed |
| --- | --- | --- |
| PATH Node 20.18.3 | `npm test` | **302 tests, 302 pass, 0 fail, 0 skipped**, exit 0, 4671.2 ms (includes real macOS e2e test) |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **302 tests, 302 pass, 0 fail, 0 skipped**, exit 0, 3834.5 ms |
| PATH Node 20.18.3 | `node scripts/e2e-smoke.mjs` | exit 0, `Port Master macOS e2e smoke: PASS`, 4019 ms, ephemeral ports 64114/64115, occupant alive/HTTP 200, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| PATH Node 20.18.3 | `node --check client.js`, `node --check src/controller.js`, `git diff --check` | all exit 0 |

Re-run on the docs commit after `360b5e6` (only this record added): Node 20
`npm test` **302/302 pass**, 5103.4 ms; Electron Node 24 full suite
**302/302 pass**, 4082.2 ms; `node scripts/e2e-smoke.mjs` PASS, 3950 ms
(ports 64880/64881, `disposed=true fixturesGone=true portsFree=true
forcedKills=0`); Electron smoke PASS, 3852 ms (ports 64956/64957, same clean
cleanup).

### Residual behavior notes

- The fallback still only signals PIDs whose identity is proven without a
  fresh scan (live direct child handles during kill/escalation; identity-match
  verification after the scanner recovers). It deliberately does not signal
  unverified descendants or a recycled numeric PID; `cancelStart` now reports
  `still-running`/`stop-unconfirmed` instead of claiming cleanup when the
  tracked tree or known owned ports cannot be verified gone.
- `dispose` remains best-effort when the scanner is down (it cannot terminate
  unverified descendants); records with tracked descendants stay attached.
- The known-ports check is conservative: if an unrelated process currently
  holds the launch's requested/observed port, cancellation reports
  `still-running` rather than claiming the port was released.
- No real DSH profile install or installed-GUI verification was performed in
  this round either; those remain pending explicit user approval and are not
  claimed.

## Retention fix after third re-review (2026-12-26)

Scope: one Important finding from the re-review of the residual fix round
(the two original residual findings were confirmed addressed). Fix commit
`de9ffe8` (`fix: retain records across snapshots while known owned ports are
held`) on `feature/port-master-v1`, on top of `f4bc891`. Only
`src/controller.js`, `tests/controller-restart.test.js` and this record
changed; no client, recipe, manifest, locale, profile or install changes.

### Finding → fix → regression coverage

Finding: the new port-only `cancelStart` verification returned `still-running`,
but `buildPublicSnapshot` immediately called `reconcileManaged`. In the real
fallback the signalled root has emitted `exit`, so `record.exited` is true;
`reconcileManaged` detached retained records with no live tracked PID, and
`recordTreeHasLivePid` checked only known PIDs, not known owned ports. The
record was therefore lost while building the very snapshot reported as
unresolved, `activeRecipeIds` stopped hiding its recipe, the recipe could
reappear in `recent`, and later cleanup could not find the record. Existing
port-only tests masked this because the fake control removed the root without
emitting the child's exit event.

Fix (`src/controller.js`):
- Added `knownRecordPorts(record)` (known observed listener ports on
  identity-verified tree members, `actualPort`, and `launch.requestedPort`) and
  `knownOwnedPortStillHeld(record, state)` (true when the fresh scan still has
  a listener on any of those ports; conservative `true` for a malformed/missing
  listener list). `knownManagedTree` now reuses `knownRecordPorts`.
- `reconcileManaged` now keeps a retained exited/error record attached when
  either an identity-verified tracked PID is still alive **or** a known owned
  port is still held in the current scan. Only when a fresh scan shows both the
  verified tracked tree gone and the known owned ports free does it clear
  retention and detach. Retained records stay in `managedByRecipe`, so
  `activeRecipeIds` keeps their recipe hidden across snapshots and later
  `cancelStart`/`dispose` can still find them.
- This is strictly more conservative retention; healthy `stopService`,
  healthy `cancelStart`, `disposeUnlocked` and verified-success
  `markManagedGone` detach rules are unchanged and still proof-gated.

Tests updated (`tests/controller-restart.test.js`, count unchanged at 302):
- Added `exitFakeChild(child, code)` helper that sets `exitCode`, emits real
  `exit` then `close` (so `record.exited`/`record.closed` become true and the
  child handle is no longer live).
- “cancelStart fallback verification detects a surviving tracked descendant
  after the scanner recovers”: the fake root now emits exit/close during
  termination; asserts no recent promotion, a second `getSnapshot()` still
  keeps the recipe hidden (durable retention while the tracked descendant
  lives), then healthy `cancelStart` kills `5001` and the recipe returns to
  recents. Removed the stale `starting` assertion (an exited root is no longer
  listed as starting).
- “... detects a still-held known owned port ...”: root emits exit/close;
  unrelated `6000` holds `4100`; asserts no recent promotion in the mutation
  snapshot and in a second `getSnapshot()`, `starting` is empty, then after
  releasing `4100` a healthy `cancelStart` succeeds and promotes the recipe.
- “... detects a late listener on the requested launch port ...”: root emits
  exit/close; untracked `5002` holds requested `4100`; asserts no recent
  promotion in the mutation snapshot and a second `getSnapshot()`, `starting`
  empty, then after releasing `5002` a healthy `cancelStart` succeeds and the
  recipe returns to recents.
- Observed red before the fix: both port-only tests failed (`recent`
  contained the recipe because the exited record was detached during the
  mutation snapshot); after the fix all three pass.

Re-run on the docs commit after `86d3bbd` (only this record added): Node 20
`npm test` **302/302 pass**, 4585.1 ms; Electron Node 24 full suite
**302/302 pass**, 4038.0 ms; `node scripts/e2e-smoke.mjs` PASS, 3890 ms
(ports 58528/58529, `disposed=true fixturesGone=true portsFree=true
forcedKills=0`); Electron smoke PASS, 3870 ms (ports 58574/58575, same clean
cleanup); `node --check client.js`, `node --check src/controller.js` and
`git diff --check HEAD~2..HEAD` exit 0.

### Observed results on `de9ffe8` (macOS / darwin)

| Runtime | Exact command | Observed |
| --- | --- | --- |
| PATH Node 20.18.3 | `npm test` | **302 tests, 302 pass, 0 fail, 0 skipped**, exit 0, 4787.8 ms (includes real macOS e2e test) |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **302 tests, 302 pass, 0 fail, 0 skipped**, exit 0, 4177.5 ms |
| PATH Node 20.18.3 | `node scripts/e2e-smoke.mjs` | exit 0, `PASS`, 3980 ms, ports 57711/57712, occupant alive/HTTP 200, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/e2e-smoke.mjs` | exit 0, `PASS`, 3947 ms, ports 57779/57780, same clean cleanup |
| PATH Node 20.18.3 | `node --check client.js`, `node --check src/controller.js`, `git diff --check` | all exit 0 |

### Residual behavior notes (retention round)

- A retained exited record stays attached and its recipe hidden for as long as
  a known owned listener port is held in the latest healthy scan. Once a later
  scan proves the tracked tree gone and owned ports free, reconciliation
  releases retention; an explicit healthy `cancelStart`/`dispose` can also
  finish cleanup and mark it gone. No healthy stop/cancel/verified-success
  path was weakened.
- Because retention is port-based, an unrelated process holding the
  requested/observed port keeps the recipe hidden until that port is free
  (conservative, same as the verification check). Verified cleanup by a
  healthy cancel/dispose still removes the record even if the unrelated holder
  is merely ignored once owned ports are free.
- No real DSH profile install or installed-GUI verification was performed in
  this round; those remain pending explicit user approval and are not claimed.

## Post-review installation (user-approved) — GUI verification still pending

After the residual re-review passed with no open code findings, the user
explicitly authorized installing the local bundle into the current desktop
profile and performing real UI verification. The host `plugin_manager`
`install_bundle` action was called with this workspace as the target:

- Result: `stage: "enable"`, `enabled: true`, `changed: true`,
  `application: "applied"`, `bundle: "dsh-port-master"`, version `0.1.0`,
  `warnings: []`.
- `plugin_manager list_bundles` shows `dsh-port-master` as `official: false`,
  `availability: "profile"`, `version: "0.1.0"`, `enabled: true`,
  `installed: true`, `source: "link:/Users/shibi/Documents/cursor-test/dsh-port-master"`,
  with row `port-master`.
- The profile link is
  `~/.dsh/profiles/desktop/node_modules/dsh-port-master` → this checkout.
- `cordis_inspect` Host `Tool.listTools` on the running installation lists
  both `port_master_scan` and `port_master_check_port`.
- The prompt section registered by the bundle was observed active in the next
  session step (the bilingual instruction to check an intended development
  port and let the user decide conflicts in 端口管家).
- Historical earlier statements in this record that no install was performed
  describe those earlier rounds only. This section supersedes them for the
  current profile state.

### Real GUI checks not yet completed

- Opening the runtime URL in a separate browser reached DSH's authenticated
  "Connect to this Host" screen. No credential/token was guessed, searched
  for, or bypassed; that browser space was closed.
- Computer Use access to the running DeepSeek Harness window was requested,
  but the approval prompt timed out without a user response. Per the tool's
  rules it was not retried without the user's renewed permission. No
  screenshot or accessibility-based GUI inspection was obtained.
- Therefore the following remain **not verified**: plugin manager display
  title/description/icon, sidebar entry, visible page/top clearance, light and
  dark themes, zh/en locale rendering, modal focus/escape behavior, real
  authenticated route dispatch from the page, actual stop/restart buttons in
  the installed UI, and the UI/UX review. Static contracts and pure-function
  tests do not substitute for these.
- The bundle is installed and active in the current desktop profile. Automated
  testing and the real process-level macOS e2e do not depend on the pending
  permission prompt; the live UI checks remain open for the next user turn
  once desktop access is allowed.

## Persistent unresolved-state fix after fourth re-review (2026-12-26)

Scope: one Important retry-path finding from the scoped re-review of the
retention fix (the retention fix itself was confirmed addressed). Fix commit
`ff8e0e9` (`fix: persist unresolved fallback state across healthy retries`)
on `feature/port-master-v1`, on top of `9c9b6e3`. Only `src/controller.js`,
`tests/controller-restart.test.js` and this record changed; no client, recipe,
manifest, locale, profile or install changes.

### Finding → fix → regression coverage

Finding: after a fallback `cancelStart` returned `still-running` and retention
kept the record, a healthy retry recomputed only identity-verified PIDs.
`terminateManagedRecords` saw `pids.length === 0`, returned `confirmed:true`
without terminating anything, and because `beforeState` was now non-null
`cancelStartUnlocked` verified `oldPorts` only via `managedListenerPorts`
(tracked PIDs). An untracked late listener on the requested port (the `5002`
case) was missed, `portStillHeld` was false, and `markManagedGone` ran while
the survivor was alive: the call returned `ok:true`, the recipe became recent,
and the record was no longer tracked.

Fix (`src/controller.js`):
- Added a persistent record field `unresolvedFallback` (initialized `false`).
  `terminateManagedRecords` sets it on every record whenever its pre-kill scan
  fails and the live-handle fallback is used. `markManagedGone` clears it only
  when cleanup is verified (or an explicit safe path completes).
- `cancelStartUnlocked` now runs the known-tree/known-owned-port verification
  (`knownManagedTree`: identity-verified `knownTree` pids plus
  `knownPorts`/`actualPort`/`launch.requestedPort`) whenever either the
  pre-kill scan was unavailable **or** any record is persistently marked
  `unresolvedFallback`. A healthy retry therefore still signals only
  identity-verified tracked pids, never an untracked holder; it returns
  `ok:false, code:'still-running'` and retains the record/recipe while any
  known owned port remains held, and clears/detaches only once the fresh
  verification scan proves the known tree and owned ports gone.
- `disposeUnlocked`: records never marked unresolved keep the existing healthy
  dispose behavior exactly. Previously unresolved fallback records are cleared
  only after a fresh verification scan of their known tracked identities and
  owned ports (in both confirmed and unconfirmed healthy outcomes); a
  scanner-failure fallback dispose now keeps all records attached instead of
  claiming cleanup without proof.
- Normal healthy `stopService`, healthy `cancelStart` for never-unresolved
  records and healthy `dispose` for never-unresolved records are unchanged.

Tests (`tests/controller-restart.test.js`; count **302 → 303**, +1):
- Updated “cancelStart fallback verification detects a still-held known owned
  port after the scanner recovers”: after the fallback `still-running` and
  hidden-snapshot checks, a healthy retry is now issued while unrelated `6000`
  still holds `4100`; asserts `ok:false`, `code:'still-running'`,
  `stillRunning:true`, control only ever signalled `[5000]`, `6000` alive,
  recipe hidden in the retry snapshot and a subsequent `getSnapshot()`, record
  retained; only after removing `6000` does a healthy retry return `ok:true`
  and promote the recipe to recents.
- Updated “cancelStart fallback verification detects a late listener on the
  requested launch port after the scanner recovers”: after the fallback
  outcome, a healthy retry is issued while untracked `5002` is still listening
  on `4100`; asserts `ok:false`/`still-running`, control pids still `[5000]`,
  `5002` alive and unsignalled, recipe hidden in the retry snapshot and a
  second `getSnapshot()`, record retained; only after removing `5002` does a
  healthy retry return `ok:true` and restore the recipe to recents.
- Added `healthy dispose keeps an unresolved fallback record until known owned
  ports are verified free` (+1 test): fallback cancel leaves untracked `5002`
  on requested `4100`; a healthy `dispose()` while held leaves `5002` alive,
  keeps the record tracked and recipe hidden; after removing `5002`, a second
  healthy `dispose()` clears the record and the recipe appears in recents.
- The tracked-descendant recovery test continues to exercise a healthy retry
  (which stops verified `5001` and then succeeds) with a genuinely exited root.
- Observed red before the fix: both port-holder retry tests failed because the
  healthy retry returned `ok:true` while the holder was alive and the recipe
  reappeared in recents. After the fix all tests pass.

Re-run on the docs commit after `af06fa1` (only this record added): Node 20
`npm test` **303/303 pass**, 4591.6 ms; Electron Node 24 full suite
**303/303 pass**, 4015.3 ms; `node scripts/e2e-smoke.mjs` PASS, 3956 ms
(ports 50249/50250, `disposed=true fixturesGone=true portsFree=true
forcedKills=0`); Electron smoke PASS, 3833 ms (ports 50316/50317, same clean
cleanup); `node --check client.js`, `node --check src/controller.js` and
`git diff --check HEAD~2..HEAD` exit 0.

### Observed results on `ff8e0e9` (macOS / darwin)

| Runtime | Exact command | Observed |
| --- | --- | --- |
| PATH Node 20.18.3 | `npm test` | **303 tests, 303 pass, 0 fail, 0 skipped**, exit 0, 4592.1 ms (includes real macOS e2e test) |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **303 tests, 303 pass, 0 fail, 0 skipped**, exit 0, 3999.1 ms |
| PATH Node 20.18.3 | `node scripts/e2e-smoke.mjs` | exit 0, `PASS`, 3905 ms, ports 49339/49340, occupant alive/HTTP 200, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/e2e-smoke.mjs` | exit 0, `PASS`, 3814 ms, ports 49432/49433, same clean cleanup |
| PATH Node 20.18.3 | `node --check client.js`, `node --check src/controller.js`, `git diff --check` | all exit 0 |

### Residual behavior notes (persistent unresolved-state round)

- The unresolved flag is persistent per record and survives snapshots and
  healthy retries; it is cleared only when cleanup is verified by a fresh scan
  (cancel success or unresolved dispose verification) or by an explicit
  verified-safe path.
- Verification remains conservative: an untracked or unrelated holder of a
  known/requested/actual owned port keeps the record retained and hidden; the
  holder is never signalled. A scanner-failure `dispose()` now leaves affected
  records attached rather than claiming cleanup without proof.
- No real DSH profile install or installed-GUI verification was performed in
  this round; those remain pending explicit user approval and are not claimed.

## UX copy and accessibility fix round after installed-UI review (2026-12-26)

Scope: six should-fix findings and two minor accessibility polish items from
the independent review of the installed-UI screenshots (screenshots 01–13;
the review had no blocking finding). Commits `693fb9d` (`fix: polish Port
Master UX copy and accessibility`) and `179be65` (`fix: explain port changes
using the saved start method port`) on `feature/port-master-v1`, on top of
`7e21c65`. Changed: `client.js`, `locale/en.json`, `locale/zh.json`,
`README.md`, `tests/client-logic.test.js`, `tests/client-static.test.js` and
this record. No `src/`, `index.js`, manifest, dependency, profile or install
changes; no CUA or live-DSH recheck was performed in this round.

### Findings → fixes → coverage

1. **English plurals.** Added a pure `pluralKey(base, count)` helper that
   chooses `.one` or `.other`, and a singular/plural key pair in both
   dictionaries for `header.ignored`, `duration.minutes|hours|days`,
   `time.secondsAgo|minutesAgo|hoursAgo|daysAgo` and `card.extraPorts`.
   English now reads `1 minute`, `about 1 hour`, `about 1 day`,
   `1 day ago`, `1 other local program is not shown.` and `Also uses port
   5174` (plural `Also uses ports 5174 · 5175`); Chinese keeps its existing
   wording under both keys. `formatDuration`, `timeAgo`, the ignored-count
   notice and the extra-ports line choose copy through `pluralKey`.
   Coverage: logic test "counted English durations, relative times, and
   ignored counts have singular forms"; static test "every counted duration,
   relative time, and ignored count has both plural keys".
2. **Changed-port explanation.** `restartSuccessStatus(result, savedPort)`
   now returns a `details` array. `restartExpectedPort` uses the clicked
   Recently stopped entry's saved port (`entry.port`) when it is a valid
   port, falling back to `result.requestedPort`; when the valid observed
   `actualPort` differs, a `status.restartedPortChanged` detail names the
   expected port and the URL produced only by `actualUrlFromResult` (never
   the requested/expected port). A `recipeSaveWarning` adds
   `status.restartedNotSaved` to the same array, so both explanations stay
   visible. `StatusNotice` renders each detail as its own
   `.pm-status-detail` paragraph inside the existing `role="status"`
   region. `confirmRestart` passes `entry.port`.
   - Important live-flow detail: in the controller's real port-change flow
     `requestedPort === actualPort` because the controller selects the new
     target port (`e2e-smoke` prints `requested=59082 actual=59082
     original=59081`). The review's 55642→55643 case is therefore detected
     from the recent entry's saved `port`; `requestedPort` remains the
     fallback when no saved port is supplied. Same-port success remains the
     brief `status.restarted` message with no details.
   - Coverage: logic tests for same port, requested/actual mismatch,
     snapshot-derived and port-only observed addresses, the saved-port live
     flow (including invalid saved port fallback), and changed-port plus
     save-warning; static test checks the helper, `entry.port` call site,
     observed-URL params and both rendered detail paths. The existing
     `detailKey` stop-result path is unchanged.
3. **Restart expectation before stopping.** `stop.note` is now "Port Master
   will try to remember how to start this. If it can’t be saved (for example,
   the command contains sensitive information), you won’t be able to restart
   it here after stopping." / "端口管家会尝试记住这次启动方式。若无法保存（例如
   命令含敏感信息），结束后将不能在这里重新开启。" It is rendered in both
   the initial and force confirmation stages. The force body says "after a
   short wait" / "等待几秒后" and no longer uses "grace period" / "宽限期".
   Coverage: static test "save-safety copy is explicit and forgetting names
   the saved start method".
4. **Plain language in primary, safety and error copy.** English dictionary
   values no longer contain `recipe`, `listener`, `grace`, `handle(s)` or
   `argv`; Chinese values no longer contain 监听 / 宽限期 / 日志尾部 / 句柄 /
   环境变量 / 启动记录存储. Examples: `header.ignored` → "other local
   programs" / "其他本地程序"; `card.extraPorts` → "Also uses port …" /
   "还占用端口：…"; `logs.show` → "View log" / "查看日志"; "Recipe storage"
   → "Saved start methods"; `stop.forceBody` → "after a short wait" /
   "等待几秒后". Keys and error mappings are unchanged; both dictionaries
   still have identical key sets. Coverage: the dictionary-value scan in the
   static plural test plus targeted copy assertions above.
5. **Benefit-first metadata and English README guide.** `locale/en.json` and
   `locale/zh.json` `meta.description` are now four sentences each and cover
   local websites/services, address and memory, confirmation, reopening a
   saved service with the address actually found, macOS only, no automatic
   stopping of other services/starting, and that model tools can check ports
   but cannot stop or start services. They no longer say "read-only model
   tools", "cleaned up automatically", "handle", "environment variables" or
   "log excerpts". `README.md` gains a substantive `## English` guide
   (Overview; Install and use; Safety and limits; Configuration; Data and
   privacy; Verification and removal) before the existing Chinese reference,
   with the safety limits and warnings retained. The top install-status line
   was left unchanged because the live GUI recheck is pending; the controller
   will update it after reinstalling/reloading and rechecking.
   Coverage: the rewritten locale metadata static test (2–4 sentences, length
   bounds, banned jargon, required claims) and README checks for the English
   headings, warnings, config fields, data path and placement before `## 安装`.
6. **Forget names its object.** Trigger/progress/confirmation copy is now
   "Forget start method" / "忘记启动方式" (and "Forgetting start method…" /
   "正在删除启动方式…"). The dialog title and body say the saved start method
   is deleted and the service cannot be reopened here afterward; the success
   result says the same (its consequence was added by the scoped correction
   commit `b8e9a02`, after a scoped review found it missing). Cancel still
   gets `data-autofocus`; the shared Modal keyboard and focus logic is
   unchanged. Coverage: static copy assertions; existing dialog/focus static
   checks still pass.
7. **Accessibility polish.** Each per-card action has a project-aware
   `aria-label` while the visible label stays plain: `card.stopLabel`
   ("Stop service for “{project}”" / "结束「{project}」的服务"),
   `starting.cancelLabel`, `recent.restartLabel`, `recent.forgetLabel`.
   The Details and log disclosure summaries now have `min-height: 36px` and
   `padding: 8px 2px`, leaving the native `<summary>` marker and keyboard
   behavior intact. Coverage: static test "per-card action labels include
   their project and disclosure targets have room", plus the existing focus
   and dialog contract tests.

### Test counts and observed results

Test count grew **303 → 309 (+6)**: `tests/client-logic.test.js` 2 → 5 (+3)
and `tests/client-static.test.js` 13 → 16 (+3). No other suite changed.
Observed red before implementation: the new logic tests failed with
`pluralKey is not defined` and with the old single `detailKey` result shape;
after implementing, both client test files pass (21/21).

| Runtime | Exact command | Observed on `179be65` (macOS / darwin) |
| --- | --- | --- |
| PATH Node 20.18.3 | `npm test` | **309 tests, 309 pass, 0 fail, 0 skipped**, exit 0, 4291.0 ms (includes the real macOS e2e test) |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **309 tests, 309 pass, 0 fail, 0 skipped**, exit 0, 3874.3 ms |
| PATH Node 20.18.3 | `node scripts/e2e-smoke.mjs` | exit 0, `PASS`, 3823 ms, ports 59081/59082, `port change: requested=59082 actual=59082 original=59081`, occupant alive/HTTP 200, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| PATH Node 20.18.3 | `node --check client.js`; `git diff --check` | exit 0; no syntax or whitespace errors |

The e2e smoke's `requested=59082 actual=59082 original=59081` line is why the
saved recent-entry port (not only `requestedPort`) is needed for the live
changed-port explanation. No live installed-UI recheck was performed here:
the screenshots and final live verification after this change are the
controller's responsibility. Static and pure-function tests do not prove
rendered visual appearance, real focus behavior, or the final installed DSH
theme result.

Re-run after this record was added (code unchanged, docs-only tree):
Node 20 `npm test` 309/309 pass, 4782.9 ms; Electron Node 24 full suite
309/309 pass, 4021.4 ms; `node scripts/e2e-smoke.mjs` PASS, 3900 ms
(ports 59942/59943, `port change: requested=59943 actual=59943
original=59942`, `disposed=true fixturesGone=true portsFree=true
forcedKills=0`); `node --check client.js` and `git diff --check` exit 0.

## Scoped UX copy corrections after review (2026-12-26)

A scoped review of the UX copy round confirmed findings 1–5 and both
accessibility polish items addressed, with no Important regression. It found
finding 6 incomplete (the post-forget success status omitted the consequence)
and raised two wording-accuracy issues plus one test-guard threshold. Fix
commit `b8e9a02` (`fix: complete forget consequence and port wording
accuracy`) on top of `780a2c5`; only `client.js`, `README.md`,
`tests/client-static.test.js` and this record changed. No backend, API,
manifest, profile or install changes; no CUA or live-DSH recheck.

- `status.forgot` now carries the consequence in both languages: zh
  "已删除「{project}」的启动方式，之后不能在这里重新开启这项服务。"; en
  "Deleted the saved start method for “{project}”. You can’t reopen this
  service here afterward." The static copy test now requires both the
  deletion wording and the cannot-reopen-here consequence. The finding 6
  entry above was completed by this commit.
- `status.restartedPortChanged` now says the port "was unavailable" /
  "当时不可用" instead of "was in use" / "当时被占用". The controller can skip
  a saved port because it is configured-protected, low, a DSH port, or a
  failed probe, not only because a listener occupies it; the broader wording
  is truthful in every skip case. The English and Chinese README mentions
  were updated to match, and the static copy assertions now require the new
  wording.
- The README English overview no longer implies Port Master never ends
  anything without confirmation. It now says it never ends a service started
  another way without confirmation, never stops unrelated services, only
  cleans up services it started itself when the plugin is disabled or DSH
  exits normally, and never starts anything unless asked. The static test
  requires the corrected wording and rejects the old absolute sentence. The
  Force-stop text is unchanged (it remains accurate).
- The disclosure hit-target static threshold now requires `min-height: 36px`
  to match the CSS, instead of the previous `>= 32px` guard.

Observed red before these copy fixes: the strengthened `client-static`
assertions failed in "README explains install, usage, safety, limits,
configuration, data path, verification, and removal", "stop confirmation
discloses every address and restart success surfaces a recipe save warning",
and "save-safety copy is explicit and forgetting names the saved start
method" on the old README overview, port wording and forget consequence.
After the fixes: `node --test tests/client-logic.test.js
tests/client-static.test.js` → **21/21 pass**. The test count remains
**309** (assertions were strengthened; no new cases).

| Runtime | Exact command | Observed on `b8e9a02` (macOS / darwin) |
| --- | --- | --- |
| PATH Node 20.18.3 | `npm test` | **309 tests, 309 pass, 0 fail, 0 skipped**, exit 0, 4700.6 ms (includes the real macOS e2e test) |
| Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **309 tests, 309 pass, 0 fail, 0 skipped**, exit 0, 4118.2 ms |
| PATH Node 20.18.3 | `node scripts/e2e-smoke.mjs` | exit 0, `PASS`, 4008 ms, ports 57551/57552, `port change: requested=57552 actual=57552 original=57551`, occupant alive/HTTP 200, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| PATH Node 20.18.3 | `node --check client.js`; `git diff --check` | exit 0; no syntax or whitespace errors |

No live installed-UI recheck was performed in this correction round. Static
and pure-function tests do not prove rendered appearance, real focus or the
final installed DSH theme result.

## Final installed DSH Desktop verification (user-authorized, completed)

After the final code fix and UX copy reviews, the user explicitly authorized
both installing the local bundle and performing real GUI verification. A first
Computer Use access request timed out; the controller did not retry until the
user was informed and gave renewed permission. No login credential was guessed,
read from keychains, or bypassed: a separate unauthenticated browser hit the
normal "Connect to this Host" screen and was closed.

### Installation and activation

- `plugin_manager install_bundle` with this workspace as target returned
  `stage: "enable"`, `enabled: true`, `changed: true`,
  `application: "applied"`, bundle `dsh-port-master`, version `0.1.0`,
  `warnings: []`.
- `plugin_manager list_bundles` shows `dsh-port-master` installed, enabled,
  availability `profile`, source
  `link:/Users/shibi/Documents/cursor-test/dsh-port-master`, row `port-master`.
- The profile link is
  `~/.dsh/profiles/desktop/node_modules/dsh-port-master` → this checkout.
- Host `Tool.listTools` includes both `port_master_scan` and
  `port_master_check_port`; the short bilingual port-check prompt was also
  observed active in the next agent step.
- After UX code commits, linked code was recomposed with
  `plugin_manager set_plugin(target="include:port-master", enabled=true)` →
  `application: "applied"`, `changed: false`. Reopening the page showed the
  new client copy, confirming the updated Client bundle was in use. The
  installed code state was `b8e9a02` plus docs-only `fab9487`.

### Real DSH window checks (macOS, DSH 0.3.0-rc.4 Desktop)

The live window was inspected through Computer Use accessibility, screenshots,
and DOM-directed button actions. Own fixtures below were created only for
this verification, using temporary project directories and ephemeral ports.
Pre-existing user services on ports 4174 and 5173 were never targeted.

- **Navigation / plugin metadata:** the sidebar showed 「端口管家」 with its
  shield-and-plug glyph; the Plugins list and detail page rendered the same
  icon, title, version 0.1.0, benefit-first descriptions in English and
  Chinese, and an English README section after the UX fix. `meta.detail` is
  absent and no metadata diagnostic/fallback appeared.
- **Layout / themes / locale:** the page title and Refresh button cleared the
  macOS window chrome (template variable `--dsh-frame-top-clearance` included);
  the page was inspected in Chinese dark, Chinese light, English light and
  English dark themes. Chinese and English runtime copy switched live and
  rendered correctly. DSH language and appearance were restored to `中文` and
  `跟随系统` after the checks.
- **Cards / plain language:** real cards displayed project, framework,
  observed URL, memory, uptime and where it was started. English now shows
  `about 1 hour`, `Running for about 1 hour`, `2 minutes`, and
  `23 other local programs are not shown.` (not `1 days` /
  `1 other local listeners`). Per-card actions expose project-aware accessible
  names such as `结束「port-master-ui-recheck」的服务`.
- **Owned external fixture (first run, port 55642):** the UI detected
  `port-master-ui-fixture` (Vite, `其他方式启动`, about 37–38 MB). The in-page
  stop dialog showed project, URL, memory and uptime, with Cancel initially
  focused; after cancelling, accessibility reported focus back on the
  triggering `结束服务` control. Confirming stop removed the page card with a
  success status, the fixture PID (57816) exited, the port was free, and the
  recipe file was created at
  `~/.dsh/storages/port-master/recipes.json` with argv, cwd, project and port.
- **Reopen and changed port:** UI `重新开启` launched a new owned child of the
  DSH Host process (observed listener PID 59781, parent 1813), the page showed
  `由端口管家启动` and the observed URL. After stopping it again, an owned
  occupant process was started on port 55642; the UI reopen then showed the
  actually observed new address `http://localhost:55643` and reported it only
  after readiness. The occupant remained alive (HTTP 200), the new managed
  listener PID 61771 was a child of the DSH Host, and the saved recipe's port
  updated to 55643.
- **Stop warning and port explanation (post-UX fix):** after the updated client
  was loaded, a fresh owned fixture on port 59659 showed the explicit warning
  that Port Master will try to remember how to start, and that if it cannot be
  saved the service cannot be reopened here after stopping. With the old port
  occupied by an owned process, UI reopen displayed the second line
  `端口 59659 当时不可用，服务现在运行在 http://localhost:59660。` in Chinese,
  and the same flow in English showed `Port 59659 was unavailable. The service
  is now at http://localhost:59660.` alongside the observed URL. The message
  contains no invented port.
- **Multi-address confirmation / details:** a second owned fixture listening on
  two ports (57118, 57119) showed `其他端口：57119`; its stop dialog listed both
  `http://localhost:57118、http://localhost:57119`. Cancel closed the dialog and
  left the fixture running. Expanding `详情` showed the working directory and
  the start command under a localized “sensitive arguments masked” label.
- **Forget flow:** after the UX fix the action is labeled
  `忘记启动方式` / `Forget start method`; its confirmation and success toast
  explain that the saved start method is deleted and the service cannot be
  reopened here. The success toast was observed as
  `已删除「port-master-ui-recheck」的启动方式，之后不能在这里重新开启这项服务。`;
  Recently stopped returned to its empty state.
- **UI/UX review:** an independent review of the real screenshots found no
  blocking issue and six should-fix UX/copy issues plus two minor accessibility
  polish items. All were fixed and a scoped re-review returned clean; a final
  live recheck confirmed the changed copy and explanations above. Screenshots
  from the checks are kept under
  `.superpowers/sdd/2026-12-26-port-master/screenshots/` (ignored scratch, not
  shipped in the package).
- **Cleanup:** all owned fixture processes were stopped, all test-owned ports
  were closed, temporary project/state directories were removed, and the
  test-created empty recipe store was deleted. Existing user services on ports
  4174 and 5173 were still listening afterwards. No unrelated process was
  signalled.

### Verification scope / remaining limits

- Live evidence covers the main success flows and dialogs listed above. The
  forced-stop second confirmation, startup timeout/starting card, log-tail
  failure rendering, disabled-restart reasons, storage failures, loading/empty
  states and narrow-width/high-zoom or screen-reader behavior are covered by
  automated/static code tests or code inspection, not all by live screenshots;
  no claim of a full WCAG audit is made. These are not known defects.
- Final controller checks on the committed tree (docs-only changes after the
  verified code) are recorded here; no plugin install/uninstall or profile
  source edit was done by shell:

| Runtime / check | Command | Observed |
| --- | --- | --- |
| PATH Node 20.18.3 | `npm test` | **309 tests, 309 pass, 0 fail, 0 skipped**, exit 0, 4872.2 ms (includes real e2e) |
| DSH Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **309 tests, 309 pass, 0 fail, 0 skipped**, exit 0, 3923.7 ms |
| macOS smoke | `node scripts/e2e-smoke.mjs` | exit 0, `PASS`, 3784 ms, ports 62042/62043, actual 62043 reported, occupant alive/HTTP 200, `disposed=true fixturesGone=true portsFree=true forcedKills=0` |
| Static checks | `node --check index.js`, `node --check client.js`, `node --check src/controller.js`, `git diff --check`, JSON parse of `locale/*.json` + `package.json` | all exit 0 |


## 2026-12-26 follow-up: plain Restart, Recently closed history, tooltip, and clickable result

This follow-up keeps the existing safety boundary and changes only the post-stop experience:

- Every verified stop now leaves an entry in the user-facing **最近关闭 / Recently closed** list. A usable saved start method still allows Restart; when none can be saved (sensitive args, ambiguous external command), a display-only row is persisted with only project name, old URL, port, reason, and timestamp. No command, argv, cwd, environment, or log is stored for that row. Rows share `recentLimit` with restartable entries, refresh in place for the same project name + port, and a restartable method takes precedence over an older display-only row.
- Restart-disabled entries keep a real disabled button. Its focusable wrapper exposes `role="tooltip"` text on mouse hover and keyboard focus, using the same stable reason mapping as the API (`reason.generic` fallback). Entries without a saved method do not offer Forget start method.
- Button/section copy is now simple: 最近关闭 / 重新启动 (Recently closed / Restart). A successful restart renders the observed HTTP address in the status notice as a clickable link in addition to the already clickable running-service card. Failed actions and non-HTTP values never become links. Port Master still never auto-opens a browser and does not use page load success as restart readiness.
- Storage remains backward compatible with the same `recipes.json` version: `closed` is optional and omitted when empty. Existing recipe-only files still load; corrupt or invalid closed history is never overwritten.

Fresh verification evidence for this follow-up:

| Check | Command | Observed |
| --- | --- | --- |
| Syntax | `node --check client.js && node --check index.js && node --check src/controller.js && node --check src/recipe-store.js && node --check src/tools.js` | exit 0 |
| PATH Node 20.18.3 | `npm test` | **323 tests, 323 pass, 0 fail, 0 skipped** |
| DSH Electron Node 24.22.3 | `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js` | **323 tests, 323 pass, 0 fail, 0 skipped** |
| Real macOS e2e | `node scripts/e2e-smoke.mjs` | exit 0, PASS: recipe restart and occupied-port fallback passed; ambiguous-command fixture stopped with `restartSaved=false`, `closedSaved=true`, `canRestart=false`, persisted closed row keys only `id,lastUsedAt,port,projectName,reason,url`; all fixture ports free and processes gone in cleanup |
| Host live reload | `plugin_manager set_plugin` disable then re-enable `include:port-master` | both `applied`; plugin active again and the system prompt shown to the agent now uses `重新启动`, confirming fresh Host modules loaded |

Limits of this follow-up verification: the desktop session reported `sessionLocked: true`, so no new CUA screenshot or pointer-hover check in the real DSH window was performed. The tooltip visibility selectors, focusability, disabled state, tooltip reason text, link safety, and copy are verified by VM logic tests and static contract tests; the stop/history persistence is verified by unit tests through a real store and by the real macOS end-to-end flow. Earlier live desktop evidence above predates this follow-up.

## 2026-12-27 upgrade: DSH 0.4.0-rc.1 compatibility and release 0.1.1

The running Desktop installation was upgraded from DSH `0.3.0-rc.4` to `0.4.0-rc.1`; the latter was confirmed with the live `Runtime.getVersion` inspect call. The previous declaration `engines.dsh: "^0.3.0-rc.4"` excluded `0.4.0-rc.1`, so DSH refused the previously active bundle. The declaration is now `"^0.3.0-rc.4 || ^0.4.0-rc.1"`: old `0.3.0-rc.4` and new `0.4.0-rc.1` are both accepted, while unrelated pre-release branches such as `0.4.0-alpha.3` and future `0.5.0-rc.1` are not claimed.

Upgrade-guide review (installed `docs/upgrade-guide/README.md`, sections `v0.3.0-rc.4`, `v0.4.0-alpha.1`, `v0.4.0-alpha.2`, `v0.4.0-alpha.3`): the plugin uses `ctx.tools.register`, `ctx.webServer.register`, `ctx.systemPrompt.section`, `ctx.effect`, `ctx.locale.register/bind/subscribe/getSnapshot`, `ctx.slots.inject/register` for `sidebar.panellist` and `main`, plus the loader's `require('react')`. None of the guide items changes those surfaces for this plugin. The only term matches were `tool-registry-selector` (replacement for `@deepseek-ai/dsh-agent-tool-presentation`, which this plugin never imports or configures) and `workspace-client-environments` (`ctx.slots` for workspace dialogs/directory pickers, not the two panel slots used here); both were read and ruled inapplicable. The remaining items target agent factories, compaction, credentials, CUA, Forge, workspaces, timers, subagents, tracking/telemetry, session search/persistence, terminal or model-catalog changes not used by this plugin.

Review follow-ups applied before commit: a failed or non-retained restart recipe now still attempts a safe display-only Recently closed row with a truthful storage reason (`recipe-store-save-failed`, `recipe-store-not-retained`, or `recipe-store-unavailable`); an unavailable Restart is a real focusable button marked `aria-disabled="true"` instead of an anonymous wrapper, with activation guarded and disabled hover styling preserved; at widths up to 560px the tooltip anchors to the action's left edge so it cannot clip off-screen; and saving or forgetting a recipe clears a matching display-only history row for the same normalized project name and port. Regression coverage was added for every case (including both recipe and history writes failing).

Final verification for `dsh-port-master@0.1.1`: version bumped from `0.1.0`; `private` removed for npm publication; `repository` and `homepage` retained. Node 20 `npm test`: **328 tests, 328 pass, 0 fail, 0 skipped**, exit 0. DSH bundled Electron Node 24 (`ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/*.test.js`): **328 tests, 328 pass, 0 fail, 0 skipped**, exit 0. `node --check` on `index.js`, `client.js`, `src/controller.js`, `src/recipe-store.js`, `src/tools.js`; JSON parse of `package.json`, `locale/en.json`, `locale/zh.json`; `git diff --check`; `npm pack --dry-run --json` all exit 0 (`dsh-port-master-0.1.1.tgz`, 25 files).

Live reload evidence: `plugin_manager` disabled and re-enabled bundle `dsh-port-master` (`application: "applied"` both times). Fresh `plugin_manager list_plugins` shows `include:port-master` (`moduleName: "dsh-port-master"`) with `enabled: true`, `fiberPhase: "active"`, `patchId: "port-master"`. Fresh `cordis_inspect` Host Config lists `include:port-master`; fresh Host `Tool.listTools` includes both `port_master_scan` and `port_master_check_port`. After applying the review fixes above, `include:port-master` was disabled and re-enabled again with `set_plugin` (`application: "applied"` both times) and the fresh tool list plus smoke below were repeated. The reactivation followed package edits only; no profile config or DSH installation file was edited.

Live read-only tool smoke on DSH `0.4.0-rc.1`, repeated after the final reload: `port_master_scan` returned successfully with empty `services`, `recent`, and `starting` arrays plus `scannedAt`; `port_master_check_port({"port":64922})` returned `inUse: true`, `kind: "protected"`, and reason `This port belongs to the running DeepSeek Harness process and is protected.` No service was started, stopped, retargeted, or modified.
