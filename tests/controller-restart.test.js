import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createController } from '../src/controller.js';
import { recipeFromLaunch } from '../src/recipes.js';
import { resolvePlainNode } from '../scripts/plain-node.mjs';

const NOW = 1_700_000_000_000;
const UID = 501;
const RUNTIME = Object.freeze({
  currentPid: 900,
  dshPorts: [49238],
  dshDirs: ['/Applications/DeepSeek Harness.app', '/Users/me/.dsh'],
  uid: UID,
});
// Under Electron Node, process.execPath is inside DeepSeek Harness.app and is
// correctly protected by the classifier. Fixtures use the ordinary Node on
// PATH so recipe reconstruction stays testable under both runtimes.
const NODE = resolvePlainNode();

// --- temporary projects and a fake process world ---------------------------

async function makeProject(t, name = 'demo') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'port-master-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, name);
  await mkdir(project);
  return { root, project };
}

function proc(pid, ppid, overrides = {}) {
  return {
    pid,
    ppid,
    pgid: pid,
    uid: UID,
    startedAt: NOW - 300_000 + pid,
    rssKb: 4096,
    command: `${NODE} server.js`,
    executable: NODE,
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

function createWorld() {
  const table = new Map();
  const cwdMap = new Map();
  const world = {
    processes: table,
    listeners: [],
    cwds: cwdMap,
    addProcess(record, cwd) {
      table.set(record.pid, { ...record });
      if (typeof cwd === 'string') cwdMap.set(record.pid, cwd);
    },
    addListener(entry) {
      world.listeners.push({ ...entry });
    },
    removePids(pids) {
      const removed = new Set();
      for (const pid of pids) {
        if (table.delete(pid)) removed.add(pid);
        cwdMap.delete(pid);
      }
      world.listeners = world.listeners.filter((entry) => !removed.has(entry.pid));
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

function addService(world, {
  pid,
  ppid = 1,
  cwd,
  ports = [],
  host = '127.0.0.1',
  startedAt = NOW - 200_000 + pid,
  command = `${NODE} server.js`,
  executable = NODE,
}) {
  world.addProcess(
    proc(pid, ppid, { startedAt, command, executable }),
    cwd,
  );
  for (const port of ports) {
    world.addListener(listener(pid, port, { host }));
  }
}

function createFakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

function exitFakeChild(child, code = 0) {
  if (!child) return;
  child.exitCode = code;
  child.emit('exit', code, null);
  child.emit('close', code, null);
}

function createFakeSpawn(world, behavior = {}) {
  const calls = [];
  function spawn(command, args, options) {
    const index = calls.length;
    const call = {
      command,
      args: Array.isArray(args) ? [...args] : args,
      options,
    };
    calls.push(call);
    if (behavior.throwOnSpawn) throw behavior.throwOnSpawn;
    const pid = behavior.pid ? behavior.pid(index) : 5000 + index;
    const child = createFakeChild(pid);
    call.child = child;
    if (behavior.onSpawn) {
      behavior.onSpawn({ child, pid, call, index, world });
    }
    return child;
  }
  spawn.calls = calls;
  return spawn;
}

function createFakeControl(world, {
  surviveTerm = [],
  surviveForce = [],
  onTerminate = null,
  throwError = null,
} = {}) {
  const term = new Set(surviveTerm);
  const forced = new Set(surviveForce);
  const calls = [];
  return {
    calls,
    async terminatePids(pids, options = {}) {
      const list = Array.isArray(pids) ? [...pids] : pids;
      calls.push({ pids: list, options: { ...options } });
      if (onTerminate) await onTerminate({ pids: list, options });
      if (throwError) throw throwError;
      if (!Array.isArray(list) || list.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) {
        throw new TypeError(`invalid pids: ${JSON.stringify(list)}`);
      }
      const force = options.force === true;
      const survivors = force ? forced : term;
      const removable = list.filter(
        (pid) => world.processes.has(pid) && !survivors.has(pid),
      );
      world.removePids(removable);
      const remaining = list.filter((pid) => world.processes.has(pid));
      return { exited: remaining.length === 0, remaining };
    },
  };
}

function cloneRecipe(recipe) {
  if (!recipe || typeof recipe !== 'object') return recipe;
  return {
    ...recipe,
    argv: Array.isArray(recipe.argv) ? recipe.argv.slice() : recipe.argv,
  };
}

function createFakeStore(seed = []) {
  let items = seed.map(cloneRecipe);
  const calls = { load: 0, upsert: [], remove: [] };
  const store = {
    calls,
    get items() {
      return items.map(cloneRecipe);
    },
    async load() {
      calls.load += 1;
      return items.map(cloneRecipe);
    },
    list() {
      return items.map(cloneRecipe);
    },
    async upsert(recipe) {
      calls.upsert.push(cloneRecipe(recipe));
      const index = items.findIndex((entry) => entry.id === recipe.id);
      const next = cloneRecipe(recipe);
      if (index === -1) {
        items.push(next);
      } else {
        items[index] = next;
      }
      return cloneRecipe(next);
    },
    async remove(id) {
      calls.remove.push(id);
      const before = items.length;
      items = items.filter((entry) => entry.id !== id);
      return items.length !== before;
    },
  };
  return store;
}

function makeRecipe(project, {
  argv = [NODE, 'server.js'],
  port = 4100,
  framework = null,
  projectName = 'demo',
  source = 'external',
  now = NOW - 5000,
} = {}) {
  const result = recipeFromLaunch({
    cwd: project,
    projectName,
    argv,
    port,
    framework,
    source,
    now,
  });
  assert.equal(result.ok, true, 'test recipe fixture must be valid');
  return result.recipe;
}

function setup({
  world = createWorld(),
  store = createFakeStore(),
  config = {},
  spawnBehavior = {},
  isPortFree = async () => true,
  control,
  scanner,
  projectInfo,
  sleep,
} = {}) {
  const clock = { now: NOW };
  const probed = [];
  const sleepCalls = [];
  const fakeSleep = sleep ?? (async (ms) => {
    sleepCalls.push(ms);
    clock.now += ms;
  });
  const fakeIsPortFree = async (port) => {
    probed.push(port);
    return isPortFree(port);
  };
  const fakeControl = control ?? createFakeControl(world);
  const fakeSpawn = createFakeSpawn(world, spawnBehavior);
  const defaultProjectInfo = async (cwd) => ({
    name: path.basename(cwd),
    framework: 'vite',
  });
  const controller = createController({
    scanner: scanner ?? world.scanner,
    store,
    config,
    now: () => clock.now,
    projectInfo: projectInfo ?? defaultProjectInfo,
    processControl: fakeControl,
    runtime: RUNTIME,
    isPortFree: fakeIsPortFree,
    spawn: fakeSpawn,
    sleep: fakeSleep,
    logger: { warn() {} },
  });
  return {
    controller,
    world,
    store,
    clock,
    probed,
    sleepCalls,
    spawn: fakeSpawn,
    control: fakeControl,
  };
}

function managedSpawnBehavior(world, { pid = 5000, cwd, port, host = '127.0.0.1', listenerPid = pid, ppid = 1, extra } = {}) {
  return {
    pid: () => pid,
    onSpawn({ child, pid: spawnedPid }) {
      addService(world, {
        pid: spawnedPid,
        ppid,
        cwd,
        ports: port === undefined || port === null ? [] : [port],
        host,
        startedAt: NOW - 1000 + spawnedPid,
      });
      if (extra) extra({ child, spawnedPid });
    },
  };
}

// --- restart: port choice and launch ----------------------------------------

test('restartRecipe launches the original argv on a free unblocked port and reports observed readiness', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller, spawn, probed } = setup({
    world,
    store,
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: 4100 }),
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true);
  assert.equal(result.requestedPort, 4100);
  assert.equal(result.actualPort, 4100);
  assert.equal(result.service.source, 'managed');
  assert.equal(result.service.url, 'http://localhost:4100');
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].command, NODE);
  assert.deepEqual(spawn.calls[0].args, ['server.js']);
  assert.equal(spawn.calls[0].options.cwd, project);
  assert.equal(spawn.calls[0].options.shell, false);
  assert.deepEqual(spawn.calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(spawn.calls[0].options.env, { ...process.env });
  assert.deepEqual(probed, [4100]);

  assert.deepEqual(result.snapshot.starting, []);
  assert.deepEqual(result.snapshot.recent, []);
  assert.equal(result.snapshot.services.length, 1);
  assert.equal(result.snapshot.services[0].source, 'managed');
  assert.equal(result.snapshot.services[0].url, 'http://localhost:4100');

  assert.equal(store.items.length, 1);
  assert.equal(store.items[0].id, recipe.id);
  assert.equal(store.items[0].port, 4100);
  assert.ok(store.items[0].lastUsedAt > recipe.lastUsedAt);
});

test('restartRecipe on an occupied original port chooses a neighbour and applies the Vite argv override without touching the occupant', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, {
    argv: [NODE, 'vite.js'],
    framework: 'vite',
    port: 4100,
  });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4100] });
  const store = createFakeStore([recipe]);
  const { controller, spawn, probed, control } = setup({
    world,
    store,
    isPortFree: async (port) => port === 4101,
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: 4101 }),
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true);
  assert.equal(result.requestedPort, 4101);
  assert.equal(result.actualPort, 4101);
  assert.equal(result.service.source, 'managed');
  assert.deepEqual(probed, [4101]);
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].command, NODE);
  assert.deepEqual(spawn.calls[0].args, ['vite.js', '--port', '4101']);
  assert.deepEqual(spawn.calls[0].options.env, { ...process.env });
  assert.equal(world.processes.has(7000), true);
  assert.equal(world.listeners.some((entry) => entry.pid === 7000 && entry.port === 4100), true);
  assert.deepEqual(control.calls, []);
  assert.equal(store.items[0].port, 4101);
  assert.equal(store.items[0].id, recipe.id);
  const managed = result.snapshot.services.find((service) => service.source === 'managed');
  const external = result.snapshot.services.find((service) => service.source === 'external');
  assert.equal(managed.url, 'http://localhost:4101');
  assert.equal(external.url, 'http://localhost:4100');
});

test('restartRecipe skips a wildcard-held port even when the loopback isPortFree probe says it is free', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, {
    argv: [NODE, 'vite.js'],
    framework: 'vite',
    port: 4100,
  });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4100], host: '0.0.0.0' });
  const store = createFakeStore([recipe]);
  const { controller, spawn, probed } = setup({
    world,
    store,
    // Deliberately wrong for a wildcard occupant: the fresh-scan listener
    // list must still block 4100 so it is never chosen.
    isPortFree: async () => true,
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: 4101 }),
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true);
  assert.equal(result.requestedPort, 4101);
  assert.equal(result.actualPort, 4101);
  assert.equal(probed.includes(4100), false);
  assert.equal(probed.includes(4101), true);
  assert.deepEqual(spawn.calls[0].args, ['vite.js', '--port', '4101']);
  assert.equal(world.processes.has(7000), true);
});

test('restartRecipe treats configured protected ports as blocked when choosing a launch port', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, {
    argv: [NODE, 'custom-server.js'],
    framework: null,
    port: 4100,
  });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller, spawn, probed } = setup({
    world,
    store,
    config: { protectedPorts: [4100] },
    isPortFree: async () => true,
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: 4101 }),
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true);
  assert.equal(result.requestedPort, 4101);
  assert.equal(result.actualPort, 4101);
  assert.equal(probed.includes(4100), false);
  assert.equal(spawn.calls[0].options.env.PORT, '4101');
  assert.deepEqual(spawn.calls[0].args, ['custom-server.js']);
});

test('restartRecipe for an unknown framework leaves argv unchanged, overlays env.PORT, and stays starting until readiness times out', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, {
    argv: [NODE, 'custom-server.js'],
    framework: null,
    port: 4100,
  });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4100] });
  const store = createFakeStore([recipe]);
  const { controller, spawn, clock } = setup({
    world,
    store,
    config: { startTimeoutMs: 500 },
    isPortFree: async (port) => port === 4101,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child }) {
        // It ignores PORT and never opens a listener.
        addService(world, { pid: 5000, cwd: project, ports: [] });
        process.nextTick(() => {
          child.stdout.emit('data', 'custom server: waiting for a fixed port\n');
        });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'startup-timeout');
  assert.equal(result.stillRunning, true);
  assert.equal(result.logTail, 'custom server: waiting for a fixed port\n');
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].command, NODE);
  assert.deepEqual(spawn.calls[0].args, ['custom-server.js']);
  assert.equal(spawn.calls[0].options.env.PORT, '4101');
  assert.equal(spawn.calls[0].options.env.PATH, process.env.PATH);
  assert.equal(clock.now, NOW + 500);
  assert.deepEqual(result.snapshot.starting, [
    {
      recipeId: recipe.id,
      pid: 5000,
      projectName: recipe.projectName,
      startedAt: NOW,
      logTail: 'custom server: waiting for a fixed port\n',
    },
  ]);
  assert.deepEqual(result.snapshot.recent, []);
  assert.deepEqual(
    result.snapshot.services.map((service) => service.source),
    ['external'],
  );
  assert.equal(store.items[0].port, 4100);
});

test('restartRecipe reports the actually observed fallback port, not the requested port', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, {
    argv: [NODE, 'vite.js'],
    framework: 'vite',
    port: 4100,
  });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4100] });
  const store = createFakeStore([recipe]);
  const { controller, spawn } = setup({
    world,
    store,
    isPortFree: async (port) => port === 4101,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        // A race takes the requested 4101; the new Vite process falls back.
        addService(world, { pid: 7100, cwd: other, ports: [4101] });
        addService(world, { pid: 5000, cwd: project, ports: [4102] });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true);
  assert.equal(result.requestedPort, 4101);
  assert.equal(result.actualPort, 4102);
  assert.deepEqual(spawn.calls[0].args, ['vite.js', '--port', '4101']);
  assert.equal(result.service.url, 'http://localhost:4102');
  assert.equal(result.service.ports.includes(4102), true);
  assert.equal(result.service.ports.includes(4101), false);
  assert.equal(store.items[0].port, 4102);
  assert.equal(store.items[0].id, recipe.id);
});

test('restartRecipe accepts a listener owned by a descendant and promotes it to a managed snapshot', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller } = setup({
    world,
    store,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        addService(world, { pid: 5000, cwd: project, ports: [], startedAt: NOW - 1000 + 5000 });
        addService(world, {
          pid: 5001,
          ppid: 5000,
          cwd: project,
          ports: [4100],
          command: `${NODE} worker.js`,
          startedAt: NOW - 1000 + 5001,
        });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true);
  assert.equal(result.actualPort, 4100);
  assert.equal(result.service.source, 'managed');
  assert.equal(result.service.url, 'http://localhost:4100');
  assert.deepEqual(result.snapshot.starting, []);
  assert.equal(result.snapshot.services.length, 1);
  assert.equal(result.snapshot.services[0].source, 'managed');
});

test('restartRecipe never accepts the requested port from an unrelated listener', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller, clock } = setup({
    world,
    store,
    config: { startTimeoutMs: 300 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        addService(world, { pid: 5000, cwd: project, ports: [] });
        addService(world, { pid: 6100, cwd: other, ports: [4100] });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'startup-timeout');
  assert.equal(result.stillRunning, true);
  assert.equal(result.actualPort, undefined);
  assert.equal(clock.now, NOW + 300);
  assert.equal(result.snapshot.starting.length, 1);
  assert.equal(result.snapshot.starting[0].pid, 5000);
  assert.equal(result.snapshot.services.some((service) => service.source === 'managed'), false);
  assert.equal(result.snapshot.services.length, 1);
  assert.equal(result.snapshot.services[0].source, 'external');
  assert.equal(result.snapshot.services[0].url, 'http://localhost:4100');
});

test('restartRecipe reports all ports busy without spawning or killing the occupants', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, {
    argv: [NODE, 'vite.js'],
    framework: 'vite',
    port: 4100,
  });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4100, 4101, 4102] });
  const store = createFakeStore([recipe]);
  const { controller, spawn, control } = setup({
    world,
    store,
    config: { portSearchSpan: 2 },
    isPortFree: async () => true,
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'no-port-available');
  assert.equal(typeof result.message, 'string');
  assert.equal(spawn.calls.length, 0);
  assert.deepEqual(control.calls, []);
  assert.equal(world.processes.has(7000), true);
  assert.equal(store.items[0].port, 4100);
  assert.equal(store.calls.upsert.length, 0);
  assert.equal(result.snapshot.recent[0].canRestart, false);
  assert.equal(result.snapshot.recent[0].reason, 'no-port-available');
});

// --- failures and bounded logs ----------------------------------------------

test('restartRecipe fails with a sanitized bounded log tail when the child exits early and persists nothing from the logs', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller, clock } = setup({
    world,
    store,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child }) {
        addService(world, { pid: 5000, cwd: project, ports: [] });
        process.nextTick(() => {
          child.stdout.emit('data', Buffer.from('BEGINMARK ' + 'x'.repeat(20_000) + 'TAILMARK'));
          child.stdout.emit('data', '\u001b[31mred\u001b[0m');
          child.stderr.emit('data', Buffer.from('\u001b[33mOops\u001b[0m\n'));
          child.emit('exit', 1, null);
          child.emit('close', 1, null);
        });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'launch-failed');
  assert.equal(typeof result.message, 'string');
  assert.equal(Buffer.byteLength(result.logTail, 'utf8') <= 16 * 1024, true);
  assert.equal(result.logTail.includes('\u001b'), false);
  assert.equal(result.logTail.includes('BEGINMARK'), false);
  assert.equal(result.logTail.includes('TAILMARK'), true);
  assert.equal(result.logTail.includes('red'), true);
  assert.equal(result.logTail.includes('Oops'), true);
  assert.equal(clock.now, NOW);
  assert.deepEqual(result.snapshot.starting, []);
  assert.equal(result.snapshot.services.some((service) => service.source === 'managed'), false);
  assert.equal(result.snapshot.recent.length, 1);
  assert.equal(result.snapshot.recent[0].recipeId, recipe.id);
  assert.equal(result.snapshot.recent[0].canRestart, true);
  assert.equal(result.snapshot.recent[0].reason, null);
  assert.equal(JSON.stringify(store.items).includes('Oops'), false);
  assert.equal(JSON.stringify(store.items).includes('logTail'), false);
  assert.equal(store.calls.upsert.length, 0);
});

test('restartRecipe maps synchronous spawn failures to launch-failed without leaking raw error text', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller } = setup({
    world,
    store,
    spawnBehavior: {
      throwOnSpawn: new Error('spawn /secret/path/token failed'),
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'launch-failed');
  assert.equal(result.message.includes('/secret'), false);
  assert.equal(typeof result.logTail, 'string');
  assert.equal(result.snapshot.starting.length, 0);
  assert.equal(result.snapshot.services.length, 0);
  assert.equal(result.snapshot.recent.length, 1);
  assert.equal(store.items[0].port, 4100);
  assert.equal(store.calls.upsert.length, 0);
});

test('restartRecipe treats an async child error before readiness as launch-failed and forgets the child', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller } = setup({
    world,
    store,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child }) {
        addService(world, { pid: 5000, cwd: project, ports: [] });
        process.nextTick(() => {
          child.stderr.emit('data', 'cannot exec');
          child.emit('error', new Error('raw /secret/path'));
          child.emit('close', null, null);
        });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'launch-failed');
  assert.equal(result.message.includes('/secret'), false);
  assert.equal(result.logTail.includes('cannot exec'), true);
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.starting, []);
  assert.deepEqual(snapshot.services, []);
  assert.equal(snapshot.recent.length, 1);
});

test('early-exit failure waits for stdio data emitted after exit and before close', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller } = setup({
    world,
    store,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child }) {
        addService(world, { pid: 5000, cwd: project, ports: [] });
        process.nextTick(() => {
          child.stdout.emit('data', 'before exit\n');
          child.emit('exit', 1, null);
          setTimeout(() => {
            child.stdout.emit('data', 'stdout after exit\n');
            child.stderr.emit('data', 'stderr after exit\n');
            child.emit('close', 1, null);
          }, 15);
        });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'launch-failed');
  assert.equal(result.logTail.includes('before exit'), true);
  assert.equal(result.logTail.includes('stdout after exit'), true);
  assert.equal(result.logTail.includes('stderr after exit'), true);
});

test('restartRecipe refuses a missing cwd, missing executable, missing recipe, and invalid input without spawning', async (t) => {
  const { project } = await makeProject(t);
  const world = createWorld();
  const missingCwdRecipe = makeRecipe(path.join(project, 'gone'), { port: 4100 });
  const missingExeRecipe = makeRecipe(project, {
    argv: ['/definitely/not/here/port-master-server', 'serve'],
    port: 4200,
  });
  const store = createFakeStore([missingCwdRecipe, missingExeRecipe]);
  const { controller, spawn } = setup({ world, store });

  const missingCwd = await controller.restartRecipe({ recipeId: missingCwdRecipe.id });
  assert.equal(missingCwd.ok, false);
  assert.equal(missingCwd.code, 'recipe-unavailable');

  const missingExe = await controller.restartRecipe({ recipeId: missingExeRecipe.id });
  assert.equal(missingExe.ok, false);
  assert.equal(missingExe.code, 'recipe-unavailable');

  const missing = await controller.restartRecipe({ recipeId: 'f'.repeat(24) });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'recipe-not-found');

  for (const recipeId of [undefined, '', 42, {}]) {
    const invalid = await controller.restartRecipe({ recipeId });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'invalid-recipe-id');
  }
  assert.equal(spawn.calls.length, 0);
  assert.equal(store.calls.upsert.length, 0);

  const unavailable = setup({
    world: createWorld(),
    store: null,
  });
  const noStore = await unavailable.controller.restartRecipe({ recipeId: 'a'.repeat(24) });
  assert.equal(noStore.ok, false);
  assert.equal(noStore.code, 'recipe-unavailable');
  assert.equal(unavailable.spawn.calls.length, 0);
});

// --- starting lifecycle, promotion, cancel and dispose ----------------------

test('getSnapshot promotes a timed-out starting record when its descendant listener appears, then removes it after exit', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller, spawn } = setup({
    world,
    store,
    config: { startTimeoutMs: 200 },
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: null }),
  });

  const timedOut = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'startup-timeout');
  assert.equal(timedOut.snapshot.starting.length, 1);
  assert.equal(timedOut.snapshot.starting[0].pid, 5000);

  addService(world, {
    pid: 5001,
    ppid: 5000,
    cwd: project,
    ports: [4105],
    command: `${NODE} worker.js`,
  });
  const promoted = await controller.getSnapshot();

  assert.deepEqual(promoted.starting, []);
  assert.equal(promoted.services.length, 1);
  assert.equal(promoted.services[0].source, 'managed');
  assert.equal(promoted.services[0].url, 'http://localhost:4105');
  assert.equal(promoted.services[0].ports.includes(4105), true);
  assert.deepEqual(promoted.recent, []);
  assert.equal(store.items[0].port, 4105);
  assert.equal(store.items[0].id, recipe.id);

  world.removePids([5000, 5001]);
  spawn.calls[0].child.emit('exit', 0, null);
  spawn.calls[0].child.emit('close', 0, null);
  const afterExit = await controller.getSnapshot();
  assert.deepEqual(afterExit.starting, []);
  assert.deepEqual(afterExit.services, []);
  assert.equal(afterExit.recent.length, 1);
  assert.equal(afterExit.recent[0].recipeId, recipe.id);
  assert.equal(afterExit.recent[0].url, 'http://localhost:4105');
  assert.equal(afterExit.recent[0].canRestart, true);
});

test('getSnapshot removes a starting record when its child exits before readiness', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const { controller, spawn } = setup({
    world,
    store,
    config: { startTimeoutMs: 200 },
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: null }),
  });

  const timedOut = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(timedOut.code, 'startup-timeout');
  spawn.calls[0].child.emit('exit', 1, null);
  spawn.calls[0].child.emit('close', 1, null);

  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.starting, []);
  assert.deepEqual(snapshot.services, []);
  assert.equal(snapshot.recent.length, 1);
  assert.equal(snapshot.recent[0].recipeId, recipe.id);
});

test('cancelStart stops only the managed process tree with SIGTERM, falls back to forced termination, and restores the recent entry', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4300] });
  const store = createFakeStore([recipe]);
  const control = createFakeControl(world, { surviveTerm: [5001] });
  const { controller, clock } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 200, stopGraceMs: 777 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        addService(world, { pid: 5000, cwd: project, ports: [], startedAt: NOW - 5000 });
        addService(world, {
          pid: 5001,
          ppid: 5000,
          cwd: project,
          ports: [],
          command: `${NODE} worker.js`,
          startedAt: NOW - 4000,
        });
      },
    },
  });

  const timedOut = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(timedOut.code, 'startup-timeout');
  const cancelled = await controller.cancelStart({ recipeId: recipe.id });

  assert.equal(cancelled.ok, true);
  assert.equal(control.calls.length, 2);
  assert.deepEqual([...control.calls[0].pids].sort((a, b) => a - b), [5000, 5001]);
  assert.deepEqual(control.calls[0].options, { force: false, graceMs: 777 });
  assert.deepEqual(control.calls[1].pids, [5001]);
  assert.deepEqual(control.calls[1].options, { force: true, graceMs: 777 });
  assert.equal(control.calls.flatMap((call) => call.pids).includes(7000), false);
  assert.equal(world.processes.has(7000), true);
  assert.equal(world.listeners.some((entry) => entry.pid === 7000), true);
  assert.deepEqual(cancelled.snapshot.starting, []);
  assert.deepEqual(
    cancelled.snapshot.services.map((service) => service.url),
    ['http://localhost:4300'],
  );
  assert.equal(cancelled.snapshot.recent.length, 1);
  assert.equal(cancelled.snapshot.recent[0].recipeId, recipe.id);
  assert.equal(clock.now, NOW + 200);

  const again = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(again.ok, false);
  assert.equal(control.calls.length, 2);

  const invalid = await controller.cancelStart({ recipeId: '' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'invalid-recipe-id');
});

test('dispose terminates all and only managed process trees, waits for exit, is idempotent, and preserves recipes', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipeA = makeRecipe(project, { argv: [NODE, 'a.js'], port: 4100 });
  const recipeB = makeRecipe(project, { argv: [NODE, 'b.js'], port: 4200 });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4300] });
  const store = createFakeStore([recipeA, recipeB]);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const control = createFakeControl(world, {
    async onTerminate() {
      await gate;
    },
  });
  const { controller } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 200, stopGraceMs: 888 },
    spawnBehavior: {
      pid: (index) => (index === 0 ? 5000 : 5010),
      onSpawn({ pid }) {
        addService(world, { pid, cwd: project, ports: pid === 5000 ? [4100] : [] });
        if (pid === 5000) {
          addService(world, {
            pid: 5001,
            ppid: 5000,
            cwd: project,
            ports: [],
            command: `${NODE} worker.js`,
          });
        }
      },
    },
  });

  // recipeA is ready; recipeB times out still starting.
  const first = await controller.restartRecipe({ recipeId: recipeA.id });
  assert.equal(first.ok, true);
  addService(world, {
    pid: 5001,
    ppid: 5000,
    cwd: project,
    ports: [],
    command: `${NODE} worker.js`,
  });
  // Remove the artificial ready listener until dispose only sees process trees.
  world.listeners = world.listeners.filter((entry) => entry.pid !== 5000);
  const second = await controller.restartRecipe({ recipeId: recipeB.id });
  assert.equal(second.code, 'startup-timeout');

  let settled = false;
  const disposing = controller.dispose().then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'dispose must wait for termination');
  release();
  await disposing;
  assert.equal(settled, true);

  assert.equal(control.calls.length, 1);
  assert.deepEqual([...control.calls[0].pids].sort((a, b) => a - b), [5000, 5001, 5010]);
  assert.deepEqual(control.calls[0].options, { force: false, graceMs: 888 });
  assert.equal(control.calls[0].pids.includes(7000), false);
  assert.equal(world.processes.has(7000), true);
  assert.equal(world.listeners.some((entry) => entry.pid === 7000 && entry.port === 4300), true);
  assert.equal(world.processes.has(5000), false);
  assert.equal(world.processes.has(5001), false);
  assert.equal(world.processes.has(5010), false);

  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.starting, []);
  assert.deepEqual(
    snapshot.services.map((service) => service.source),
    ['external'],
  );
  assert.deepEqual(
    snapshot.recent.map((row) => row.recipeId).sort(),
    [recipeA.id, recipeB.id].sort(),
  );

  await controller.dispose();
  assert.equal(control.calls.length, 1);
});

test('dispose falls back to a forced termination for stubborn managed pids', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const control = createFakeControl(world, { surviveTerm: [5000] });
  const { controller } = setup({
    world,
    store,
    control,
    config: { stopGraceMs: 654 },
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: 4100 }),
  });

  const started = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(started.ok, true);
  await controller.dispose();

  assert.equal(control.calls.length, 2);
  assert.deepEqual(control.calls[0].pids, [5000]);
  assert.deepEqual(control.calls[0].options, { force: false, graceMs: 654 });
  assert.deepEqual(control.calls[1].pids, [5000]);
  assert.deepEqual(control.calls[1].options, { force: true, graceMs: 654 });
  assert.equal(world.processes.has(5000), false);
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, []);
  assert.equal(snapshot.recent.length, 1);
});

test('dispose aborts an in-flight readiness poll promptly and terminates the managed child before the start timeout', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4300] });
  const store = createFakeStore([recipe]);
  let markPollEntered;
  const pollEntered = new Promise((resolve) => {
    markPollEntered = resolve;
  });
  let releasePoll;
  const pollGate = new Promise((resolve) => {
    releasePoll = resolve;
  });
  let entered = false;
  let clockRef = null;
  const sleep = async (ms) => {
    if (!entered) {
      entered = true;
      markPollEntered();
      await pollGate;
    }
    if (clockRef) clockRef.now += ms;
  };
  const { controller, spawn, control, clock } = setup({
    world,
    store,
    sleep,
    config: { startTimeoutMs: 60_000, stopGraceMs: 432 },
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: null }),
  });
  clockRef = clock;
  let restartPromise;
  let disposePromise;
  try {
    restartPromise = controller.restartRecipe({ recipeId: recipe.id });
    await pollEntered;
    disposePromise = controller.dispose();
    const outcome = await Promise.race([
      disposePromise.then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 40)),
    ]);
    assert.equal(outcome, 'disposed');
    await disposePromise;

    const restarted = await restartPromise;
    assert.equal(restarted.ok, false);
    assert.equal(restarted.code, 'launch-failed');
    assert.equal(spawn.calls.length, 1);
    assert.equal(control.calls.length, 1);
    assert.deepEqual(control.calls[0].pids, [5000]);
    assert.deepEqual(control.calls[0].options, { force: false, graceMs: 432 });
    assert.equal(control.calls[0].pids.includes(7000), false);
    assert.equal(world.processes.has(5000), false);
    assert.equal(world.processes.has(7000), true);

    const snapshot = await controller.getSnapshot();
    assert.deepEqual(snapshot.starting, []);
    assert.deepEqual(
      snapshot.services.map((service) => service.url),
      ['http://localhost:4300'],
    );
    assert.equal(snapshot.recent.length, 1);
    assert.equal(snapshot.recent[0].recipeId, recipe.id);
  } finally {
    releasePoll();
    await Promise.allSettled([restartPromise, disposePromise].filter(Boolean));
  }
});

test('cancelStart aborts an in-flight readiness poll and stops the same managed child', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let markPollEntered;
  const pollEntered = new Promise((resolve) => {
    markPollEntered = resolve;
  });
  let releasePoll;
  const pollGate = new Promise((resolve) => {
    releasePoll = resolve;
  });
  let entered = false;
  const sleep = async () => {
    if (!entered) {
      entered = true;
      markPollEntered();
      await pollGate;
    }
  };
  const { controller, control } = setup({
    world,
    store,
    sleep,
    config: { startTimeoutMs: 60_000, stopGraceMs: 321 },
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: null }),
  });
  let restartPromise;
  let cancelPromise;
  try {
    restartPromise = controller.restartRecipe({ recipeId: recipe.id });
    await pollEntered;
    cancelPromise = controller.cancelStart({ recipeId: recipe.id });
    const outcome = await Promise.race([
      cancelPromise.then((result) => (result.ok ? 'cancelled' : 'failed')),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 40)),
    ]);
    assert.equal(outcome, 'cancelled');
    const cancelled = await cancelPromise;
    assert.equal(cancelled.ok, true);
    const restarted = await restartPromise;
    assert.equal(restarted.ok, false);
    assert.equal(restarted.code, 'launch-failed');
    assert.equal(control.calls.length, 1);
    assert.deepEqual(control.calls[0].pids, [5000]);
    assert.deepEqual(control.calls[0].options, { force: false, graceMs: 321 });
    assert.equal(world.processes.has(5000), false);
    assert.deepEqual(cancelled.snapshot.starting, []);
    assert.equal(cancelled.snapshot.recent.length, 1);
  } finally {
    releasePoll();
    await Promise.allSettled([restartPromise, cancelPromise].filter(Boolean));
  }
});

// --- serialization, managed stop and recents -------------------------------

test('concurrent duplicate restartRecipe calls are serialized and the second sees already-running', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let releaseScan;
  let markScanStarted;
  const scanStarted = new Promise((resolve) => {
    markScanStarted = resolve;
  });
  const scanGate = new Promise((resolve) => {
    releaseScan = resolve;
  });
  let scans = 0;
  const scanner = {
    async scan() {
      scans += 1;
      if (scans === 1) {
        markScanStarted();
        await scanGate;
      }
      return world.scanner.scan();
    },
  };
  const { controller, spawn } = setup({
    world,
    store,
    scanner,
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: 4100 }),
  });

  const firstPromise = controller.restartRecipe({ recipeId: recipe.id });
  await scanStarted;
  const secondPromise = controller.restartRecipe({ recipeId: recipe.id });
  releaseScan();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'already-running');
  assert.equal(spawn.calls.length, 1);
  assert.equal(store.calls.upsert.length, 1);

  const third = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(third.ok, false);
  assert.equal(third.code, 'already-running');
  assert.equal(spawn.calls.length, 1);
});

test('stop, restart and managed stop preserve the saved recipe, retire the old target and publish the new managed target', async (t) => {
  const { root } = await makeProject(t, 'shop');
  const project = path.join(root, 'shop');
  const world = createWorld();
  const rootStartedAt = NOW - 50_000;
  addService(world, {
    pid: 4200,
    cwd: project,
    ports: [4100],
    startedAt: rootStartedAt,
    command: 'node server.js',
    executable: '/usr/local/bin/node',
  });
  const store = createFakeStore();
  const { controller, spawn, control } = setup({
    world,
    store,
    config: { stopGraceMs: 999 },
    projectInfo: async () => ({ name: 'shop', framework: 'vite' }),
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [4100],
          startedAt: NOW - 1000 + 5000,
          command: 'node server.js',
          executable: '/usr/local/bin/node',
        });
      },
    },
  });
  const { serviceTargetId } = await import('../src/identity.js');
  const firstTargetId = serviceTargetId({
    rootPid: 4200,
    startedAt: rootStartedAt,
    ports: [4100],
  });

  const stopped = await controller.stopService({ targetId: firstTargetId });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.restartSaved, true);
  const recipeId = stopped.recipeId;
  assert.equal(store.items.length, 1);
  assert.deepEqual(store.items[0].argv, ['node', 'server.js']);

  const restarted = await controller.restartRecipe({ recipeId });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.requestedPort, 4100);
  assert.equal(restarted.actualPort, 4100);
  assert.equal(restarted.service.source, 'managed');
  assert.equal(restarted.service.url, 'http://localhost:4100');
  assert.equal(restarted.snapshot.recent.length, 0);
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args, ['server.js']);
  assert.equal(store.items[0].id, recipeId);
  assert.equal(store.items[0].port, 4100);
  assert.ok(store.items[0].lastUsedAt >= NOW);

  // The old page target is stale after the restart; only the managed target
  // can be acted on, and it is a new target registry entry.
  const stale = await controller.stopService({ targetId: firstTargetId });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'stale');

  // Make re-inference impossible (sensitive flag), proving managed stop reuses
  // the saved recipe instead of inferring a new one from the command line.
  world.processes.get(5000).command = 'node server.js --token abcdefghijklmnopqrstuvwx123456';
  const managedSnapshotBeforeStop = await controller.getSnapshot();
  assert.equal(
    managedSnapshotBeforeStop.services.some((service) => service.source === 'managed'),
    true,
  );

  const managedStop = await controller.stopService({
    targetId: restarted.service.targetId,
  });
  assert.equal(managedStop.ok, true);
  assert.equal(managedStop.restartSaved, true);
  assert.equal(managedStop.restartUnavailableReason, undefined);
  assert.equal(managedStop.recipeId, recipeId);
  assert.deepEqual(store.items[0].argv, ['node', 'server.js']);
  assert.equal(store.items[0].port, 4100);
  assert.equal(managedStop.snapshot.recent.length, 1);
  assert.equal(managedStop.snapshot.recent[0].recipeId, recipeId);
  assert.equal(managedStop.snapshot.services.length, 0);
  const stopTargets = control.calls.map((call) => call.pids);
  assert.equal(stopTargets.some((pids) => pids.includes(5000)), true);
  assert.equal(stopTargets.some((pids) => pids.includes(4200)), true);
});

test('managed stop expands termination and verification to the whole managed tree and keeps tracking a surviving root', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const control = createFakeControl(world, { surviveTerm: [5000] });
  const { controller, spawn } = setup({
    world,
    store,
    control,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        // The spawned root is a structural boundary for classification, so
        // the classified service starts at the listening descendant.
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [],
          command: 'port-wrapper',
          executable:
            '/Applications/DeepSeek Harness.app/Contents/MacOS/PortMasterHelper',
          startedAt: NOW - 4000,
        });
        addService(world, {
          pid: 5001,
          ppid: 5000,
          cwd: project,
          ports: [4100],
          command: `${NODE} worker.js`,
          executable: NODE,
          startedAt: NOW - 3000,
        });
      },
    },
  });

  const restarted = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.actualPort, 4100);
  assert.equal(restarted.service.source, 'managed');

  const stopped = await controller.stopService({
    targetId: restarted.service.targetId,
  });

  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, 'still-running');
  assert.equal(control.calls.length, 1);
  assert.deepEqual([...control.calls[0].pids].sort((a, b) => a - b), [5000, 5001]);
  assert.equal(world.processes.has(5000), true);
  assert.equal(world.processes.has(5001), false);

  // The managed record must still be tracked; restart is refused and no
  // second copy is spawned while the root survives.
  const refused = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'already-running');
  assert.equal(spawn.calls.length, 1);

  await controller.dispose();
  assert.equal(control.calls.length, 3);
  assert.equal(control.calls[1].pids.includes(5000), true);
  assert.equal(control.calls[2].options.force, true);
  assert.equal(world.processes.has(5000), false);
  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, []);
  assert.equal(snapshot.recent.length, 1);
  assert.equal(snapshot.recent[0].recipeId, recipe.id);
});

test('managed stop keeps tracking when the root exits first and a reparented descendant survives, then dispose kills the cached survivor', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let rootChild = null;
  const control = {
    calls: [],
    async terminatePids(pids, options = {}) {
      const list = Array.isArray(pids) ? [...pids] : [];
      control.calls.push({ pids: list, options: { ...options } });
      if (options.force === true) {
        world.removePids(list.filter((pid) => world.processes.has(pid)));
        const remaining = list.filter((pid) => world.processes.has(pid));
        return { exited: remaining.length === 0, remaining };
      }
      if (control.calls.length === 1) {
        // The root dies on SIGTERM and emits exit/close while the listening
        // descendant survives the grace period.
        world.removePids([5000]);
        if (rootChild) {
          rootChild.emit('exit', 0, null);
          rootChild.emit('close', 0, null);
        }
      }
      // The dispose SIGTERM also leaves the stubborn survivor alive.
      const remaining = list.filter((pid) => world.processes.has(pid));
      return { exited: remaining.length === 0, remaining };
    },
  };
  const { controller, spawn } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 100, stopGraceMs: 888 },
    spawnBehavior: {
      pid: (index) => (index === 0 ? 5000 : 5100),
      onSpawn({ child, pid }) {
        if (pid === 5000) {
          rootChild = child;
          addService(world, {
            pid: 5000,
            cwd: project,
            ports: [],
            startedAt: NOW - 5000,
          });
          addService(world, {
            pid: 5001,
            ppid: 5000,
            cwd: project,
            ports: [4100],
            command: `${NODE} worker.js`,
            startedAt: NOW - 4000,
          });
        } else {
          addService(world, {
            pid,
            cwd: project,
            ports: [],
            startedAt: NOW - 3000,
          });
        }
      },
    },
  });

  const restarted = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.actualPort, 4100);
  assert.equal(restarted.service.source, 'managed');

  const stopped = await controller.stopService({
    targetId: restarted.service.targetId,
  });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, 'still-running');
  assert.equal(stopped.canForce, true);
  assert.equal(world.processes.has(5000), false);
  assert.equal(world.processes.has(5001), true);
  // A real orphan is reparented after the managed root exits.
  world.processes.get(5001).ppid = 1;

  // Root exit must not detach the record while the managed tree survives.
  const refused = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'already-running');
  assert.equal(spawn.calls.length, 1);

  await controller.dispose();
  assert.equal(control.calls.length, 3);
  assert.deepEqual(control.calls[1].pids, [5001]);
  assert.deepEqual(control.calls[1].options, { force: false, graceMs: 888 });
  assert.deepEqual(control.calls[2].pids, [5001]);
  assert.deepEqual(control.calls[2].options, { force: true, graceMs: 888 });
  assert.equal(world.processes.has(5001), false);

  const snapshot = await controller.getSnapshot();
  assert.deepEqual(snapshot.services, []);
  assert.deepEqual(snapshot.starting, []);
  assert.equal(snapshot.recent.length, 1);
  assert.equal(snapshot.recent[0].recipeId, recipe.id);
});

test('PID recycling: a retained stop never adopts or signals an unrelated tree that reuses the dead root PID, while the cached descendant is still cleaned', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let rootChild = null;
  const control = {
    calls: [],
    async terminatePids(pids, options = {}) {
      const list = Array.isArray(pids) ? [...pids] : [];
      control.calls.push({ pids: list, options: { ...options } });
      if (options.force === true) {
        world.removePids(list.filter((pid) => world.processes.has(pid)));
        const remaining = list.filter((pid) => world.processes.has(pid));
        return { exited: remaining.length === 0, remaining };
      }
      if (control.calls.length === 1) {
        world.removePids([5000]);
        if (rootChild) {
          rootChild.emit('exit', 0, null);
          rootChild.emit('close', 0, null);
        }
      }
      const remaining = list.filter((pid) => world.processes.has(pid));
      return { exited: remaining.length === 0, remaining };
    },
  };
  const { controller, spawn } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 100, stopGraceMs: 777 },
    spawnBehavior: {
      pid: (index) => (index === 0 ? 5000 : 5100),
      onSpawn({ child, pid }) {
        if (pid === 5000) {
          rootChild = child;
          addService(world, {
            pid: 5000,
            cwd: project,
            ports: [],
            startedAt: NOW - 5000,
          });
          addService(world, {
            pid: 5001,
            ppid: 5000,
            cwd: project,
            ports: [4100],
            command: `${NODE} worker.js`,
            startedAt: NOW - 4000,
          });
        } else {
          addService(world, {
            pid,
            cwd: project,
            ports: [],
            startedAt: NOW - 3000,
          });
        }
      },
    },
  });

  const restarted = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.actualPort, 4100);
  assert.equal(restarted.service.source, 'managed');

  const stopped = await controller.stopService({
    targetId: restarted.service.targetId,
  });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, 'still-running');
  assert.equal(world.processes.has(5000), false);
  assert.equal(world.processes.has(5001), true);
  world.processes.get(5001).ppid = 1;

  // macOS recycles the dead root PID 5000 for an unrelated process tree.
  addService(world, {
    pid: 5000,
    cwd: other,
    ports: [4400],
    command: `${NODE} unrelated.js`,
    startedAt: NOW + 50_000,
  });
  addService(world, {
    pid: 8001,
    ppid: 5000,
    cwd: other,
    ports: [],
    command: `${NODE} unrelated-helper.js`,
    startedAt: NOW + 51_000,
  });

  const snapshot = await controller.getSnapshot();
  const byUrl = new Map(snapshot.services.map((service) => [service.url, service]));
  assert.equal(byUrl.get('http://localhost:4400').source, 'external');
  assert.equal(byUrl.get('http://localhost:4100').source, 'managed');
  assert.equal(snapshot.recent.length, 0);

  const refused = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'already-running');
  assert.equal(spawn.calls.length, 1);

  await controller.dispose();
  assert.equal(control.calls.length, 3);
  assert.deepEqual(control.calls[1].pids, [5001]);
  assert.deepEqual(control.calls[1].options, { force: false, graceMs: 777 });
  assert.deepEqual(control.calls[2].pids, [5001]);
  assert.deepEqual(control.calls[2].options, { force: true, graceMs: 777 });
  assert.equal(
    control.calls.slice(1).some((call) => call.pids.includes(5000)),
    false,
  );
  assert.equal(
    control.calls.slice(1).some((call) => call.pids.includes(8001)),
    false,
  );
  assert.equal(world.processes.has(5001), false);
  assert.equal(world.processes.has(5000), true);
  assert.equal(world.processes.has(8001), true);
  assert.equal(
    world.listeners.some((entry) => entry.pid === 5000 && entry.port === 4400),
    true,
  );

  const afterDispose = await controller.getSnapshot();
  assert.equal(afterDispose.services.length, 1);
  assert.equal(afterDispose.services[0].url, 'http://localhost:4400');
  assert.equal(afterDispose.services[0].source, 'external');
  assert.equal(afterDispose.recent.length, 1);
  assert.equal(afterDispose.recent[0].recipeId, recipe.id);
});

test('recent recipes expose honest canRestart reasons for missing, unreadable, invalid, and unavailable-port recipes', async (t) => {
  const { root, project } = await makeProject(t);
  const missingCwdRecipe = makeRecipe(path.join(project, 'gone'), {
    argv: [NODE, 'gone.js'],
    port: 4000,
  });
  const missingExeRecipe = makeRecipe(project, {
    argv: ['/definitely/not/here/port-master-server', 'serve'],
    port: 4001,
  });
  const busyRecipe = makeRecipe(project, {
    argv: [NODE, 'vite.js'],
    framework: 'vite',
    port: 4100,
  });
  const alternativeRecipe = makeRecipe(project, {
    argv: [NODE, 'vite2.js'],
    framework: 'vite',
    port: 4200,
  });
  const invalidRecipe = {
    version: 1,
    id: 'a'.repeat(24),
    cwd: project,
    projectName: 'invalid',
    argv: [],
    port: 4500,
    framework: null,
    source: 'external',
    createdAt: NOW - 10_000,
    lastUsedAt: NOW - 9000,
  };
  const unreadableDir = path.join(root, 'unreadable');
  await mkdir(unreadableDir);
  const unreadableRecipe = makeRecipe(unreadableDir, {
    argv: [NODE, 'secret.js'],
    port: 4600,
  });
  await chmod(unreadableDir, 0o000);
  t.after(async () => {
    await chmod(unreadableDir, 0o700).catch(() => {});
  });

  const world = createWorld();
  const other = path.join(root, 'other');
  await mkdir(other);
  // All candidates 4100..4102 are occupied or protected; 4200..4202 only the
  // original is occupied, so 4201 is a usable alternative.
  addService(world, { pid: 7100, cwd: other, ports: [4100, 4101, 4102, 4200] });
  const store = createFakeStore([
    missingCwdRecipe,
    missingExeRecipe,
    busyRecipe,
    alternativeRecipe,
    invalidRecipe,
    unreadableRecipe,
  ]);
  const { controller } = setup({
    world,
    store,
    config: { portSearchSpan: 2, recentLimit: 20 },
  });

  const snapshot = await controller.getSnapshot();
  const byId = new Map(snapshot.recent.map((row) => [row.recipeId, row]));
  assert.equal(byId.get(missingCwdRecipe.id).canRestart, false);
  assert.equal(byId.get(missingCwdRecipe.id).reason, 'cwd-missing');
  assert.equal(byId.get(unreadableRecipe.id).canRestart, false);
  assert.equal(byId.get(unreadableRecipe.id).reason, 'cwd-unreadable');
  assert.equal(byId.get(missingExeRecipe.id).canRestart, false);
  assert.equal(byId.get(missingExeRecipe.id).reason, 'executable-missing');
  assert.equal(byId.get(invalidRecipe.id).canRestart, false);
  assert.equal(byId.get(invalidRecipe.id).reason, 'invalid-recipe');
  assert.equal(byId.get(busyRecipe.id).canRestart, false);
  assert.equal(byId.get(busyRecipe.id).reason, 'no-port-available');
  assert.equal(byId.get(alternativeRecipe.id).canRestart, true);
  assert.equal(byId.get(alternativeRecipe.id).reason, null);
});

// --- final fix wave: launch-root cwd, dispose fallback, nonfatal save warning --

test('external service stop saves the launch root cwd and restart runs there when listener cwd differs', async (t) => {
  const { project: mono } = await makeProject(t, 'mono');
  const web = path.join(mono, 'web');
  await mkdir(web);
  const world = createWorld();
  const store = createFakeStore();
  addService(world, {
    pid: 6000,
    cwd: mono,
    command: 'npm run dev',
    executable: '/usr/local/bin/npm',
    ports: [],
  });
  addService(world, {
    pid: 6010,
    ppid: 6000,
    cwd: web,
    command: `${NODE} server.js`,
    ports: [4100],
  });
  const { controller, spawn } = setup({
    world,
    store,
    spawnBehavior: {
      onSpawn({ pid }) {
        addService(world, {
          pid,
          cwd: mono,
          ports: [4100],
          startedAt: NOW - 1000 + pid,
        });
      },
    },
  });

  const before = await controller.getSnapshot();
  assert.equal(before.services.length, 1);
  assert.equal(before.services[0].url, 'http://localhost:4100');
  assert.equal(before.services[0].source, 'external');
  assert.equal(before.services[0].detail.cwd, web, 'display may keep the listener project folder');

  const stopped = await controller.stopService({
    targetId: before.services[0].targetId,
  });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.restartSaved, true);
  assert.equal(store.items.length, 1);
  assert.equal(store.items[0].cwd, mono, 'recipe must record the launch root cwd');
  assert.deepEqual(store.items[0].argv, ['npm', 'run', 'dev']);
  assert.equal(store.items[0].port, 4100);

  const restarted = await controller.restartRecipe({ recipeId: store.items[0].id });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.requestedPort, 4100);
  assert.equal(restarted.actualPort, 4100);
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].options.cwd, mono, 'restart must run in the launch root');
  assert.deepEqual(spawn.calls[0].args, ['run', 'dev']);
  assert.equal(world.processes.has(6000), false, 'old npm root was stopped');
  assert.equal(world.processes.has(6010), false, 'old listener was stopped');

  await controller.dispose();
});

test('dispose still terminates a live managed child when the scanner fails and never signals an unverified recycled pid', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const control = createFakeControl(world);
  const { controller } = setup({
    world,
    store,
    control,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [4100],
          startedAt: NOW - 1000,
        });
        addService(world, {
          pid: 5001,
          ppid: 5000,
          cwd: project,
          command: `${NODE} worker.js`,
          startedAt: NOW - 900,
        });
      },
    },
  });

  const started = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(started.ok, true);
  const snapshot = await controller.getSnapshot();
  assert.equal(snapshot.services.length, 1);
  assert.equal(world.processes.has(5001), true);

  // The tracked descendant exits and its PID is immediately reused by a
  // stranger. A fresh scan would reject that PID; the fallback must too.
  world.removePids([5001]);
  world.addProcess(
    proc(5001, 1, {
      startedAt: NOW - 50,
      command: '/usr/bin/unrelated',
      executable: '/usr/bin/unrelated',
    }),
    project,
  );
  world.scanner.scan = async () => {
    const error = new Error('lsof timed out');
    error.code = 'SCAN_LSOF_FAILED';
    throw error;
  };

  await controller.dispose();

  assert.deepEqual(
    control.calls.flatMap((call) => call.pids),
    [5000],
    'only the live direct child handle may be signalled without a scan',
  );
  assert.equal(control.calls.some((call) => call.pids.includes(5001)), false);
  assert.equal(world.processes.has(5000), false, 'live managed child is still terminated');
  assert.equal(world.processes.has(5001), true, 'recycled unverified pid must not be touched');
});

test('cancelStart during a scanner failure terminates the live starting child and reports the unverified stop honestly', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  const control = createFakeControl(world);
  const { controller } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 200, stopGraceMs: 50 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [],
          startedAt: NOW - 1000,
        });
      },
    },
  });

  const timedOut = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(timedOut.code, 'startup-timeout');
  const healthyScan = world.scanner.scan.bind(world.scanner);
  world.scanner.scan = async () => {
    const error = new Error('ps failed');
    error.code = 'SCAN_PS_FAILED';
    throw error;
  };

  const cancelled = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'stop-unconfirmed');
  assert.deepEqual(control.calls.flatMap((call) => call.pids), [5000]);
  assert.equal(world.processes.has(5000), false, 'the live starting child is still terminated');

  // Without a verification scan the record is not declared gone or recent.
  world.scanner.scan = healthyScan;
  const after = await controller.getSnapshot();
  assert.equal(after.recent.some((entry) => entry.recipeId === recipe.id), false);
  assert.equal(after.starting.some((entry) => entry.recipeId === recipe.id), true);
  await controller.dispose();
});

test('restartRecipe reports a nonfatal warning when the updated recipe cannot be persisted after a port fallback', async (t) => {
  const { root, project } = await makeProject(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  addService(world, { pid: 7000, cwd: other, ports: [4100] });
  const store = createFakeStore([recipe]);
  const persist = store.upsert.bind(store);
  let failWrites = true;
  store.upsert = async (entry) => {
    if (failWrites) {
      store.calls.upsert.push(cloneRecipe(entry));
      const error = new Error('disk full');
      error.code = 'recipe-store-write-failed';
      throw error;
    }
    return persist(entry);
  };
  const { controller } = setup({
    world,
    store,
    spawnBehavior: {
      pid: () => 5000,
      onSpawn() {
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [4101],
          startedAt: NOW - 1000,
        });
      },
    },
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true, 'the service did start; the save failure is nonfatal');
  assert.equal(result.requestedPort, 4101);
  assert.equal(result.actualPort, 4101);
  assert.equal(result.recipeSaved, false, 'persisting the updated recipe did not succeed');
  assert.deepEqual(result.recipeSaveWarning, {
    code: 'recipe-store-write-failed',
    message:
      'The service started, but the saved launch method and port could not be updated.',
  });
  assert.equal(result.service.url, 'http://localhost:4101');
  assert.equal(
    result.snapshot.services.some(
      (service) => service.url === 'http://localhost:4101' && service.source === 'managed',
    ),
    true,
  );
  assert.equal(store.items[0].port, 4100, 'the persisted recipe still has the old port');
  assert.equal(store.calls.upsert.length, 1);
  assert.equal(store.calls.upsert[0].port, 4101, 'the attempted update carried the new port');
  assert.equal(world.processes.has(7000), true, 'the occupant on the old port is untouched');
  assert.equal(world.processes.has(5000), true, 'the restarted service is running');
  failWrites = false;
  await controller.dispose();
});

test('restartRecipe reports a nonfatal warning when recipe storage cannot update recipes at all', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const baseStore = createFakeStore([recipe]);
  const store = {
    load: baseStore.load.bind(baseStore),
    list: baseStore.list.bind(baseStore),
    remove: baseStore.remove.bind(baseStore),
  };
  const { controller } = setup({
    world,
    store,
    spawnBehavior: managedSpawnBehavior(world, { cwd: project, port: 4100 }),
  });

  const result = await controller.restartRecipe({ recipeId: recipe.id });

  assert.equal(result.ok, true);
  assert.equal(result.actualPort, 4100);
  assert.equal(result.recipeSaved, false);
  assert.deepEqual(result.recipeSaveWarning, {
    code: 'recipe-store-unavailable',
    message:
      'The service started, but recipe storage is unavailable, so the new launch method and port could not be saved.',
  });
  assert.equal(result.service.url, 'http://localhost:4100');
  await controller.dispose();
});

// --- post-review residual fixes: fallback force guard and cancel verification --

test('dispose fallback never force-signals a direct child pid recycled during the grace period', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let child = null;
  const calls = [];
  let graceElapsed = false;
  const control = {
    calls,
    async terminatePids(pids, options = {}) {
      const list = Array.isArray(pids) ? [...pids] : [];
      const force = options.force === true;
      calls.push({ pids: list, options: { ...options } });
      if (!force && !graceElapsed) {
        graceElapsed = true;
        // SIGTERM reached the managed root, which exits during the grace
        // period. Its numeric PID is recycled by an unrelated process before
        // the grace expires and force escalation would run.
        child.exitCode = 0;
        child.emit('exit', 0, null);
        world.removePids([5000]);
        world.addProcess(
          proc(5000, 1, {
            startedAt: NOW - 25,
            command: '/usr/bin/unrelated',
            executable: '/usr/bin/unrelated',
          }),
          project,
        );
        return { exited: false, remaining: list };
      }
      const removable = list.filter(
        (pid) => pid === 5001 && world.processes.has(pid),
      );
      world.removePids(removable);
      const remaining = list.filter((pid) => world.processes.has(pid));
      return { exited: remaining.length === 0, remaining };
    },
  };
  const { controller } = setup({
    world,
    store,
    control,
    config: { stopGraceMs: 40 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child: spawned }) {
        child = spawned;
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [],
          startedAt: NOW - 1000,
        });
        addService(world, {
          pid: 5001,
          ppid: 5000,
          cwd: project,
          ports: [4101],
          command: `${NODE} worker.js`,
          startedAt: NOW - 900,
        });
      },
    },
  });

  const started = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(started.ok, true);
  assert.equal(started.actualPort, 4101);
  const healthyScan = world.scanner.scan.bind(world.scanner);
  world.scanner.scan = async () => {
    const error = new Error('lsof timed out');
    error.code = 'SCAN_LSOF_FAILED';
    throw error;
  };

  await controller.dispose();

  assert.deepEqual(
    calls.map((call) => ({ pids: call.pids, force: call.options.force })),
    [{ pids: [5000], force: false }],
    'force escalation must not use the recycled numeric PID after the child handle exits',
  );
  assert.equal(world.processes.has(5000), true, 'recycled PID now belongs to an unrelated process');
  assert.equal(world.processes.get(5000).command, '/usr/bin/unrelated');
  assert.equal(world.processes.has(5001), true, 'unverified tracked descendant was not signalled');
  assert.equal(
    calls.some((call) => call.pids.includes(5001)),
    false,
  );

  // The record stays attached while its verified tracked descendant lives, so
  // the recipe is not promoted to recent.
  world.scanner.scan = healthyScan;
  const during = await controller.getSnapshot();
  assert.equal(
    during.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'recipe stays hidden while a tracked descendant survives',
  );

  // A later healthy dispose still cleans the identity-verified descendant and
  // never touches the unrelated reused PID.
  await controller.dispose();
  assert.deepEqual(calls.at(-1).pids, [5001]);
  assert.equal(calls.some((call) => call.options.force === true), false);
  assert.equal(world.processes.has(5001), false, 'tracked descendant is cleaned later');
  assert.equal(world.processes.has(5000), true, 'recycled stranger survives the later cleanup');
});

test('cancelStart fallback verification detects a surviving tracked descendant after the scanner recovers', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let scanFailed = true;
  let child = null;
  const control = createFakeControl(world, {
    onTerminate() {
      exitFakeChild(child);
      scanFailed = false;
    },
  });
  const { controller } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 200, stopGraceMs: 50 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child: spawned }) {
        child = spawned;
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [],
          startedAt: NOW - 1000,
        });
        addService(world, {
          pid: 5001,
          ppid: 5000,
          cwd: project,
          command: `${NODE} worker.js`,
          ports: [],
          startedAt: NOW - 900,
        });
      },
    },
  });

  const timedOut = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(timedOut.code, 'startup-timeout');
  const healthyScan = world.scanner.scan.bind(world.scanner);
  world.scanner.scan = async () => {
    if (scanFailed) {
      const error = new Error('ps failed');
      error.code = 'SCAN_PS_FAILED';
      throw error;
    }
    return healthyScan();
  };

  const cancelled = await controller.cancelStart({ recipeId: recipe.id });

  assert.equal(cancelled.ok, false, 'must not report success while a tracked descendant survives');
  assert.equal(cancelled.code, 'still-running');
  assert.equal(cancelled.stillRunning, true);
  assert.deepEqual(control.calls.flatMap((call) => call.pids), [5000]);
  assert.equal(world.processes.has(5000), false, 'live root was still terminated by the fallback');
  assert.equal(world.processes.has(5001), true, 'tracked descendant survived');
  assert.equal(
    cancelled.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'recipe must not be promoted while the tracked descendant survives',
  );
  // The root genuinely exited; the record must remain tracked across later
  // snapshots because its tracked descendant is still alive.
  const held = await controller.getSnapshot();
  assert.equal(
    held.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'retained record stays hidden across snapshots while the descendant lives',
  );

  // Later cleanup with a healthy scanner stops the surviving tracked tree.
  const cleaned = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(cleaned.ok, true);
  assert.equal(world.processes.has(5001), false);
  assert.deepEqual(control.calls.flatMap((call) => call.pids), [5000, 5001]);
  assert.equal(
    cleaned.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    true,
    'recipe returns to recents once the tracked tree is verified gone',
  );
});

test('cancelStart fallback verification detects a still-held known owned port after the scanner recovers', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let scanFailed = true;
  let child = null;
  const control = createFakeControl(world, {
    onTerminate() {
      exitFakeChild(child);
      scanFailed = false;
      // An unrelated process now holds the port the managed service owned.
      addService(world, {
        pid: 6000,
        cwd: project,
        ports: [4100],
        command: '/usr/bin/unrelated',
        executable: '/usr/bin/unrelated',
        startedAt: NOW - 10,
      });
    },
  });
  const { controller } = setup({
    world,
    store,
    control,
    config: { stopGraceMs: 50 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child: spawned }) {
        child = spawned;
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [4100],
          startedAt: NOW - 1000,
        });
      },
    },
  });

  const started = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(started.ok, true);
  assert.equal(started.actualPort, 4100);
  const healthyScan = world.scanner.scan.bind(world.scanner);
  world.scanner.scan = async () => {
    if (scanFailed) {
      const error = new Error('lsof failed');
      error.code = 'SCAN_LSOF_FAILED';
      throw error;
    }
    return healthyScan();
  };

  const cancelled = await controller.cancelStart({ recipeId: recipe.id });

  assert.equal(cancelled.ok, false, 'must not claim success while a known owned port is still held');
  assert.equal(cancelled.code, 'still-running');
  assert.equal(cancelled.stillRunning, true);
  assert.equal(world.processes.has(5000), false, 'the live managed root was terminated');
  assert.equal(world.processes.has(6000), true, 'the unrelated port holder was not signalled');
  assert.equal(
    cancelled.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'recipe stays hidden until the known port is verified free',
  );

  // The exited root's record survives snapshot reconciliation while the known
  // owned port is still held.
  const held = await controller.getSnapshot();
  assert.equal(
    held.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'record stays tracked and hidden while the known owned port is held',
  );
  assert.equal(held.starting.length, 0, 'an exited root is not shown as starting');

  // A healthy retry while the known owned port is still held must remain
  // unresolved, must not signal the unrelated holder, and must keep the
  // retained record/recipe hidden.
  const retried = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(retried.ok, false, 'healthy retry must stay unresolved while the known port is held');
  assert.equal(retried.code, 'still-running');
  assert.equal(retried.stillRunning, true);
  assert.deepEqual(control.calls.flatMap((call) => call.pids), [5000]);
  assert.equal(world.processes.has(6000), true, 'retry must not signal the untracked port holder');
  assert.equal(
    retried.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'recipe stays hidden during the unresolved healthy retry',
  );
  const heldAgain = await controller.getSnapshot();
  assert.equal(
    heldAgain.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'record remains tracked across snapshots after the unresolved retry',
  );

  // Once the known port is no longer held, a healthy cancel can finish the
  // record's cleanup honestly.
  world.removePids([6000]);
  const cleaned = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(cleaned.ok, true);
  assert.equal(
    cleaned.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    true,
  );
});

test('cancelStart fallback verification detects a late listener on the requested launch port after the scanner recovers', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let scanFailed = true;
  let child = null;
  const control = createFakeControl(world, {
    onTerminate() {
      exitFakeChild(child);
      scanFailed = false;
    },
  });
  const { controller } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 200, stopGraceMs: 50 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child: spawned }) {
        child = spawned;
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [],
          startedAt: NOW - 1000,
        });
      },
    },
  });

  const timedOut = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(timedOut.code, 'startup-timeout');
  // A descendant not seen by any successful scan starts listening on the
  // requested launch port after the timeout.
  addService(world, {
    pid: 5002,
    ppid: 5000,
    cwd: project,
    ports: [4100],
    command: `${NODE} worker.js`,
    startedAt: NOW - 100,
  });
  const healthyScan = world.scanner.scan.bind(world.scanner);
  world.scanner.scan = async () => {
    if (scanFailed) {
      const error = new Error('lsof failed');
      error.code = 'SCAN_LSOF_FAILED';
      throw error;
    }
    return healthyScan();
  };

  const cancelled = await controller.cancelStart({ recipeId: recipe.id });

  assert.equal(cancelled.ok, false, 'must not claim success while the requested launch port is held');
  assert.equal(cancelled.code, 'still-running');
  assert.equal(cancelled.stillRunning, true);
  assert.equal(world.processes.has(5000), false, 'the live managed root was terminated');
  assert.equal(world.processes.has(5002), true, 'untracked late listener was not signalled blind');
  assert.equal(
    cancelled.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'recipe stays hidden until the requested port is verified free',
  );

  // The exited root's record must survive reconciliation and stay findable
  // across snapshots while the requested port is still held.
  const held = await controller.getSnapshot();
  assert.equal(
    held.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'record stays tracked and hidden while the requested launch port is held',
  );
  assert.equal(held.starting.length, 0, 'an exited root is not shown as starting');

  // A healthy retry while the untracked late listener is still alive must not
  // report success, must not signal it, and must keep the record retained.
  const retried = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(retried.ok, false, 'healthy retry must stay unresolved while the requested port is held');
  assert.equal(retried.code, 'still-running');
  assert.equal(retried.stillRunning, true);
  assert.deepEqual(control.calls.flatMap((call) => call.pids), [5000]);
  assert.equal(world.processes.has(5002), true, 'retry must not signal the untracked listening descendant');
  assert.equal(
    retried.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'recipe stays hidden during the unresolved healthy retry',
  );
  const heldAgain = await controller.getSnapshot();
  assert.equal(
    heldAgain.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'record remains tracked across snapshots after the unresolved retry',
  );

  // Once the requested port is released, the retained record can be cancelled
  // cleanly and its recipe returns to recents.
  world.removePids([5002]);
  const cleaned = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(cleaned.ok, true);
  assert.equal(
    cleaned.snapshot.recent.some((entry) => entry.recipeId === recipe.id),
    true,
    'recipe returns to recents after the released-port cleanup succeeds',
  );
});

test('healthy dispose keeps an unresolved fallback record until known owned ports are verified free', async (t) => {
  const { project } = await makeProject(t);
  const recipe = makeRecipe(project, { port: 4100 });
  const world = createWorld();
  const store = createFakeStore([recipe]);
  let scanFailed = true;
  let child = null;
  const control = createFakeControl(world, {
    onTerminate() {
      exitFakeChild(child);
      scanFailed = false;
    },
  });
  const { controller } = setup({
    world,
    store,
    control,
    config: { startTimeoutMs: 200, stopGraceMs: 50 },
    spawnBehavior: {
      pid: () => 5000,
      onSpawn({ child: spawned }) {
        child = spawned;
        addService(world, {
          pid: 5000,
          cwd: project,
          ports: [],
          startedAt: NOW - 1000,
        });
      },
    },
  });

  const timedOut = await controller.restartRecipe({ recipeId: recipe.id });
  assert.equal(timedOut.code, 'startup-timeout');
  addService(world, {
    pid: 5002,
    ppid: 5000,
    cwd: project,
    ports: [4100],
    command: `${NODE} worker.js`,
    startedAt: NOW - 100,
  });
  const healthyScan = world.scanner.scan.bind(world.scanner);
  world.scanner.scan = async () => {
    if (scanFailed) {
      const error = new Error('lsof failed');
      error.code = 'SCAN_LSOF_FAILED';
      throw error;
    }
    return healthyScan();
  };

  const cancelled = await controller.cancelStart({ recipeId: recipe.id });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'still-running');

  // A healthy dispose while the known requested port is still held must keep
  // the unresolved record tracked and hidden instead of claiming cleanup.
  await controller.dispose();
  assert.equal(world.processes.has(5002), true, 'untracked holder is not signalled');
  const held = await controller.getSnapshot();
  assert.equal(
    held.recent.some((entry) => entry.recipeId === recipe.id),
    false,
    'unresolved record and recipe stay tracked while the port is held',
  );

  // Once the port is released, a later healthy dispose clears it.
  world.removePids([5002]);
  await controller.dispose();
  const cleaned = await controller.getSnapshot();
  assert.equal(
    cleaned.recent.some((entry) => entry.recipeId === recipe.id),
    true,
    'recipe returns to recents after verified port release',
  );
});
