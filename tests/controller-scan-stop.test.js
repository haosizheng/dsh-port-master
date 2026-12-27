import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createController } from '../src/controller.js';
import { serviceTargetId } from '../src/identity.js';
import { RecipeStoreError, createRecipeStore } from '../src/recipe-store.js';
import { recipeFromLaunch } from '../src/recipes.js';

const NOW = 1_700_000_000_000;
// Task 6 refines recent.canRestart with real cwd/executable availability, so
// the fixture project must exist on disk rather than be an invented path.
const FIXTURE_ROOT = await mkdtemp(path.join(os.tmpdir(), 'port-master-controller-'));
after(() => rm(FIXTURE_ROOT, { recursive: true, force: true }));
const PROJECT = path.join(FIXTURE_ROOT, 'shop');
const OTHER_PROJECT = path.join(FIXTURE_ROOT, 'other');
await mkdir(PROJECT);
await mkdir(OTHER_PROJECT);
const UID = 501;
const ROOT_PID = 4200;
const CHILD_PID = 4300;
const ROOT_STARTED_AT = NOW - 100_000;
const CHILD_STARTED_AT = ROOT_STARTED_AT + 1000;
const STOP_GRACE_MS = 1234;
const RUNTIME = Object.freeze({
  currentPid: 900,
  dshPorts: [49238],
  dshDirs: ['/Applications/DeepSeek Harness.app', '/Users/me/.dsh'],
  uid: UID,
});
const INITIAL_TARGET_ID = serviceTargetId({
  rootPid: ROOT_PID,
  startedAt: ROOT_STARTED_AT,
  ports: [5173, 5174],
});

// --- deterministic fakes (no real signals, listeners, or project reads) -----

function proc(pid, ppid, overrides = {}) {
  return {
    pid,
    ppid,
    pgid: pid,
    uid: UID,
    startedAt: NOW - 200_000 + pid,
    rssKb: 1024,
    command: 'node server.js',
    executable: '/usr/local/bin/node',
    ...overrides,
  };
}

function listener(pid, port, overrides = {}) {
  return {
    pid,
    port,
    host: '127.0.0.1',
    command: 'node',
    user: 'me',
    ...overrides,
  };
}

function createWorld({ processes = [], listeners = [], cwds = new Map() } = {}) {
  const table = new Map(processes.map((record) => [record.pid, { ...record }]));
  const cwdMap = new Map(cwds);
  const world = {
    processes: table,
    listeners: listeners.map((entry) => ({ ...entry })),
    cwds: cwdMap,
    removePids(pids) {
      const removed = new Set();
      for (const pid of pids) {
        if (table.delete(pid)) removed.add(pid);
        cwdMap.delete(pid);
      }
      world.listeners = world.listeners.filter((entry) => !removed.has(entry.pid));
    },
    addProcess(record, cwd) {
      table.set(record.pid, { ...record });
      if (typeof cwd === 'string') cwdMap.set(record.pid, cwd);
    },
    addListener(entry) {
      world.listeners.push({ ...entry });
    },
    scanner: {
      async scan() {
        return {
          listeners: world.listeners.map((entry) => ({ ...entry })),
          processes: [...table.values()].map((record) => ({ ...record })),
          cwds: new Map(cwdMap),
        };
      },
    },
  };
  return world;
}

function createFakeControl(
  world,
  {
    surviveTerm = [],
    surviveForce = [],
    reportExited = false,
    afterExit = null,
    throwError = null,
  } = {},
) {
  const term = new Set(surviveTerm);
  const forced = new Set(surviveForce);
  const calls = [];
  return {
    calls,
    async terminatePids(pids, options = {}) {
      calls.push({
        pids: Array.isArray(pids) ? [...pids] : pids,
        options: { ...options },
      });
      if (throwError) throw throwError;
      const list = Array.isArray(pids) ? pids : [];
      const force = options.force === true;
      const survivors = force ? forced : term;
      const removable = list.filter(
        (pid) => world.processes.has(pid) && !survivors.has(pid),
      );
      world.removePids(removable);
      if (afterExit) afterExit(world, { pids: [...list], force });
      const remaining = list.filter((pid) => world.processes.has(pid));
      return {
        exited: reportExited ? true : remaining.length === 0,
        remaining,
      };
    },
  };
}

function createProjectInfo(entries) {
  const map = entries instanceof Map ? entries : new Map(Object.entries(entries));
  const calls = [];
  async function projectInfo(cwd) {
    calls.push(cwd);
    const found = map.get(cwd);
    if (found) return { ...found };
    return { name: path.basename(cwd), framework: null };
  }
  projectInfo.calls = calls;
  return projectInfo;
}

function cloneRecipe(recipe) {
  if (!recipe || typeof recipe !== 'object') return recipe;
  return {
    ...recipe,
    argv: Array.isArray(recipe.argv) ? recipe.argv.slice() : recipe.argv,
  };
}

function cloneClosed(entry) {
  return entry && typeof entry === 'object' ? { ...entry } : entry;
}

function createFakeStore(seed = [], closedSeed = []) {
  let items = seed.map(cloneRecipe);
  let closedItems = closedSeed.map(cloneClosed);
  let closedSequence = 0;
  const calls = { load: 0, upsert: [], recordClosed: [], remove: [] };
  let loadError = null;
  let upsertError = null;
  let recordClosedError = null;
  let removeError = null;
  let listError = null;
  let retainOnUpsert = true;
  let retainOnRecordClosed = true;
  const store = {
    calls,
    get items() {
      return items.map(cloneRecipe);
    },
    get closedItems() {
      return closedItems.map(cloneClosed);
    },
    setLoadError(error) {
      loadError = error;
    },
    setUpsertError(error) {
      upsertError = error;
    },
    setRecordClosedError(error) {
      recordClosedError = error;
    },
    setRemoveError(error) {
      removeError = error;
    },
    setListError(error) {
      listError = error;
    },
    setRetainOnUpsert(value) {
      retainOnUpsert = value;
    },
    setRetainOnRecordClosed(value) {
      retainOnRecordClosed = value;
    },
    async load() {
      calls.load += 1;
      if (loadError) throw loadError;
      return items.map(cloneRecipe);
    },
    list() {
      if (listError) throw listError;
      return items.map(cloneRecipe);
    },
    listClosed() {
      if (listError) throw listError;
      return closedItems.map(cloneClosed);
    },
    async upsert(recipe) {
      calls.upsert.push(cloneRecipe(recipe));
      if (upsertError) throw upsertError;
      if (!retainOnUpsert) return cloneRecipe(recipe);
      const index = items.findIndex((entry) => entry.id === recipe.id);
      const next = cloneRecipe(recipe);
      if (index === -1) {
        items.push(next);
      } else {
        items[index] = {
          ...next,
          createdAt: items[index].createdAt,
          lastUsedAt: Math.max(items[index].lastUsedAt, next.lastUsedAt),
        };
      }
      return cloneRecipe(next);
    },
    async recordClosed(input) {
      calls.recordClosed.push(cloneClosed(input));
      if (recordClosedError) throw recordClosedError;
      closedSequence += 1;
      const next = {
        id:
          typeof input.id === 'string'
            ? input.id
            : `closed-${String(closedSequence).padStart(24, '0')}`,
        projectName: input.projectName,
        url: input.url,
        port: input.port,
        reason: input.reason,
        lastUsedAt: input.lastUsedAt,
      };
      if (!retainOnRecordClosed) return cloneClosed(next);
      const index = closedItems.findIndex((entry) => entry.id === next.id);
      if (index === -1) closedItems.push(next);
      else closedItems[index] = next;
      return cloneClosed(next);
    },
    async remove(id) {
      calls.remove.push(id);
      if (removeError) throw removeError;
      const beforeRecipes = items.length;
      const beforeClosed = closedItems.length;
      items = items.filter((entry) => entry.id !== id);
      closedItems = closedItems.filter((entry) => entry.id !== id);
      return items.length !== beforeRecipes || closedItems.length !== beforeClosed;
    },
  };
  return store;
}

function savedRecipe({
  cwd = PROJECT,
  argv = ['node', 'server.js'],
  port = 5173,
  projectName = 'shop',
  framework = 'vite',
  source = 'external',
  now = NOW - 5000,
} = {}) {
  const result = recipeFromLaunch({
    cwd,
    projectName,
    argv,
    port,
    framework,
    source,
    now,
  });
  assert.equal(result.ok, true, 'test fixture recipe must be valid');
  return result.recipe;
}

function serviceFixture(overrides = {}) {
  const root = proc(ROOT_PID, 1, {
    startedAt: ROOT_STARTED_AT,
    rssKb: 131072,
    command: 'node server.js',
    executable: '/usr/local/bin/node',
    ...(overrides.root ?? {}),
  });
  const child = proc(CHILD_PID, ROOT_PID, {
    startedAt: CHILD_STARTED_AT,
    rssKb: 65536,
    command: 'node worker.js',
    executable: '/usr/local/bin/node',
    ...(overrides.child ?? {}),
  });
  return {
    rootPid: ROOT_PID,
    childPid: CHILD_PID,
    startedAt: ROOT_STARTED_AT,
    processes: overrides.processes ?? [root, child],
    listeners:
      overrides.listeners ?? [listener(ROOT_PID, 5173), listener(CHILD_PID, 5174)],
    cwds:
      overrides.cwds ??
      new Map([
        [ROOT_PID, PROJECT],
        [CHILD_PID, PROJECT],
      ]),
    projects:
      overrides.projects ??
      new Map([[PROJECT, { name: 'shop', framework: 'vite' }]]),
  };
}

function setup(options = {}) {
  const fixture = options.fixture ?? serviceFixture();
  const world = options.world ?? createWorld(fixture);
  const control = options.control ?? createFakeControl(world, options.controlOptions ?? {});
  const store = Object.hasOwn(options, 'store')
    ? options.store
    : createFakeStore(options.seed ?? [], options.closedSeed ?? []);
  const projectInfo = options.projectInfo ?? createProjectInfo(fixture.projects);
  const clock = { now: NOW };
  const loggerCalls = [];
  const logger = { warn: (...args) => loggerCalls.push(args) };
  const controller = createController({
    scanner: options.scanner ?? world.scanner,
    store,
    config: options.config ?? {},
    now: () => clock.now,
    projectInfo,
    processControl: control,
    runtime: RUNTIME,
    logger,
  });
  return {
    fixture,
    world,
    control,
    store,
    projectInfo,
    clock,
    logger,
    loggerCalls,
    controller,
  };
}

function expectedService(overrides = {}) {
  return {
    targetId: INITIAL_TARGET_ID,
    projectName: 'shop',
    url: 'http://localhost:5173',
    ports: [5173, 5174],
    memoryMb: 192,
    startedAt: ROOT_STARTED_AT,
    framework: 'vite',
    source: 'external',
    detail: { cwd: PROJECT, command: 'node server.js' },
    ...overrides,
  };
}

function expectedRecent(recipe, overrides = {}) {
  return {
    recipeId: recipe.id,
    projectName: recipe.projectName,
    url: `http://localhost:${recipe.port}`,
    port: recipe.port,
    lastUsedAt: recipe.lastUsedAt,
    canRestart: true,
    reason: null,
    ...overrides,
  };
}

// --- snapshot assembly ------------------------------------------------------

test('getSnapshot assembles one multi-port service tree with only public fields', async () => {
  const { controller, projectInfo } = setup();
  const snapshot = await controller.getSnapshot();

  assert.deepEqual(snapshot, {
    scannedAt: NOW,
    services: [expectedService()],
    recent: [],
    starting: [],
    ignoredCount: 0,
    warnings: [],
  });
  const service = snapshot.services[0];
  for (const privateField of [
    'rootPid',
    'pids',
    'memoryKb',
    'command',
    'executable',
    'confidence',
    'cwd',
  ]) {
    assert.equal(Object.hasOwn(service, privateField), false, privateField);
  }
  assert.deepEqual(Object.keys(service.detail).sort(), ['command', 'cwd']);
  assert.deepEqual(projectInfo.calls, [PROJECT]);
});

test('project metadata is read only for listener-related cwds and is cached', async () => {
  const fixture = serviceFixture();
  const world = createWorld(fixture);
  for (let index = 0; index < 500; index += 1) {
    const pid = 10_000 + index;
    world.addProcess(
      proc(pid, 1, { command: 'sleep 60', executable: '/bin/sleep' }),
      `/Users/me/other/dir-${index}`,
    );
  }
  const { controller, projectInfo } = setup({ fixture, world });

  const first = await controller.getSnapshot();
  assert.deepEqual(first.services, [expectedService()]);
  assert.deepEqual(projectInfo.calls, [PROJECT]);

  const second = await controller.getSnapshot();
  assert.deepEqual(second.services, [expectedService()]);
  assert.deepEqual(projectInfo.calls, [PROJECT]);
});

test('injected project metadata is what makes a metadata-only service actionable', async () => {
  const fixture = serviceFixture({
    projects: new Map([[PROJECT, { name: 'Shop API', framework: 'vite' }]]),
  });
  const { controller } = setup({ fixture });
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, [
    expectedService({ projectName: 'Shop API' }),
  ]);
});

// --- checkPort --------------------------------------------------------------

test('checkPort reports a free port from a fresh scan', async () => {
  const { controller } = setup();
  assert.deepEqual(await controller.checkPort(6000), {
    port: 6000,
    inUse: false,
    kind: 'free',
    reason: 'No local TCP listener is using this port.',
  });
});

test('checkPort reports an actionable candidate with only model-safe service info', async () => {
  const { controller } = setup();
  assert.deepEqual(await controller.checkPort(5173), {
    port: 5173,
    inUse: true,
    kind: 'candidate',
    service: {
      projectName: 'shop',
      url: 'http://localhost:5173',
      actionable: true,
    },
  });
  assert.deepEqual(await controller.checkPort(5174), {
    port: 5174,
    inUse: true,
    kind: 'candidate',
    service: {
      projectName: 'shop',
      url: 'http://localhost:5173',
      actionable: true,
    },
  });
});

test('checkPort reports protected occupants from the fresh classification', async () => {
  const { controller } = setup({ config: { protectedPorts: [5173] } });
  assert.deepEqual(await controller.checkPort(5173), {
    port: 5173,
    inUse: true,
    kind: 'protected',
    reason: 'This port is in the configured protected ports list.',
  });
  assert.equal((await controller.getSnapshot()).services.length, 0);
});

test('checkPort reports other occupants with a plain-language reason', async () => {
  const fixture = serviceFixture({
    projects: new Map([[PROJECT, { name: 'shop', framework: null }]]),
  });
  const { controller } = setup({ fixture });
  assert.deepEqual(await controller.checkPort(5173), {
    port: 5173,
    inUse: true,
    kind: 'other',
    reason: 'This port is in use by a process that does not look like a development service.',
  });
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, []);
  assert.equal(snapshot.ignoredCount, 2);
});

test('checkPort never relies on an earlier page snapshot', async () => {
  const { controller, world } = setup();
  assert.equal((await controller.getSnapshot()).services.length, 1);
  world.removePids([ROOT_PID, CHILD_PID]);
  assert.deepEqual(await controller.checkPort(5173), {
    port: 5173,
    inUse: false,
    kind: 'free',
    reason: 'No local TCP listener is using this port.',
  });

  world.addProcess(
    proc(5200, 1, {
      command: 'vite --port 6000',
      executable: `${PROJECT}/node_modules/.bin/vite`,
    }),
    PROJECT,
  );
  world.addListener(listener(5200, 6000));
  assert.deepEqual(await controller.checkPort(6000), {
    port: 6000,
    inUse: true,
    kind: 'candidate',
    service: {
      projectName: 'shop',
      url: 'http://localhost:6000',
      actionable: true,
    },
  });
});

test('checkPort rejects ports outside the TCP port range', async () => {
  const { controller, world } = setup();
  for (const port of [0, -1, 65_536, 3000.5, '3000', null, undefined]) {
    await assert.rejects(
      controller.checkPort(port),
      (error) => error && error.code === 'invalid-port' && typeof error.message === 'string',
    );
  }
  // Invalid input must not trigger a scan or a real probe.
  assert.equal(world.listeners.length, 2);
});

// --- stop: confirmation, verification, recipes ------------------------------

test('stopService sends SIGTERM first, verifies a fresh scan, and only then saves the recipe', async () => {
  const { controller, control, store, world, clock } = setup({
    config: { stopGraceMs: STOP_GRACE_MS },
  });
  const before = await controller.getSnapshot();
  assert.equal(before.services[0].targetId, INITIAL_TARGET_ID);

  clock.now = NOW + 5000;
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });

  assert.deepEqual(control.calls, [
    {
      pids: [ROOT_PID, CHILD_PID],
      options: { force: false, graceMs: STOP_GRACE_MS },
    },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, true);
  assert.equal(store.calls.upsert.length, 1);
  const recipe = store.calls.upsert[0];
  assert.match(recipe.id, /^[0-9a-f]{24}$/);
  assert.equal(result.recipeId, recipe.id);
  assert.deepEqual(recipe, {
    version: 1,
    id: recipe.id,
    cwd: PROJECT,
    projectName: 'shop',
    argv: ['node', 'server.js'],
    port: 5173,
    framework: 'vite',
    source: 'external',
    createdAt: NOW + 5000,
    lastUsedAt: NOW + 5000,
  });
  assert.deepEqual(store.items, [recipe]);
  assert.equal(world.processes.size, 0);
  assert.equal(world.listeners.length, 0);
  assert.deepEqual(result.snapshot, {
    scannedAt: NOW + 5000,
    services: [],
    recent: [expectedRecent(recipe)],
    starting: [],
    ignoredCount: 0,
    warnings: [],
  });
  assert.equal(
    JSON.stringify(result.snapshot).includes(String(ROOT_PID)),
    false,
  );
  assert.equal(Object.hasOwn(result, 'restartUnavailableReason'), false);
});

test('stopService returns stale without signaling or saving when the target is gone', async () => {
  const { controller, control, store, world } = setup();
  const before = await controller.getSnapshot();
  world.removePids([ROOT_PID, CHILD_PID]);

  const result = await controller.stopService({ targetId: before.services[0].targetId });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'stale');
  assert.equal(typeof result.message, 'string');
  assert.deepEqual(control.calls, []);
  assert.deepEqual(store.calls.upsert, []);
  assert.deepEqual(result.snapshot, {
    scannedAt: NOW,
    services: [],
    recent: [],
    starting: [],
    ignoredCount: 0,
    warnings: [],
  });
});

test('stopService rejects a target swapped to a new process with the same pid and ports', async () => {
  const { controller, control, store, world } = setup();
  const before = await controller.getSnapshot();
  const oldTargetId = before.services[0].targetId;

  world.processes.set(
    ROOT_PID,
    proc(ROOT_PID, 1, {
      startedAt: ROOT_STARTED_AT + 60_000,
      rssKb: 131072,
      command: 'node server.js',
    }),
  );
  world.processes.set(
    CHILD_PID,
    proc(CHILD_PID, ROOT_PID, {
      startedAt: CHILD_STARTED_AT + 60_000,
      rssKb: 65536,
      command: 'node worker.js',
    }),
  );

  const result = await controller.stopService({ targetId: oldTargetId });
  const after = await controller.getSnapshot();
  assert.notEqual(after.services[0].targetId, oldTargetId);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'stale');
  assert.deepEqual(control.calls, []);
  assert.deepEqual(store.calls.upsert, []);
  assert.equal(result.snapshot.services[0].targetId, after.services[0].targetId);
  assert.equal(world.processes.size, 2);
  assert.equal(world.listeners.length, 2);
});

test('stopService rejects a target whose observed listener port set changed', async () => {
  const { controller, control, store, world } = setup();
  const before = await controller.getSnapshot();
  world.listeners = [
    listener(ROOT_PID, 5173),
    listener(CHILD_PID, 5175),
  ];

  const result = await controller.stopService({
    targetId: before.services[0].targetId,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'stale');
  assert.deepEqual(control.calls, []);
  assert.deepEqual(store.calls.upsert, []);
  assert.deepEqual(result.snapshot.services[0].ports, [5173, 5175]);
});

test('stopService reports still-running after SIGTERM and offers force without saving', async () => {
  const { controller, control, store, world } = setup({
    config: { stopGraceMs: STOP_GRACE_MS },
    controlOptions: { surviveTerm: [ROOT_PID, CHILD_PID] },
  });
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'still-running');
  assert.equal(result.canForce, true);
  assert.equal(typeof result.message, 'string');
  assert.deepEqual(control.calls, [
    {
      pids: [ROOT_PID, CHILD_PID],
      options: { force: false, graceMs: STOP_GRACE_MS },
    },
  ]);
  assert.deepEqual(store.calls.upsert, []);
  assert.equal(store.items.length, 0);
  assert.deepEqual(result.snapshot.services, [expectedService()]);
  assert.deepEqual(result.snapshot.recent, []);
  assert.equal(world.processes.size, 2);

  const forced = await controller.stopService({
    targetId: result.snapshot.services[0].targetId,
    force: true,
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.restartSaved, true);
  assert.equal(control.calls.length, 2);
  assert.deepEqual(control.calls[1], {
    pids: [ROOT_PID, CHILD_PID],
    options: { force: true, graceMs: STOP_GRACE_MS },
  });
  assert.equal(store.calls.upsert.length, 1);
  assert.deepEqual(forced.snapshot.services, []);
  assert.equal(forced.snapshot.recent.length, 1);
  assert.equal(world.processes.size, 0);
});

test('stopService only treats the boolean true as forced', async () => {
  for (const force of [undefined, false, 1, 'true', {}, []]) {
    const { controller, control } = setup({
      controlOptions: { surviveTerm: [ROOT_PID, CHILD_PID] },
    });
    const result = await controller.stopService({
      targetId: INITIAL_TARGET_ID,
      force,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'still-running');
    assert.equal(result.canForce, true);
    assert.equal(control.calls.length, 1);
    assert.deepEqual(control.calls[0].options, { force: false, graceMs: 4000 });
  }
});

test('stopService does not offer canForce when a forced attempt still leaves the target alive', async () => {
  const { controller, control, store, world } = setup({
    controlOptions: { surviveForce: [ROOT_PID, CHILD_PID] },
  });
  const result = await controller.stopService({
    targetId: INITIAL_TARGET_ID,
    force: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'still-running');
  assert.equal(Object.hasOwn(result, 'canForce'), false);
  assert.equal(control.calls[0].options.force, true);
  assert.deepEqual(store.calls.upsert, []);
  assert.equal(result.snapshot.services.length, 1);
  assert.equal(world.processes.size, 2);
});

test('stopService refuses success when an old port is still listening after exit', async () => {
  const { controller, control, store } = setup({
    controlOptions: {
      afterExit(world) {
        if (!world.listeners.some((entry) => entry.port === 5173)) {
          world.addListener(listener(7777, 5173));
        }
      },
    },
  });
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });

  assert.equal(control.calls.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'still-running');
  assert.equal(Object.hasOwn(result, 'canForce'), false);
  assert.match(result.message, /port/i);
  assert.deepEqual(store.calls.upsert, []);
  assert.deepEqual(result.snapshot.services, []);
  assert.equal(result.snapshot.ignoredCount, 1);
  assert.deepEqual(result.snapshot.recent, []);
});

test('stopService does not trust an exited:true result that still reports remaining pids', async () => {
  const { controller, store } = setup({
    controlOptions: {
      surviveTerm: [ROOT_PID, CHILD_PID],
      reportExited: true,
    },
  });
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'still-running');
  assert.equal(result.canForce, true);
  assert.deepEqual(store.calls.upsert, []);
  assert.deepEqual(result.snapshot.services, [expectedService()]);
  assert.deepEqual(result.snapshot.recent, []);
});

test('stopService refuses success when a fresh scan still shows an old PID after exit', async () => {
  const fixture = serviceFixture();
  const world = createWorld(fixture);
  const control = {
    calls: [],
    async terminatePids(pids, options) {
      control.calls.push({ pids: [...pids], options: { ...options } });
      // Claim success and drop the listeners, but leave the old processes
      // in the process table; only the fresh scan can catch this.
      world.listeners = world.listeners.filter(
        (entry) => !pids.includes(entry.pid),
      );
      return { exited: true, remaining: [] };
    },
  };
  const { controller, store } = setup({ fixture, world, control });
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });

  assert.equal(control.calls.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'still-running');
  assert.equal(result.canForce, true);
  assert.match(result.message, /still running/i);
  assert.deepEqual(store.calls.upsert, []);
  assert.deepEqual(result.snapshot.services, []);
  assert.deepEqual(result.snapshot.recent, []);
  assert.equal(world.processes.size, 2);
});

test('a PID reused by a different process does not count as the old target', async () => {
  const fixture = serviceFixture();
  const world = createWorld(fixture);
  const spyControl = {
    calls: [],
    async terminatePids(pids, options) {
      spyControl.calls.push({ pids: [...pids], options: { ...options } });
      // Old processes exit; a different process later reuses the root PID.
      world.removePids([ROOT_PID, CHILD_PID]);
      world.addProcess(
        proc(ROOT_PID, 1, {
          startedAt: ROOT_STARTED_AT + 90_000,
          command: 'sleep 30',
          executable: '/bin/sleep',
        }),
        '/tmp/elsewhere',
      );
      return { exited: true, remaining: [] };
    },
  };
  const { controller, store } = setup({
    fixture,
    world,
    control: spyControl,
    config: { stopGraceMs: STOP_GRACE_MS },
  });

  const result = await controller.stopService({
    targetId: INITIAL_TARGET_ID,
  });
  assert.equal(spyControl.calls.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, true);
  assert.equal(store.calls.upsert.length, 1);
  assert.equal(world.processes.has(ROOT_PID), true);
  assert.equal(result.snapshot.services.length, 0);
});

test('stopService does not confirm success when the post-stop verification scan fails', async () => {
  const fixture = serviceFixture();
  const world = createWorld(fixture);
  let scans = 0;
  const scanner = {
    async scan() {
      scans += 1;
      if (scans >= 2) {
        const error = new Error('test scanner offline');
        error.code = 'SCAN_LSOF_FAILED';
        throw error;
      }
      return world.scanner.scan();
    },
  };
  const { controller, store } = setup({ fixture, world, scanner });
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(scans, 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'stop-unconfirmed');
  assert.equal(Object.hasOwn(result, 'snapshot'), false);
  assert.deepEqual(store.calls.upsert, []);
});

test('stopService reports a coded failure when process control throws and saves nothing', async () => {
  const { controller, store, world } = setup({
    controlOptions: {
      throwError: new Error('sentinel secret from injected control'),
    },
  });
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'stop-failed');
  assert.equal(result.message.includes('sentinel'), false);
  assert.deepEqual(store.calls.upsert, []);
  assert.equal(result.snapshot.services.length, 1);
  assert.equal(world.processes.size, 2);
});

test('stopService returns stale for a missing, unknown, or non-string target id', async () => {
  const { controller, control, store } = setup();
  const unknown = await controller.stopService({ targetId: 'not-a-real-target' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'stale');
  const missing = await controller.stopService({});
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'invalid-target');
  const wrongType = await controller.stopService({ targetId: 42 });
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.code, 'invalid-target');
  assert.deepEqual(control.calls, []);
  assert.deepEqual(store.calls.upsert, []);
});

test('stopping Vite does not signal or save the separately launched Flask service in the same project', async () => {
  const vite = proc(5200, 1, {
    startedAt: NOW - 50_000,
    rssKb: 65_536,
    command: 'vite --port 5173 --strictPort',
    executable: `${PROJECT}/node_modules/.bin/vite`,
  });
  const flask = proc(5300, 1, {
    startedAt: NOW - 40_000,
    rssKb: 32_768,
    command: 'python3 -m flask run --port 5001',
    executable: '/usr/bin/python3',
  });
  const fixture = {
    rootPid: 5200,
    childPid: null,
    startedAt: vite.startedAt,
    processes: [vite, flask],
    listeners: [listener(5200, 5173), listener(5300, 5001, { command: 'python3' })],
    cwds: new Map([
      [5200, PROJECT],
      [5300, PROJECT],
    ]),
    projects: new Map([[PROJECT, { name: 'shop', framework: null }]]),
  };
  const { controller, control, store, world } = setup({ fixture });
  const before = await controller.getSnapshot();
  assert.equal(before.services.length, 2);
  const viteTarget = before.services.find((service) => service.ports.includes(5173));
  const flaskTarget = before.services.find((service) => service.ports.includes(5001));
  assert.ok(viteTarget);
  assert.ok(flaskTarget);
  assert.notEqual(viteTarget.targetId, flaskTarget.targetId);

  const result = await controller.stopService({ targetId: viteTarget.targetId });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, true);
  assert.deepEqual(control.calls, [
    { pids: [5200], options: { force: false, graceMs: 4000 } },
  ]);
  assert.equal(store.calls.upsert.length, 1);
  assert.deepEqual(store.calls.upsert[0].argv, [
    'vite',
    '--port',
    '5173',
    '--strictPort',
  ]);
  assert.equal(world.processes.has(5300), true);
  assert.equal(world.listeners.some((entry) => entry.port === 5001), true);
  assert.equal(result.snapshot.services.length, 1);
  assert.equal(result.snapshot.services[0].targetId, flaskTarget.targetId);
  assert.equal(result.snapshot.services[0].projectName, 'shop');
  assert.equal(result.snapshot.recent.length, 1);
  assert.equal(result.snapshot.recent[0].port, 5173);
});

test('stopService succeeds honestly without a recipe when the command contains a likely secret', async () => {
  const fixture = serviceFixture({
    root: {
      command: 'node server.js --api-key "super-secret-value"',
    },
  });
  const { controller, store } = setup({ fixture });
  const before = await controller.getSnapshot();
  assert.equal(
    before.services[0].detail.command,
    'node server.js --api-key ***',
  );
  assert.equal(JSON.stringify(before).includes('super-secret-value'), false);

  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'sensitive-argv');
  assert.equal(Object.hasOwn(result, 'recipeId'), false);
  assert.equal(Object.hasOwn(result, 'saveError'), false);
  assert.deepEqual(store.calls.upsert, []);
  assert.equal(result.closedSaved, true);
  assert.match(result.closedId, /^closed-/);
  assert.deepEqual(store.calls.recordClosed, [
    {
      id: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      reason: 'sensitive-argv',
      lastUsedAt: NOW,
    },
  ]);
  assert.equal(JSON.stringify(result).includes('super-secret-value'), false);
  assert.deepEqual(result.snapshot.services, []);
  assert.deepEqual(result.snapshot.recent, [
    {
      recipeId: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      lastUsedAt: NOW,
      canRestart: false,
      reason: 'sensitive-argv',
      hasRecipe: false,
    },
  ]);
});

test('stopService succeeds honestly without a recipe when the command is ambiguous', async () => {
  const fixture = serviceFixture({
    root: {
      command: 'vite --port 5173 --open',
      executable: `${PROJECT}/node_modules/.bin/vite`,
    },
    projects: new Map([[PROJECT, { name: 'shop', framework: 'vite' }]]),
  });
  const { controller, store } = setup({ fixture });
  const before = await controller.getSnapshot();
  assert.equal(before.services[0].framework, 'vite');
  assert.equal(before.services[0].detail.command, 'vite --port 5173 --open');

  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'ambiguous-command');
  assert.equal(Object.hasOwn(result, 'recipeId'), false);
  assert.deepEqual(store.calls.upsert, []);
  assert.equal(result.closedSaved, true);
  assert.match(result.closedId, /^closed-/);
  assert.deepEqual(store.calls.recordClosed, [
    {
      id: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      reason: 'ambiguous-command',
      lastUsedAt: NOW,
    },
  ]);
  assert.deepEqual(result.snapshot.services, []);
  assert.deepEqual(result.snapshot.recent, [
    {
      recipeId: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      lastUsedAt: NOW,
      canRestart: false,
      reason: 'ambiguous-command',
      hasRecipe: false,
    },
  ]);
});

test('stopService keeps a display-only Recently closed row when saving the recipe fails', async () => {
  const { controller, store, clock } = setup();
  const before = await controller.getSnapshot();
  store.setUpsertError(
    new RecipeStoreError(
      'recipe-store-write-failed',
      'The recipe file could not be saved.',
    ),
  );
  clock.now = NOW + 7000;
  const result = await controller.stopService({
    targetId: before.services[0].targetId,
  });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'recipe-store-save-failed');
  assert.equal(result.closedSaved, true);
  assert.match(result.closedId, /^closed-/);
  assert.equal(Object.hasOwn(result, 'message'), false);
  assert.equal(Object.hasOwn(result, 'saveError'), false);
  assert.equal(Object.hasOwn(result, 'recipeId'), false);
  assert.equal(store.calls.upsert.length, 1);
  assert.deepEqual(store.calls.recordClosed, [
    {
      id: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      reason: 'recipe-store-save-failed',
      lastUsedAt: NOW + 7000,
    },
  ]);
  assert.deepEqual(store.items, []);
  assert.equal(store.closedItems.length, 1);
  assert.deepEqual(result.snapshot.services, []);
  assert.deepEqual(result.snapshot.recent, [
    {
      recipeId: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      lastUsedAt: NOW + 7000,
      canRestart: false,
      reason: 'recipe-store-save-failed',
      hasRecipe: false,
    },
  ]);
  assert.deepEqual(result.snapshot.warnings, []);
});

test('stopService falls back to a display-only row when the restart recipe is not retained', async () => {
  const { controller, store } = setup();
  store.setRetainOnUpsert(false);
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'recipe-store-not-retained');
  assert.equal(result.closedSaved, true);
  assert.match(result.closedId, /^closed-/);
  assert.equal(Object.hasOwn(result, 'message'), false);
  assert.equal(Object.hasOwn(result, 'recipeId'), false);
  assert.equal(store.calls.upsert.length, 1);
  assert.deepEqual(store.calls.recordClosed, [
    {
      id: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      reason: 'recipe-store-not-retained',
      lastUsedAt: NOW,
    },
  ]);
  assert.deepEqual(result.snapshot.recent, [
    {
      recipeId: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      lastUsedAt: NOW,
      canRestart: false,
      reason: 'recipe-store-not-retained',
      hasRecipe: false,
    },
  ]);
});

test('stopService reports honestly when neither the recipe nor its closed-history fallback can be saved', async () => {
  const { controller, store } = setup();
  store.setUpsertError(
    new RecipeStoreError(
      'recipe-store-write-failed',
      'The recipe file could not be saved.',
    ),
  );
  store.setRecordClosedError(
    new RecipeStoreError(
      'recipe-store-write-failed',
      'The recent history entry could not be saved.',
    ),
  );
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'recipe-store-save-failed');
  assert.equal(Object.hasOwn(result, 'closedSaved'), false);
  assert.equal(
    result.message,
    'The service was stopped, but neither its restart recipe nor its recent history could be saved.',
  );
  assert.deepEqual(result.saveError, {
    code: 'recipe-store-write-failed',
    message: 'The recipe file could not be saved.',
  });
  assert.equal(store.calls.upsert.length, 1);
  assert.equal(store.calls.recordClosed.length, 1);
  assert.deepEqual(result.snapshot.services, []);
  assert.deepEqual(result.snapshot.recent, []);
});

test('stopService records a display-only closure when a partial store cannot upsert recipes', async () => {
  const { controller, store } = setup();
  store.upsert = undefined;
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'recipe-store-unavailable');
  assert.equal(result.closedSaved, true);
  assert.match(result.closedId, /^closed-/);
  assert.equal(store.calls.upsert.length, 0);
  assert.deepEqual(store.calls.recordClosed, [
    {
      id: result.closedId,
      projectName: 'shop',
      url: 'http://localhost:5173',
      port: 5173,
      reason: 'recipe-store-unavailable',
      lastUsedAt: NOW,
    },
  ]);
  assert.equal(store.closedItems.length, 1);
  assert.equal(result.snapshot.recent.length, 1);
  assert.equal(result.snapshot.recent[0].reason, 'recipe-store-unavailable');
  assert.equal(result.snapshot.recent[0].canRestart, false);
});

test('when no recipe store is supplied, snapshot warns and a stop still succeeds without saving', async () => {
  const { controller } = setup({ store: null });
  const before = await controller.getSnapshot();
  assert.deepEqual(before.services, [expectedService()]);
  assert.deepEqual(before.warnings, [
    {
      code: 'recipe-store-unavailable',
      message:
        'Recipe storage is not available, so recent recipes cannot be shown.',
    },
  ]);
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'recipe-store-unavailable');
  assert.equal(Object.hasOwn(result, 'closedSaved'), false);
  assert.equal(typeof result.message, 'string');
  assert.deepEqual(result.snapshot.services, []);
  assert.deepEqual(result.snapshot.recent, []);
  assert.deepEqual(result.snapshot.warnings, before.warnings);
});

test('stopping the same un-restartable service again refreshes one closed-history entry', async () => {
  const fixture = serviceFixture({
    root: { command: 'vite --port 5173 --open' },
  });
  const { controller, store, world, clock } = setup({ fixture });
  const first = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(first.closedSaved, true);

  // The user starts the same service again outside Port Master, then stops it
  // here a second time. It should update the existing Recently closed row.
  for (const record of fixture.processes) {
    world.addProcess(record, fixture.cwds.get(record.pid));
  }
  for (const entry of fixture.listeners) world.addListener(entry);
  clock.now = NOW + 9000;

  const second = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(second.closedSaved, true);
  assert.equal(second.closedId, first.closedId);
  assert.equal(store.closedItems.length, 1);
  assert.equal(second.snapshot.recent.length, 1);
  assert.equal(second.snapshot.recent[0].recipeId, first.closedId);
  assert.equal(second.snapshot.recent[0].lastUsedAt, NOW + 9000);
});

test('stop still succeeds and says so when the closed-history record cannot be saved', async () => {
  const fixture = serviceFixture({
    root: { command: 'vite --port 5173 --open' },
  });
  const { controller, store } = setup({ fixture });
  store.setRecordClosedError(
    new RecipeStoreError('recipe-store-write-failed', 'The recipe file could not be saved.'),
  );
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(result.restartUnavailableReason, 'ambiguous-command');
  assert.equal(Object.hasOwn(result, 'closedSaved'), false);
  assert.equal(result.saveError.code, 'recipe-store-write-failed');
  assert.match(result.message, /recent/i);
  assert.deepEqual(result.snapshot.recent, []);
});

test('stop does not claim a recent history entry that the store did not retain', async () => {
  const fixture = serviceFixture({
    root: { command: 'vite --port 5173 --open' },
  });
  const { controller, store } = setup({ fixture });
  store.setRetainOnRecordClosed(false);
  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, false);
  assert.equal(Object.hasOwn(result, 'closedSaved'), false);
  assert.equal(typeof result.message, 'string');
  assert.deepEqual(result.snapshot.recent, []);
});

test('a verified stop and forgetRecipe persist through the real recipe store', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'port-master-controller-'));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'storages', 'port-master', 'recipes.json');
  const store = createRecipeStore({ filePath, maxEntries: 8 });
  const { controller, clock } = setup({ store });
  clock.now = NOW + 3000;

  const result = await controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.restartSaved, true);
  assert.equal(result.snapshot.recent.length, 1);
  assert.equal(result.snapshot.recent[0].recipeId, result.recipeId);

  const reopened = createRecipeStore({ filePath, maxEntries: 8 });
  const saved = await reopened.load();
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].argv, ['node', 'server.js']);
  assert.equal(saved[0].id, result.recipeId);
  assert.equal(saved[0].source, 'external');
  assert.equal(saved[0].port, 5173);

  const forgotten = await controller.forgetRecipe({ recipeId: result.recipeId });
  assert.equal(forgotten.ok, true);
  assert.deepEqual(forgotten.snapshot.recent, []);
  const afterForget = createRecipeStore({ filePath, maxEntries: 8 });
  assert.deepEqual(await afterForget.load(), []);
});

test('an un-restartable stop stays in recently closed through a fresh controller and cannot be restarted', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'port-master-closed-'));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'storages', 'port-master', 'recipes.json');
  const store = createRecipeStore({ filePath, maxEntries: 8 });
  const fixture = serviceFixture({
    root: {
      command: 'vite --port 5173 --open',
      executable: `${PROJECT}/node_modules/.bin/vite`,
    },
    projects: new Map([[PROJECT, { name: 'shop', framework: 'vite' }]]),
  });
  const first = setup({ fixture, store });
  first.clock.now = NOW + 4000;
  const result = await first.controller.stopService({ targetId: INITIAL_TARGET_ID });
  assert.equal(result.ok, true);
  assert.equal(result.closedSaved, true);
  assert.equal(result.snapshot.recent.length, 1);
  assert.equal(result.snapshot.recent[0].canRestart, false);
  assert.equal(result.snapshot.recent[0].reason, 'ambiguous-command');
  assert.equal(result.snapshot.recent[0].hasRecipe, false);

  // A fresh controller and store see the entry after a DSH restart. Only the
  // safe display fields were persisted: no argv/command/cwd was recorded.
  const reopened = createRecipeStore({ filePath, maxEntries: 8 });
  assert.deepEqual(await reopened.load(), []);
  const closed = reopened.listClosed();
  assert.equal(closed.length, 1);
  assert.equal(closed[0].id, result.closedId);
  assert.deepEqual(closed[0], {
    id: result.closedId,
    projectName: 'shop',
    url: 'http://localhost:5173',
    port: 5173,
    reason: 'ambiguous-command',
    lastUsedAt: NOW + 4000,
  });
  const raw = await readFile(filePath, 'utf8');
  assert.equal(raw.includes('--open'), false);

  const second = setup({ world: createWorld({}), store: reopened });
  const snapshot = await second.controller.getSnapshot();
  assert.deepEqual(snapshot.recent, result.snapshot.recent);
  const restart = await second.controller.restartRecipe({ recipeId: result.closedId });
  assert.equal(restart.ok, false);
  assert.equal(restart.code, 'recipe-not-found');
  assert.deepEqual(second.world.listeners, []);
});

// --- recent recipes ---------------------------------------------------------

test('recent recipes are sorted by last use and capped by recentLimit', async () => {
  const old = savedRecipe({
    argv: ['node', 'old.js'],
    port: 4100,
    projectName: 'old-project',
    now: NOW - 3000,
  });
  const middle = savedRecipe({
    argv: ['node', 'middle.js'],
    port: 4200,
    projectName: 'middle-project',
    now: NOW - 2000,
  });
  const newest = savedRecipe({
    argv: ['node', 'newest.js'],
    port: 4300,
    projectName: 'newest-project',
    now: NOW - 1000,
  });
  const world = createWorld({});
  const store = createFakeStore([old, newest, middle]);
  const { controller } = setup({
    world,
    store,
    config: { recentLimit: 2 },
    fixture: { projects: new Map() },
  });

  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, []);
  assert.deepEqual(snapshot.recent, [
    expectedRecent(newest),
    expectedRecent(middle),
  ]);
  assert.equal(JSON.stringify(snapshot.recent).includes('old.js'), false);
  assert.equal(JSON.stringify(snapshot.recent).includes('argv'), false);
});

test('recently closed history and restartable recipes share one order and recentLimit', async () => {
  const recipeOld = savedRecipe({
    argv: ['node', 'old.js'],
    port: 4100,
    projectName: 'recipe-old',
    now: NOW - 4000,
  });
  const recipeNew = savedRecipe({
    argv: ['node', 'new.js'],
    port: 4200,
    projectName: 'recipe-new',
    now: NOW - 1000,
  });
  const closedNewer = {
    id: 'closed-000000000000000000000001',
    projectName: 'complex-new',
    url: 'http://localhost:5300',
    port: 5300,
    reason: 'sensitive-argv',
    lastUsedAt: NOW - 2000,
  };
  const closedOldest = {
    id: 'closed-000000000000000000000002',
    projectName: 'complex-old',
    url: 'http://localhost:5400',
    port: 5400,
    reason: 'ambiguous-command',
    lastUsedAt: NOW - 5000,
  };
  const store = createFakeStore([recipeOld, recipeNew], [closedNewer, closedOldest]);
  const { controller } = setup({
    world: createWorld({}),
    store,
    config: { recentLimit: 3 },
    fixture: { projects: new Map() },
  });
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.recent, [
    expectedRecent(recipeNew),
    {
      recipeId: closedNewer.id,
      projectName: 'complex-new',
      url: 'http://localhost:5300',
      port: 5300,
      lastUsedAt: closedNewer.lastUsedAt,
      canRestart: false,
      reason: 'sensitive-argv',
      hasRecipe: false,
    },
    expectedRecent(recipeOld),
  ]);
});

test('a saved restartable recipe takes precedence over an older closed-history row for the same service', async () => {
  const recipe = savedRecipe({ now: NOW - 1000 });
  const closed = {
    id: 'closed-000000000000000000000004',
    projectName: 'shop',
    url: 'http://localhost:5173',
    port: 5173,
    reason: 'ambiguous-command',
    lastUsedAt: NOW - 500,
  };
  const store = createFakeStore([recipe], [closed]);
  const { controller } = setup({
    world: createWorld({}),
    store,
    fixture: { projects: new Map() },
  });
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.recent, [expectedRecent(recipe)]);
});

test('a recently closed service is hidden while the same project and port is running again', async () => {
  const closed = {
    id: 'closed-000000000000000000000003',
    projectName: 'shop',
    url: 'http://localhost:5173',
    port: 5173,
    reason: 'ambiguous-command',
    lastUsedAt: NOW - 1000,
  };
  const store = createFakeStore([], [closed]);
  const { controller } = setup({ store });
  const snapshot = await controller.getSnapshot();
  assert.equal(snapshot.services.length, 1);
  assert.deepEqual(snapshot.recent, []);
  assert.equal(store.closedItems.length, 1);
});

test('a recent recipe is hidden while the same external service is running', async () => {
  const hidden = savedRecipe({ now: NOW - 5000 });
  const other = savedRecipe({
    cwd: OTHER_PROJECT,
    argv: ['python3', '-m', 'http.server', '8000'],
    port: 8000,
    projectName: 'other',
    framework: 'http.server',
    now: NOW - 1000,
  });
  const store = createFakeStore([other, hidden]);
  const { controller } = setup({ store });

  const snapshot = await controller.getSnapshot();
  assert.equal(snapshot.services.length, 1);
  assert.deepEqual(snapshot.recent, [expectedRecent(other)]);
  assert.equal(store.items.some((recipe) => recipe.id === hidden.id), true);
});

// --- store read errors and forget -------------------------------------------

test('store load failures become warnings without hiding services', async () => {
  const good = savedRecipe({
    argv: ['node', 'cached.js'],
    port: 4300,
    projectName: 'cached',
    now: NOW - 1000,
  });
  const store = createFakeStore([good]);
  const corrupt = new RecipeStoreError(
    'recipe-store-corrupt',
    'The saved recipe file is not valid, so it was left unchanged.',
  );
  store.setLoadError(corrupt);
  const { controller, loggerCalls } = setup({ store });

  const first = await controller.getSnapshot();
  assert.deepEqual(first.services, [expectedService()]);
  assert.deepEqual(first.recent, []);
  assert.deepEqual(first.warnings, [
    {
      code: 'recipe-store-corrupt',
      message: 'The saved recipe file is not valid, so it was left unchanged.',
    },
  ]);
  assert.equal(first.starting.length, 0);
  assert.equal(first.ignoredCount, 0);
  assert.equal(loggerCalls.length, 1);

  const second = await controller.getSnapshot();
  assert.deepEqual(second.warnings, first.warnings);
  assert.deepEqual(second.services, [expectedService()]);
  assert.equal(loggerCalls.length, 1);

  store.setLoadError(null);
  const recovered = await controller.getSnapshot();
  assert.deepEqual(recovered.warnings, []);
  assert.deepEqual(recovered.recent, [expectedRecent(good)]);
});

test('store list failures are reported with a safe warning instead of crashing', async () => {
  const store = createFakeStore([]);
  store.setListError(new Error('raw internal path /Users/me/private'));
  const { controller } = setup({ store });
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, [expectedService()]);
  assert.deepEqual(snapshot.recent, []);
  assert.deepEqual(snapshot.warnings, [
    {
      code: 'recipe-store-unreadable',
      message: 'The saved recipe list could not be read.',
    },
  ]);
  assert.equal(JSON.stringify(snapshot).includes('/Users/me/private'), false);
});

test('forgetRecipe removes one recipe by id and returns the refreshed snapshot', async () => {
  const first = savedRecipe({
    argv: ['node', 'first.js'],
    port: 4100,
    projectName: 'first',
    now: NOW - 2000,
  });
  const second = savedRecipe({
    argv: ['node', 'second.js'],
    port: 4200,
    projectName: 'second',
    now: NOW - 1000,
  });
  const store = createFakeStore([first, second]);
  const { controller } = setup({ store });

  const result = await controller.forgetRecipe({ recipeId: first.id });
  assert.equal(result.ok, true);
  assert.deepEqual(store.calls.remove, [first.id]);
  assert.deepEqual(result.snapshot.recent, [expectedRecent(second)]);
  assert.deepEqual(store.items.map((recipe) => recipe.id), [second.id]);
});

test('forgetRecipe reports a missing recipe without throwing', async () => {
  const first = savedRecipe({
    argv: ['node', 'first.js'],
    port: 4100,
    projectName: 'first',
    now: NOW - 1000,
  });
  const store = createFakeStore([first]);
  const { controller } = setup({ store });
  const result = await controller.forgetRecipe({ recipeId: '0'.repeat(24) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'recipe-not-found');
  assert.equal(typeof result.message, 'string');
  assert.deepEqual(store.calls.remove, ['0'.repeat(24)]);
  assert.deepEqual(result.snapshot.recent, [expectedRecent(first)]);
});

test('forgetRecipe surfaces store failures with a coded result and a safe snapshot', async () => {
  const first = savedRecipe({
    argv: ['node', 'first.js'],
    port: 4100,
    projectName: 'first',
    now: NOW - 1000,
  });
  const store = createFakeStore([first]);
  store.setRemoveError(
    new RecipeStoreError(
      'recipe-store-write-failed',
      'The recipe file could not be saved.',
    ),
  );
  const { controller } = setup({ store });
  const result = await controller.forgetRecipe({ recipeId: first.id });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'recipe-store-write-failed');
  assert.equal(result.message, 'The recipe file could not be saved.');
  assert.deepEqual(result.snapshot.recent, [expectedRecent(first)]);
  assert.deepEqual(result.snapshot.services, [expectedService()]);
});

test('forgetRecipe rejects an invalid recipe id before touching the store', async () => {
  const store = createFakeStore([]);
  const { controller } = setup({ store });
  for (const recipeId of [undefined, null, '', 42, {}]) {
    const result = await controller.forgetRecipe({ recipeId });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'invalid-recipe-id');
  }
  assert.deepEqual(store.calls.remove, []);
});

test('forgetRecipe reports unavailable storage without throwing', async () => {
  const { controller } = setup({ store: null });
  const result = await controller.forgetRecipe({ recipeId: 'a'.repeat(24) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'recipe-store-unavailable');
  assert.equal(result.message, 'Recipe storage is not available.');
  assert.deepEqual(result.snapshot.services, [expectedService()]);
  assert.deepEqual(result.snapshot.recent, []);
  assert.equal(result.snapshot.warnings[0].code, 'recipe-store-unavailable');
});

// --- display safety and metadata resilience --------------------------------

test('detail.command redacts quoted assignments, header values, and compound quoted tokens', async () => {
  const cases = [
    {
      command: 'node server.js --api-key "super-secret-value"',
      expected: 'node server.js --api-key ***',
      secret: 'super-secret-value',
    },
    {
      command: 'node server.js API_KEY="env-secret alpha beta"',
      expected: 'node server.js ***',
      secret: 'env-secret',
    },
    {
      command: 'node server.js --api-key=inline-secret-value',
      expected: 'node server.js ***',
      secret: 'inline-secret-value',
    },
    {
      command: 'node server.js -H "Authorization: Bearer bearer-secret-token"',
      expected: 'node server.js -H ***',
      secret: 'bearer-secret-token',
    },
    {
      command: 'node server.js "--config=foo --api-key top-secret-value"',
      expected: 'node server.js ***',
      secret: 'top-secret-value',
    },
  ];
  for (const entry of cases) {
    const fixture = serviceFixture({
      root: { command: entry.command },
    });
    const { controller } = setup({ fixture });
    const snapshot = await controller.getSnapshot();
    assert.equal(snapshot.services.length, 1, entry.command);
    assert.equal(snapshot.services[0].detail.command, entry.expected);
    assert.equal(JSON.stringify(snapshot).includes(entry.secret), false);
  }
});

test('detail.command masks quoted credential URLs, node -e expressions, and quoted env assignments', async () => {
  const cases = [
    {
      command: 'node server.js --url "https://user:pass@example.com/x"',
      expected: 'node server.js --url ***',
      secret: 'user:pass',
    },
    {
      command: "node -e fetch('https://user:pass@example.com/x')",
      expected: 'node -e ***',
      secret: 'user:pass',
    },
    {
      command: 'node -e "fetch(\'https://user:pass@example.com/x\')"',
      expected: 'node -e ***',
      secret: 'user:pass',
    },
    {
      command: 'node server.js "API_KEY=env-secret-alpha"',
      expected: 'node server.js ***',
      secret: 'env-secret-alpha',
    },
    {
      command: "node server.js 'API_KEY=env-secret-beta'",
      expected: 'node server.js ***',
      secret: 'env-secret-beta',
    },
    {
      command: 'node -e "process.env.API_KEY=\'env-secret-gamma\'"',
      expected: 'node -e ***',
      secret: 'env-secret-gamma',
    },
    {
      command: 'node server.js "API_KEY=escaped\\-env-secret"',
      expected: 'node server.js ***',
      secret: 'escaped\\-env-secret',
    },
  ];
  for (const entry of cases) {
    const base = serviceFixture({
      root: { command: entry.command },
    });
    // The `node -e` expression is not a recognized launcher, so keep only the
    // single launch root here; the child worker would become its own service.
    const fixture = {
      ...base,
      childPid: null,
      processes: [base.processes[0]],
      listeners: [base.listeners[0]],
      cwds: new Map([[ROOT_PID, PROJECT]]),
    };
    const { controller } = setup({ fixture });
    const snapshot = await controller.getSnapshot();
    assert.equal(snapshot.services.length, 1, entry.command);
    assert.equal(snapshot.services[0].detail.command, entry.expected);
    assert.equal(JSON.stringify(snapshot).includes(entry.secret), false);
  }
});

test('detail.command masks spaced assignments and credential-shaped tokens in expressions and URL paths', async () => {
  const cases = [
    {
      command: 'node -e "API_KEY = env-secret-alpha"',
      expected: 'node -e ***',
      secret: 'env-secret-alpha',
    },
    {
      command: 'node server.js "API_KEY = env-secret-alpha"',
      expected: 'node server.js ***',
      secret: 'env-secret-alpha',
    },
    {
      command: 'node server.js "TOKEN = abcdefgh"',
      expected: 'node server.js ***',
      secret: 'abcdefgh',
    },
    {
      command: 'node server.js TOKEN = abcdefgh',
      expected: 'node server.js *** *** ***',
      secret: 'abcdefgh',
    },
    {
      command: 'node -e "const x = \'API_KEY = env-secret-alpha\'"',
      expected: 'node -e ***',
      secret: 'env-secret-alpha',
    },
    {
      command: 'node -e "const k=\'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa\';fetch(k)"',
      expected: 'node -e ***',
      secret: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    {
      command:
        'node server.js --url http://localhost:3000/ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      expected: 'node server.js --url ***',
      secret: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    {
      command:
        'node server.js --url https://example.com/Q2hhbGxlbmdlU2VjcmV0VmFsdWUxMjM0NTY3ODkw',
      expected: 'node server.js --url ***',
      secret: 'Q2hhbGxlbmdlU2VjcmV0VmFsdWUxMjM0NTY3ODkw',
    },
  ];
  for (const entry of cases) {
    const base = serviceFixture({
      root: { command: entry.command },
    });
    const fixture = {
      ...base,
      childPid: null,
      processes: [base.processes[0]],
      listeners: [base.listeners[0]],
      cwds: new Map([[ROOT_PID, PROJECT]]),
    };
    const { controller } = setup({ fixture });
    const snapshot = await controller.getSnapshot();
    assert.equal(snapshot.services.length, 1, entry.command);
    assert.equal(snapshot.services[0].detail.command, entry.expected);
    assert.equal(JSON.stringify(snapshot).includes(entry.secret), false);
  }
});

test('detail.command keeps ordinary harmless commands readable', async () => {
  const commands = [
    'npm run dev -- --host 0.0.0.0 --port 5173',
    'vite --host 127.0.0.1 --port 5173',
    'node server.js --url http://localhost:3000/api',
    'node server.js --host=0.0.0.0 --port=5173 --url=http://localhost:3000/api',
  ];
  for (const command of commands) {
    const base = serviceFixture({
      root: { command },
    });
    const fixture = {
      ...base,
      childPid: null,
      processes: [base.processes[0]],
      listeners: [base.listeners[0]],
      cwds: new Map([[ROOT_PID, PROJECT]]),
    };
    const { controller } = setup({ fixture });
    const snapshot = await controller.getSnapshot();
    assert.equal(snapshot.services.length, 1, command);
    assert.equal(snapshot.services[0].detail.command, command);
  }
});

test('a project metadata lookup failure is not cached and can recover on the next scan', async () => {
  let calls = 0;
  const projectInfo = async (cwd) => {
    calls += 1;
    assert.equal(cwd, PROJECT);
    if (calls === 1) throw new Error('temporary package.json read failure');
    return { name: 'shop', framework: 'vite' };
  };
  const { controller } = setup({ projectInfo });

  const first = await controller.getSnapshot();
  assert.deepEqual(first.services, []);
  assert.equal(first.ignoredCount, 2);
  assert.deepEqual(first.warnings, []);

  const second = await controller.getSnapshot();
  assert.deepEqual(second.services, [expectedService()]);
  assert.equal(calls, 2);

  const third = await controller.getSnapshot();
  assert.deepEqual(third.services, [expectedService()]);
  assert.equal(calls, 2);
});

// --- serialization ----------------------------------------------------------

test('getSnapshot, checkPort and stopService share one serialized promise queue', async () => {
  const fixture = serviceFixture();
  const world = createWorld(fixture);
  const store = createFakeStore([]);
  const control = createFakeControl(world);
  const projectInfo = createProjectInfo(fixture.projects);
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => {
    markFirstStarted = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let scans = 0;
  let active = 0;
  let maxActive = 0;
  const scanner = {
    async scan() {
      scans += 1;
      const mine = scans;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (mine === 1) {
          markFirstStarted();
          await gate;
        }
        return await world.scanner.scan();
      } finally {
        active -= 1;
      }
    },
  };
  const controller = createController({
    scanner,
    store,
    config: { stopGraceMs: STOP_GRACE_MS },
    now: () => NOW,
    projectInfo,
    processControl: control,
    runtime: RUNTIME,
    logger: { warn() {} },
  });

  const pendingSnapshot = controller.getSnapshot();
  const pendingCheck = controller.checkPort(5173);
  const pendingStop = controller.stopService({ targetId: INITIAL_TARGET_ID });
  await firstStarted;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scans, 1);
  assert.equal(active, 1);
  assert.equal(control.calls.length, 0);
  assert.equal(store.calls.upsert.length, 0);

  releaseFirst();
  const [snapshot, check, stop] = await Promise.all([
    pendingSnapshot,
    pendingCheck,
    pendingStop,
  ]);
  assert.equal(maxActive, 1);
  assert.equal(scans, 4); // snapshot, check, stop's fresh scan, verification scan
  assert.deepEqual(snapshot.services, [expectedService()]);
  assert.equal(check.kind, 'candidate');
  assert.equal(stop.ok, true);
  assert.deepEqual(stop.snapshot.services, []);
  assert.deepEqual(control.calls, [
    {
      pids: [ROOT_PID, CHILD_PID],
      options: { force: false, graceMs: STOP_GRACE_MS },
    },
  ]);
  assert.equal(store.calls.upsert.length, 1);
});

test('a rejected queued operation does not wedge later calls', async () => {
  const { controller, world } = setup();
  const originalScan = world.scanner.scan;
  let failNext = true;
  world.scanner.scan = async () => {
    if (failNext) {
      failNext = false;
      const error = new Error('raw /Users/me/private internal scanner failure');
      error.code = 'SCAN_PS_FAILED';
      throw error;
    }
    return originalScan();
  };
  await assert.rejects(
    controller.getSnapshot(),
    (error) =>
      error.code === 'SCAN_PS_FAILED' &&
      error.message === 'Port Master could not read the local process table.' &&
      !error.message.includes('/Users/me/private'),
  );
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, [expectedService()]);
});
