# Port Master verification record (Task 9)

Date: 2026-12-26. Host: macOS (darwin), branch `feature/port-master-v1`.

This record covers the automated unit/integration suites, the real macOS
end-to-end flow, the standalone smoke script and packaging/syntax checks. It
does **not** claim a DSH profile install or any browser/UX result: those remain
pending explicit user approval (see the last section).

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
