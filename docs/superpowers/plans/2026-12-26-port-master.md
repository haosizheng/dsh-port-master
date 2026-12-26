# 端口管家（dsh-port-master）V1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a macOS DSH bundle that shows local development services in a sidebar page, safely stops them after confirmation, remembers how to restart them, and gives the model two read-only port-checking tools.

**Architecture:** Host-side Node modules own scanning, classification, process control, recipe persistence and the single serialized service controller. A Host route bridge exposes snapshots and user-only mutations to a plain React client module registered in the DSH sidebar/main slots. macOS `lsof`/`ps` observations are parsed separately from pure classification; services are grouped by launch root, not by project.

**Tech Stack:** JavaScript ESM (Node ≥20 syntax; current DSH runtime is Electron Node 24), Node built-ins only, `node:test`, `node:child_process`, `node:net`, DSH Host services (`tools`, `webServer`, `systemPrompt`, optional `webApp`), DSH client slot/locale/layout services.

**Spec:** `docs/superpowers/specs/2026-12-26-port-master-design.md`

## Global Constraints

- Bundle package: `dsh-port-master`; visible title: `端口管家` / `Port Master`; bundle row id `port-master`.
- Support only macOS in V1. Non-darwin must fail clearly; never claim Windows/Linux support. `engines.dsh` is `^0.3.0-rc.4`; verify against running 0.3.0-rc.4.
- No external runtime dependencies, no shell-string execution, no `sudo`, no network send, no writing into the user's project. Use executable + argv arrays only. Put recipe data under the DSH home (default `$DSH_HOME` or `~/.dsh`, subpath `storages/port-master/recipes.json`); tests inject temp paths.
- Never store environment variables, logs or outputs on disk. Never persist argv that contains likely secrets; stopping still works, restart is disabled with a visible reason.
- Scan only the current user's local TCP listeners. Show only actionable development-service candidates. Do not treat a port range or a runtime name as permission to stop. Always exclude DSH's own runtime, its UI port, system services, databases, proxies and configured protection targets. A tool-launched project service is still a candidate.
- One service = one launch root and its controlled descendant tree; several ports in that tree are one card. Two independently launched services in one project (for example Vite and Flask) are two cards and separate recipes. Never include an unrelated terminal process group or sibling service.
- Every stop/restart is a user action from the page; there are **no** AI stop/start tools. The only model tools are read-only `port_master_scan` and `port_master_check_port({port})`. AI gets a short prompt telling it to check a port before starting a dev server and not silently increment ports.
- Every target is revalidated against a fresh scan before acting (PID + process start identity + ports). Stale targets fail; success is shown only after re-scan proves the target gone / a new owned listener is visible. Never display the requested port as the actual port before observation.
- Only processes started and held by Port Master in this DSH run may be cleaned automatically on normal plugin unload / DSH exit. External services are never auto-ended. Recipes survive restart. Starting/stopping is serialized server-side; UI disabling is feedback, not the lock.
- UI: client uses only `window.__ModuleLoader__.load` / React from the module loader; do not import DSH Client packages or arbitrary CDNs. Use only the live `--dsw-alias-*` / `--dsw-specific-sidebar-fill` tokens for color; support light/dark, zh/en, keyboard focus, Escape-close and reduced motion. Poll about 3 s only while the page is mounted/visible; add manual refresh.
- All commands are argv arrays via `execFile`/`spawn`, `shell: false`; escape-free parsing is required. All lists/streams are bounded. Errors return codes and plain-language messages; no stack traces or secrets to the client/model.
- Follow TDD for behavior: write a failing test, run it to see the expected failure, implement minimally, rerun focused tests and full `npm test`, then commit. Do not commit generated caches, temp fixtures or secrets.

## Review Focus

1. **DSH descendants vs DSH runtime** — a Node/Vite process launched by an agent tool from a user project is a descendant of DSH but must be actionable; only the DSH executable/helper processes and advertised DSH port are protected. Test in Task 2.
2. **Same-project multi-service boundary** — stopping Vite must not stop a separate Flask command from the same cwd; a single command that owns both listeners is one service. Test in Task 2.
3. **Uneven external recipes** — ps output loses quoting; an argv whose reconstruction is ambiguous or contains a likely secret must yield no recipe, not a wrong command. Test in Task 4.
4. **Honest port changes** — an unknown framework ignoring `PORT` or a Vite actual fallback must not produce a fabricated URL; readiness uses the new process tree's observed listener. Test in Tasks 4 and 6.
5. **Process ownership across lifecycle** — normal unload/exit cleans only managed children; external services remain; target that is re-spawned or changes ownership is reported as still running, not success. Test in Tasks 5–7.

---

### Task 1: Foundation, macOS output parsers and project metadata

**Files:**
- Create: `package.json`, `cordis.patch.yml`, `index.js` (minimal placeholder until Task 7), `LICENSE`; verify existing `.gitignore`
- Create: `src/scanner/parse.js`, `src/project.js`
- Create: `tests/parse.test.js`, `tests/project.test.js`, fixtures under `tests/fixtures/project-*`
- Modify: existing design file only if a path/link requires it (not expected)

**Interfaces:**
- `parseLsofListeners(stdout) -> Array<{ pid:number, command:string, user:string, host:string, port:number }>` (dedupe exact socket repeats; support `*:3000`, `127.0.0.1:3000`, `[::1]:3000`; ignore non-listen TCP rows).
- `parsePsTable(stdout) -> Map<number, { pid, ppid, pgid, uid, startedAt:number, rssKb:number, command:string, executable:string }>` using macOS `pid=,ppid=,pgid=,uid=,lstart=,etime=,rss=,command=`. `startedAt` is epoch ms from `lstart` (LC_ALL=C); parse failures do not invent a date.
- `parseLsofCwds(stdout) -> Map<number,string>` (bulk `-Fpn` cwd records, fd `cwd` only).
- `async readProjectInfo(cwd, {readFile=fs.readFile}) -> { name:string, framework:string|null }`: package.json name or directory basename; detect framework from deps/devDeps (`next`, `vite`, `astro`, `nuxt`, `flask`, `fastapi`, `django`), otherwise null. Never throw for missing/malformed package.json.
- `detectCommandFramework(commandLine) -> string|null`: recognise `vite`, `next dev`, `astro`, `nuxt`, `flask run`, `uvicorn`, `manage.py runserver`, `http.server`.
- `package.json`: `"name":"dsh-port-master"`, version `0.1.0`, private, type module, main/exports `.` -> `./index.js` (the file may be a throwing placeholder until Task 7), script `"test":"node --test tests/*.test.js"`, `engines.dsh: "^0.3.0-rc.4"`, `dsh.bundle.patch: "./cordis.patch.yml". No dependencies yet.
- `cordis.patch.yml`: insert row `id: port-master`, `name: dsh-port-master`, empty config. `.gitignore` excludes `.superpowers/`, `.DS_Store`, `node_modules/`, coverage/temp artifacts.

- [ ] **Step 1:** Write failing parser tests with real-shaped lsof/ps fixtures for duplicates, IPv6, missing cwd, malformed lines, CRLF, huge command lines bounded/truncated without losing PID fields. Run: `node --test tests/parse.test.js`; confirm missing-module failure.
- [ ] **Step 2:** Implement `src/scanner/parse.js` and make parser tests green. Do not call OS commands here.
- [ ] **Step 3:** Write failing project-info/framework tests (name priority, scoped package name, malformed JSON, missing package.json, dependency detection, Vite/Next/Flask command strings). Run and confirm expected failure; implement `src/project.js`; rerun.
- [ ] **Step 4:** Add scaffold files and run full `npm test`. Check JSON/YAML syntax (`node -e` JSON parse; Python or Ruby YAML is optional if available). Commit all.

### Task 2: Process tree, safety classification and service grouping

**Files:**
- Create: `src/process-tree.js`, `src/classify.js`
- Create: `tests/process-tree.test.js`, `tests/classify.test.js`
- Create: `src/identity.js` if a shared fingerprint helper is cleaner (must export exactly what tests use)

**Interfaces:**
- `process-tree.js`: `descendantPids(rootPid, processes)`, `ancestorChain(pid, processes)`, `childrenIndex(processes)`. Pure, cycle-safe, excludes missing PIDs.
- `classify.js`: `buildServiceSnapshot({ listeners, processes, cwds, projectInfos, runtime, config, now = Date.now() }) -> { services, ignored }`. `processes` is an array of `ProcessRecord`; `cwds` and `projectInfos` are maps.
  - `runtime = { currentPid:number, dshPorts:number[], dshDirs:string[] }`; `config` has `protectedPorts`, `protectedProcesses`, `protectedCwds`.
  - Protection checks executable path/cwd inside `dshDirs`, current PID and its ancestor chain, DSH advertised ports, other-user PIDs, system paths / `/Applications` except a user project cwd (DSH dirs already cover DSH app), database/proxy process signatures (postgres/mysqld/redis-server/mongod/Clash/Mihomo/Surge etc.), port <1024, configured items. **Do not protect every descendant of currentPid.** A tool-launched Vite project is actionable.
  - A candidate needs current user, a real project cwd (not DSH/system), and dev evidence (framework detected from command or project deps, or a known package-manager dev script with runtime). Ambiguous listener is in `ignored`, not actionable.
  - Group by the highest launcher root (package-manager wrapper such as npm/pnpm/yarn/bun, direct Vite/Next/node/python etc.) below any interactive shell/DSH ancestor; include same-service descendant PIDs and their listeners. Same root = one service; separate roots in one cwd = separate services. Never include an ancestor shell or unrelated sibling.
  - Each service: `{ targetId, rootPid, pids:number[], cwd, projectName, framework:string|null, ports:number[], primaryPort, host, url, memoryKb, startedAt, command:string, executable:string, confidence:'high'|'medium' }`. `targetId` must be deterministic from `rootPid`, `startedAt`, and sorted ports (e.g. SHA-256 truncated). `memoryKb` = de-duplicated RSS sum of `pids`; `startedAt` = root (fallback listener) start, not now. URL is `http://localhost:<port>` unless host is explicitly a usable non-loopback address; do not announce `0.0.0.0` as a URL.
  - `ignored` contains `{port,pid,kind:'protected'|'other',reason}` for port-check queries, never shown as stop buttons.
- Tests must pin Review Focus 1 and 2, plus memory dedupe, multi-port same root, system/proxy protection, configured protection, low-level ambiguous processes, and real `targetId` stability.

- [ ] **Step 1:** Write failing tests with synthetic process tables (npm -> sh -> vite; two independent roots same cwd; two listeners one root; DSH parent chain and DSH app helper; Postgres; protected port; missing cwd; ambiguous Node process). Run and verify RED.
- [ ] **Step 2:** Implement `process-tree.js`; rerun its tests. Then implement `classify.js`; keep all grouping/protection decisions pure (no fs/OS calls).
- [ ] **Step 3:** Run `node --test tests/process-tree.test.js tests/classify.test.js` and full suite. Commit.

### Task 3: macOS scanner and safe process control

**Files:**
- Create: `src/scanner/macos.js`, `src/process-control.js`
- Create: `tests/scanner-macos.test.js`, `tests/process-control.test.js`

**Interfaces:**
- `createMacScanner({ platform=process.platform, run=execFileAsync, getuid=process.getuid } = {}) -> { scan(): Promise<{listeners, processes: ProcessRecord[], cwds}> }`. `scan()` runs without a shell:
  - `lsof -nP -iTCP -sTCP:LISTEN -FpcnPTL`
  - `ps -axo pid=,ppid=,pgid=,uid=,lstart=,etime=,rss=,command=` with `LC_ALL=C`
  - cwd queries for unique listener PIDs plus their same-user ancestor chains via bounded `lsof -a -d cwd -Fn -p <comma-list>` batches.
  - Reject non-darwin with a clear error; no partial fallback. Empty listener output is a valid scan, not an error. Commands use absolute or PATH executables passed as argv; set a finite maxBuffer/timeout.
- `createProcessControl({ sendSignal=(pid,sig)=>process.kill(pid,sig), isAlive=defaultIsAlive, sleep=setTimeout, now=Date.now } = {})` → `{ terminatePids(pids, {force=false, graceMs}) }`, returning `{exited:boolean, remaining:number[]}`.
  - ignore ESRCH; EPERM is reported; signal unique PIDs, verify with `isAlive`; SIGTERM then bounded wait; `force:true` sends SIGKILL and waits a short bounded hold. No negative-PID/group kill unless a Task 6 managed-launch record explicitly owns the group.
- Tests: injected `run` asserts exact argv (never a shell string), command failures, empty scan; process-control races, ESRCH, EPERM, timeout, forced kill, no infinite wait. Use fake clock/sleep, not real 4-second waits.

- [ ] **Step 1:** Write failing scanner tests with fixtures; assert argv arrays, cwd batching, platform refusal, empty-result behavior. RED, implement, GREEN.
- [ ] **Step 2:** Write failing process-control tests; RED, implement; ensure force does not resend unnecessary signals and ESRCH means gone.
- [ ] **Step 3:** Run focused tests and full suite; commit.

### Task 4: Recipes, port strategy and durable local store

**Files:**
- Create: `src/recipes.js`, `src/ports.js`, `src/recipe-store.js`
- Create: `tests/recipes.test.js`, `tests/ports.test.js`, `tests/recipe-store.test.js`

**Interfaces:**
- Recipe: `{ version:1, id, cwd, projectName, argv:string[], port:number, framework:string|null, source:'managed'|'external', createdAt:number, lastUsedAt:number }`. No environment fields. Recipe IDs deterministic from cwd + argv.
- `recipes.js`: `isSensitiveArgv(argv)`, `redactArgv(argv)`, `recipeFromLaunch({cwd,projectName,argv,port,framework,source,now}) -> {ok:true,recipe}|{ok:false,reason}`, `inferRecipeFromService(service, rootProcess, {now})` (conservative).
  - Sensitive: secret-ish flag names (`token`, `secret`, `password`, `passwd`, `api_key`, `auth`, `cookie`) with values, or obvious token-like values. Stop never depends on this check; it only disables saving/restart.
  - For an external service, reconstruct only known simple launch shapes from the ps command line: package-manager script forms (e.g. `npm run dev`, `pnpm dev`) and simple direct forms (`vite`, `next dev`, `node server.js`, `python -m http.server 8000`). Quoting from ps is lossy: when shape is unclear (arbitrary extra args, shell wrappers, ambiguous whitespace), return `{ok:false, reason:'ambiguous-command'}`. Never use `sh -c` to “preserve” it.
  - `redactArgv` masks values for secret-ish flags and high-entropy tokens for UI display.
- `ports.js`: `isPortFree(port)` (bind both `127.0.0.1` and `::1` when available using `node:net`, close immediately), `choosePort({originalPort, blockedPorts, isFree, span=20}) -> Promise<number|null>`, `applyPortOverride({argv,framework,originalPort,targetPort}) -> {argv,env,strategy}`.
  - If original port is free: do not add args. If changing: support at least Vite/Next behind npm/pnpm/bun scripts (`… -- --port <n>` or replace existing), direct `vite --port`, direct `next dev -p/--port`, `python -m http.server <port>`, `flask run --port`; unknown framework gets `env.PORT=<n>` only (never arbitrary invented flags). Return strategy (`'argv'|'env'|'unchanged'`) for debug, not UI promises. Test existing `--port` replacement and no double `--`.
- `recipe-store.js`: `createRecipeStore({filePath,maxEntries=8}) -> {load(), list(), upsert(recipe), remove(id)}` using atomic temp+rename, mkdir -p, serialized writes, latest `lastUsedAt` ordering, cap; missing file = empty; corrupt JSON throws explicit code and is not overwritten. No DSH profile patch writes.

- [ ] **Step 1:** Write failing tests: sensitive/redaction, recipe round-trip, ambiguous/sensitive external inference yields no recipe, simple npm/Vite/Next/Python inference works; port skip/protection, both loopback checks, override shapes; store missing/roundtrip/cap/corruption/atomic cleanup. Run RED.
- [ ] **Step 2:** Implement `recipes.js`, `ports.js`, `recipe-store.js`; run focused tests until GREEN.
- [ ] **Step 3:** Run full suite; commit.

### Task 5: Controller — snapshot, check, confirmed stop, remember

**Files:**
- Create: `src/controller.js`
- Create: `tests/controller-scan-stop.test.js`

**Interfaces:**
- `createController({ scanner, store, config, now=Date.now, projectInfo=readProjectInfo, processControl=createProcessControl, runtime={}, isPortFree=ports.isPortFree, logger=console } = {})`.
- `config` normalized by Task 7 caller: `{ stopGraceMs=4000, startTimeoutMs=20000, recentLimit=8, portSearchSpan=20, protectedPorts:[], protectedProcesses:[], protectedCwds:[] }`.
- `createController` obtains `runtime` from caller (Task 7): `{ currentPid, dshPorts, dshDirs, uid }`; tests inject it. All mutations and scans run through one promise queue. Store load errors are surfaced as `warnings` and do not crash snapshot.
- Public methods:
  - `getSnapshot() -> { scannedAt, services:[{targetId,projectName,url,ports,memoryMb,startedAt,framework,source,detail:{cwd,command}}], recent:[{recipeId,projectName,url,port,lastUsedAt,canRestart,reason}], starting:[], ignoredCount, warnings }`. Recent is omitted/hidden for recipes currently represented by a running service; active managed services have `source:'managed'`.
  - `checkPort(port) -> { port, inUse:boolean, kind:'free'|'candidate'|'protected'|'other', service?:{projectName,url,actionable:true}, reason?:string }` (fresh scan, never rely on last page state).
  - `stopService({targetId, force=false}) -> { ok:boolean, code?, message?, canForce?:boolean, snapshot? }`.
  - `forgetRecipe({recipeId}) -> { ok:boolean, snapshot? }`.
- Stop algorithm: fresh scan + build services → find exact targetId → if absent return `stale` → determine pids/ports → compute recipe candidate before kill (managed recipes unchanged; external via `inferRecipeFromService`) → `processControl.terminatePids(pids,{force,graceMs})` → if still alive and not forced return `{ok:false,code:'still-running',canForce:true}` (never save) → rescan → success only when no old target PID remains and no old port is still listening; otherwise return failure/still-running → on success persist recipe when allowed (`upsert`) or return an honest `restartUnavailableReason` (`sensitive-argv`, `ambiguous-command`, `cwd-missing`) while stop succeeds → return refreshed snapshot. Always check protection fresh (candidate snapshot itself is the allowlist).
- `getSnapshot` increments `memoryMb` from `memoryKb`; sum deduped already in Task 2. No raw pids/argv in public snapshot outside `detail.command` (redacted).
- Tests with fake scanner/process control/store: scan grouping integration, checkPort for free/candidate/protected/other, stale target, target swap between scan and confirm rejected, SIGTERM path, still-running canForce then force path, port still held after exit = failure, recipe persistence for simple external launch, sensitive/ambiguous stops succeed without restart record, recent sorting/hide, store errors as warnings, concurrent calls serialized, no force hidden in first click.
- Must pin Review Focus 5's stop half and multi-service ownership.

- [ ] **Step 1:** Write failing controller tests around these behaviors; use deterministic fake scanner snapshots and fake process control that updates the fake process table. Run RED.
- [ ] **Step 2:** Implement controller scanning/classification assembly, target ID matching, stop flow, recipe capture, snapshot DTO. Do not implement spawn/restart yet (leave methods returning a typed not-implemented error only if tests need shape; Task 6 replaces).
- [ ] **Step 3:** Run controller tests and full suite; commit.

### Task 6: Controller — restart, readiness, port change, managed lifecycle

**Files:**
- Modify: `src/controller.js`
- Create: `src/launcher.js` (or keep spawn behind an injected dependency if smaller; no separate file requirement)
- Create: `tests/controller-restart.test.js`
- Update: `tests/controller-scan-stop.test.js` only where new managed fields need asserting

**Interfaces:**
- Add controller methods:
  - `restartRecipe({recipeId}) -> { ok:true, service?:..., snapshot, requestedPort, actualPort? } | { ok:false, code, message, stillRunning?:boolean, logTail?, snapshot? }`.
  - `cancelStart({recipeId}) -> { ok:boolean, snapshot? }`.
  - `dispose() -> Promise<void>`: SIGTERM (and fallback SIGKILL) all currently managed children; never touch external services.
- Launch via `spawn(argv[0], argv.slice(1), {cwd, env:{...process.env,...override.env}, stdio:['ignore','pipe','pipe'], shell:false})`. Use `spawn` injection for tests. Buffer only the tail (≤16 KiB) of stdout/stderr in memory, strip ANSI. No log persistence. If `cwd` missing, executable missing, or spawn errors: return `recipe-unavailable`/`launch-failed` with logs and never claim success.
- Active `managed` record: recipeId, child, pid, startedAt, stage ('starting'|'ready'), logTail. One recipe/one active process at a time; concurrent duplicate restart calls serialised and second sees already-running. On `exit`, remove record; keep recipe. On normal plugin dispose, stop managed only.
- Port choice: first collect **every currently occupied listener port from a fresh scan** plus configured/protected ports into `blockedPorts`; this is mandatory because macOS loopback probes can return free beside a wildcard (`0.0.0.0`) listener. Never rely on `isPortFree` alone. If the original port is not in `blockedPorts` and is free, launch original argv unchanged; else use `choosePort({blockedPorts, isFree, ...})` and `applyPortOverride`. Do not kill an occupant. After launch, poll a fresh raw scan/build for up to `startTimeoutMs` (default 20s, tests use fake clock/sleep) for a listener whose PID is the child or a descendant of it. Any listening port owned by that tree is the actual port; ignore the requested port as evidence. If child exits before ready → failure with bounded log tail. If deadline passes while alive → keep stage `starting`, return `{ok:false,code:'startup-timeout',stillRunning:true,logTail}`, snapshot includes `starting:[{recipeId,pid,projectName,startedAt,logTail}]`; subsequent `getSnapshot` promotes it to a service when its listener appears, or removes it if it exited. `cancelStart` stops that managed PID tree.
- After successful readiness, managed service appears in `services` with `source:'managed'`, and its recent entry is hidden. `getSnapshot` returns `starting` entries for live not-yet-listening children. Source classification of external service remains `'external'`.
- Tests: free original port launches unchanged (argv exact), occupied original port chooses new port and tried argv/env, a wildcard-held port is skipped even when the loopback probe says free, Vite actual fallback to another port reports actual; unknown framework ignores PORT and listens nowhere/timeout stays `starting`; exits with logs → failure; early exit; spawn error; skipped/all ports busy; actual new listener by unrelated PID not accepted; cancelStart; restart running recipe refused; forget missing no-op error; dispose cleans managed only and waits for exit; getSnapshot promotion; serialised double restart; second target registry after restart.
- Pin Review Focus 4 and lifecycle half of 5.

- [ ] **Step 1:** Write failing restart tests with a fake spawn/EventEmitter + fake process table/scanner; inject a clock/sleep for timeouts; run RED.
- [ ] **Step 2:** Implement launch/readiness/port strategy integration, starting list, cancelStart, dispose; run focused tests until GREEN.
- [ ] **Step 3:** Run full suite; commit.

### Task 7: Host wiring — config, routes, read-only tools and prompt

**Files:**
- Create: `index.js`, `src/config.js`, `src/http.js`, `src/tools.js`, `src/runtime.js`
- Create: `tests/host-entry.test.js`, `tests/tools.test.js`, `tests/http.test.js`
- Modify: `package.json` exports if needed

**Interfaces:**
- `index.js`: `export const name='dsh-port-master'`; `export const inject=['tools','webServer','systemPrompt']`; `export function apply(ctx, rawConfig={})`.
  - Normalize config (no external schema dependency; accept fields above with defaults/clamps; invalid shapes replaced by safe defaults and warning). Build runtime protection from `process.pid`, `process.getuid()`, current DSH app/install/profile dirs and `ctx.get('webApp')?.getAdvertisedUrl?.()` port. Recipe path = `$DSH_HOME` or `~/.dsh` → `storages/port-master/recipes.json` (host tests inject config data dir override only; public patch config has none).
  - Construct `createMacScanner`, `createController`, store once. Register HTTP routes and tools with `ctx.effect`; register prompt section; add cleanup `ctx.effect(() => () => controller.dispose(), 'port-master-dispose')`. On unsupported platform, still load with explicit unavailable message rather than crashing DSH.
- `src/http.js`: codec/handler for prefix `/dsh-port-master/api`:
  - `GET /snapshot` → `{ok:true,snapshot}`; `POST /stop` `{targetId,force?}`; `POST /restart` `{recipeId}`; `POST /forget` `{recipeId}`; `POST /cancel-start` `{recipeId}`. Return JSON no-store; limit body 64 KiB; validate method/path/fields; proper 400/404/405/409/500; never expose stack. All errors `{ok:false,code,message}`. Use registered WebServer route; default auth is required (same-origin DSH page supplies credentials). Test handler with mock req/res or Fetch-level function; actual auth tested after install.
- `src/tools.js`:
  - `port_master_scan` input `{}`; output lean model-safe data (services: projectName,url,ports,memoryMb,startedAt,framework,source; recentlyStopped with canRestart; no targetId, pids, argv, paths).
  - `port_master_check_port` input `{port: integer 1..65535}` required, `additionalProperties:false`; calls controller.checkPort and returns that + one plain-language `next` string.
  - Both read-only. Description states read-only and does not duplicate prompt. Output definition follows current ToolDefinition shape (`output:{schema:{type:'object'},render}`).
  - System prompt section named `port-master`, order 900, short Chinese/English instruction: before starting local dev server call check; conflict → tell user project/port, user decides in 端口管家; never silently increment. Must not claim enforcement.
- `src/runtime.js`: host runtime protection context helper (DSH dirs/port/currentPid) + default data path helpers, testable with injected env/home/URL; no scan.
- Tests: fake `ctx` records tool/prompt/route registrations and effect disposers; config clamp/no crash; apply twice / dispose removes; host API accepts expected routes, rejects unknown field/oversize/wrong method; tool schemas/read-only behavior; path calculation; unsupported platform message.
- Do not install yet. Real DSH compatibility is verified by Task 9 after explicit install consent.

- [ ] **Step 1:** Write failing module tests (route dispatch, tool schema/handler, config/runtime helpers, fake apply registration/disposal); RED.
- [ ] **Step 2:** Implement config/runtime/http/tools/index; run focused and full suite. `node --check index.js client.js` if present. Commit.

### Task 8: Browser panel — sidebar entry, cards, confirmations, restart feedback

**Files:**
- Create: `client.js`
- Modify: `package.json` add `dsh.client {platform:'web', immediately:true}`, exports `./client`, files, final metadata
- Create: `locale/en.json`, `locale/zh.json` (Plugin Manager metadata; `meta.title`, `meta.description` only)
- Create: `README.md`
- Create: `tests/client-static.test.js` (static contract checks only; visible UI is checked after install)

**Interfaces:**
- `client.js` uses `window.__ModuleLoader__.load({id:'dsh-port-master', factory(require){ ... }})`. `factory` returns `{inject:['slots','locale'], apply(ctx){...}}`.
  - Register sidebar entry in `sidebar.panellist` (`id:'port-master'`, order 40, label thunk localized, own original 16/18px glyph) and `main` keyed `port-master` page. Use `ctx.slots.inject(...)` + `ctx.slots.register` inside `ctx.effect`. Register bilingual UI dictionary with `ctx.locale.register('port-master', 'zh', ...)` and `'en'`, bind translator, update on locale via `ctx.locale.subscribe` in a hook (or equivalent stable snapshot store). No hard-coded user-facing copy outside dictionaries. No imports of DSH client packages.
  - Fetch bridge base `/dsh-port-master/api`; JSON helpers; abort in-flight fetch on unmount; refresh on mount + manual + every 3s only when `document.visibilityState==='visible'`; pause when hidden; clear interval/listeners. Handle HTTP errors, network errors, stale 409 with refresh. No optimistic fake success.
  - Page: title `本地服务`; scan time + refresh; clear empty state; service cards with project, primary URL, extra ports, approx memory (`formatMemory`), uptime (`formatDuration`), source, framework; "详情" disclosure with redacted command/cwd (server sends display-safe); primary "结束服务". Recent section cards with project, old URL, button "重新开启" or disabled explanation. Starting section with "仍在启动，尚未检测到端口", log excerpt disclosure and "停止等待". Warnings, loading, unreachable bridge state.
  - Stop modal: dialog role, focus initial cancel/safe control, focus trap within modal, Escape/overlay cancel only when not busy, restore focus; title names project+URL, memory; buttons cancel/stop; while busy no double submit. Response `still-running` + canForce opens a second explicit destructive confirmation ("仍在运行，强制结束？") — no hidden force in first click. Success closes, refreshes, shows toast/status; error stays visible.
  - Restart: per-entry busy state; calls POST; success refreshes and reveals actual URL; failure shows summary + collapsible log tail; stillRunning keeps visible starting card; timeout not called success. Disabled reasons visible. Forget recipe requires small in-page confirmation (or accessible confirm modal), not native browser confirm.
  - CSS only via inline styles/one injected style element scoped under `.port-master`; use only theme variables above. Must look consistent in light/dark, responsive at narrow widths, respect `prefers-reduced-motion`.
  - Icon: original self-contained 36×36 SVG (no scripts/styles/foreignObject), concept “plug/port guard” recognizably; no copied brand.
  - Locale metadata: exact English/Chinese titles `Port Master` / `端口管家`, descriptions include implemented functionality, usage and limitations (no auto cleanup external, no AI write tools, macOS V1, port change limits, environment not restored, logs memory only). Per current `dsh-doc` `plugin-details.md`, omit `meta.detail` because V1 has no feature-image document; put the detailed mechanism, usage, safety boundaries and install/verify/config fields in README. Use `dsh-doc` requirements for files/exports; package `files` includes all runtime/locale/icon/README files.
- Static tests: manifest exports/files include every shipped runtime asset; client file shape (loader id, no `@deepseek-ai/dsh-client` import, only allowed CSS vars, uses both endpoints, no `confirm(`/`alert(`), SVG XML-valid by regex/structural check and <256 KiB, locale metadata has title/description both languages and no `meta.detail`, README exists. These tests do not pretend to verify appearance.
- Do not install in this task.

- [ ] **Step 1:** Write failing static contract tests for manifest/client/assets/metadata; run RED.
- [ ] **Step 2:** Implement client page and localized dictionaries; add `package.json` `dsh.client` etc. Run `node --check client.js`, then tests; fix until GREEN.
- [ ] **Step 3:** Write icon, README, locale metadata; run full suite; commit.

### Task 9: Integration smoke, review and wrap-up

**Files:**
- Create: `scripts/e2e-smoke.js` (or `.mjs`), `tests/e2e-macos.test.js` only if stable in local Node run
- Create: `docs/verification.md` with exact commands, observed results, limits (visual verification pending install if not yet permitted)
- Modify as needed from review findings only

**Interfaces:**
- A macOS-only end-to-end test uses temp dirs and `node` fixtures:
  1. Spawn a real HTTP server fixture from a temp project (argv known) on an ephemeral port; run scanner → buildServiceSnapshot → controller; verify candidate.
  2. Stop through controller; verify process gone, port closed, recent recipe exists if inference is supported.
  3. Restart from recipe; verify a new owned listener; if original port is occupied by another fixture, verify occupant alive and actual listening port is reported truthfully; test unknown framework/timeout path separately with fake scan.
  4. Cleanup all spawned fixtures in finally; never touch existing user services. No tests against ports 3000/5173 unless chosen free by OS.
- Run `npm test`, `node --check index.js && node --check client.js`, and any package/pack validation. `git diff --check`. Verify all manifest exports/files exist and JSON parses.
- Run the full test suite under the installed DSH Electron Node (24.22.3) as well as the PATH Node 20. Node 24 currently exposes 14 `controller-restart` failures because tests use `process.execPath` as their fixture executable, which under Electron is inside the protected DSH `.app`; fix the test fixture to resolve the ordinary Node executable on PATH (or a test-owned non-protected executable) and verify the real classifier protection tests still target DSH paths. Do not weaken product protection or mask failures. Both runtimes must pass.
- If the human explicitly approves profile installation later, install with `plugin_manager install_bundle` (not by writing profile files), inspect `application`, `cordis_inspect` tool registration, the connected Web UI, both themes/locales, sidebar page, confirm/start/stop flows and a UX review; otherwise record these as pending and stop short of install. No plugin install without consent.
- Finish with required broad whole-branch review, fix critical/important findings, commit. Whole-branch reviewer gets spec, plan, final diff and test evidence.



## Self-review

- Spec coverage: scanning, protected candidates, page, confirm, stop, remember, restart with port strategy, read-only tools/prompt, lifecycle, storage, metadata/icon/docs, tests.
- Test-first steps are present in every behavioral task. Unspecified choices are confined to Task 9 final verification and the builder-owned UI details.
- Shared names/types appear in the Interfaces blocks of producers and consumers (targetId, recipeId and snapshot fields).
- Review Focus has five concrete conditions, each pinned to tests in Tasks 2, 4, 5/6.
- Not implemented by this plan: auto cleanup of external services, write tools, Windows/Linux, arbitrary command entry, installation without consent.
