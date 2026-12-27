// Real macOS end-to-end smoke for Port Master.
//
// This flow spawns owned fixture HTTP servers from a temporary project, then
// drives the real macOS scanner, classifier and controller through:
//   1. observe an externally started candidate,
//   2. stop it via the controller and save a restartable recent recipe,
//   3. restart from the recipe and observe the new managed listener,
//   4. occupy the original port with a second owned fixture, stop the managed
//      service, restart again on an actual different port and prove the
//      occupant was left untouched and the URL reports the actual port.
// Every fixture is removed in the finally cleanup; no unrelated process is
// signalled and no non-temporary file is written.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createController } from '../src/controller.js';
import { isPortFree } from '../src/ports.js';
import { createRecipeStore } from '../src/recipe-store.js';
import { buildRuntimeProtection } from '../src/runtime.js';
import { createMacScanner } from '../src/scanner/macos.js';
import { resolvePlainNode } from './plain-node.mjs';

const PROJECT_NAME = 'port-master-e2e-fixture';

const PACKAGE_JSON = `${JSON.stringify(
  {
    name: PROJECT_NAME,
    private: true,
    // Dependency metadata supplies the dev-service evidence. The launch is
    // still a plain `node server.js`; the restart override therefore has to
    // use env.PORT (the fixture reads it) instead of an invented argv flag.
    devDependencies: { vite: '^5.4.0' },
  },
  null,
  2,
)}\n`;

// Written into the temporary project as server.js and launched as
// [NODE, 'server.js']. PORT wins when present; otherwise it binds the port
// configured in configured-port.txt next to the script.
const SERVER_SOURCE = [
  "'use strict';",
  "const http = require('node:http');",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  '',
  'function configuredPort() {',
  "  const fromEnv = typeof process.env.PORT === 'string' ? process.env.PORT.trim() : '';",
  "  const raw = fromEnv !== '' ? fromEnv : fs.readFileSync(path.join(__dirname, 'configured-port.txt'), 'utf8').trim();",
  '  const port = Number(raw);',
  "  if (!Number.isInteger(port) || port < 1 || port > 65535) {",
  "    throw new Error('invalid fixture port: ' + raw);",
  '  }',
  '  return port;',
  '}',
  '',
  'let port;',
  'try {',
  '  port = configuredPort();',
  '} catch (error) {',
  "  process.stderr.write(String(error && error.message ? error.message : error) + '\\n');",
  '  process.exit(1);',
  '}',
  '',
  'const server = http.createServer((req, res) => {',
  "  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });",
  '  res.end(`port-master e2e fixture on ${port}\\n`);',
  '});',
  "server.on('error', (error) => {",
  "  process.stderr.write(`fixture listen error: ${error && error.code ? error.code : error}\\n`);",
  '  process.exit(1);',
  '});',
  "server.listen(port, '127.0.0.1', () => {",
  '  process.stdout.write(`fixture listening on ${port}\\n`);',
  '});',
  '',
  'function shutdown() {',
  '  server.close(() => process.exit(0));',
  "  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();",
  '  setTimeout(() => process.exit(0), 500).unref();',
  '}',
  "process.on('SIGTERM', shutdown);",
  "process.on('SIGINT', shutdown);",
  '',
].join('\n');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error && error.code === 'ESRCH');
  }
}

async function waitForCondition(check, timeoutMs, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await delay(intervalMs);
  }
  return Boolean(await check());
}

// Bind port 0 on loopback to let the OS choose a free port, then verify both
// loopback addresses are free like the controller's own probe does. Avoid the
// last few ports so an occupied-port restart always has a neighbour to try.
async function pickFreePort() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const address = probe.address();
        probe.close((error) => {
          if (error) reject(error);
          else resolve(address.port);
        });
      });
    });
    if (port <= 65500 && (await isPortFree(port))) return port;
  }
  throw new Error('could not pick a free loopback port with room for a neighbour');
}

function requestStatus(port, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: '/', agent: false, timeout: timeoutMs },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
        response.on('error', reject);
      },
    );
    request.on('timeout', () => {
      request.destroy(new Error(`HTTP request to 127.0.0.1:${port} timed out`));
    });
    request.on('error', reject);
  });
}

async function waitForHttp(port, state, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    if (state && (state.exit || state.child.exitCode !== null || state.child.signalCode !== null)) {
      throw new Error(
        `fixture ${state.role} exited before listening on ${port} `
          + `(exit=${JSON.stringify(state.exit)} stderr=${JSON.stringify(state.stderr)})`,
      );
    }
    try {
      const status = await requestStatus(port, 1000);
      if (status === 200) return 200;
      lastError = new Error(`HTTP ${status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(25);
  }
  throw new Error(
    `fixture on port ${port} did not answer HTTP 200 within ${timeoutMs}ms: `
      + `${lastError && lastError.message ? lastError.message : 'timeout'}`,
  );
}

export async function runE2eFlow({ log = () => {} } = {}) {
  const node = resolvePlainNode();
  assert.equal(
    node.startsWith('/Applications/'),
    false,
    'fixture Node must be an ordinary PATH executable, not a protected app runtime',
  );

  // realpath avoids /var vs /private/var differences between our temp path
  // and the cwd observed by lsof for the fixture process.
  const tempRoot = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(tempRoot, 'port-master-e2e-'));
  const project = path.join(root, 'project');
  const storePath = path.join(root, 'state', 'recipes.json');
  await mkdir(project, { recursive: true });
  await mkdir(path.dirname(storePath), { recursive: true });

  // The fixture and its restarts must take their port from the project file
  // unless the controller explicitly overlays PORT for a fallback port.
  const hadPort = Object.prototype.hasOwnProperty.call(process.env, 'PORT');
  const savedPort = process.env.PORT;
  if (hadPort) delete process.env.PORT;

  const owned = [];
  const allFixturePids = new Set();
  let managedPids = new Set();
  const disposed = { value: false };
  let controller = null;
  let scanner = null;
  let result = null;
  let primaryError = null;
  let cleanup = null;
  let cleanupError = null;
  let originalPort = null;
  let checkedPorts = new Set();
  let managedStopPortFree = false;
  let managedStopPidGone = false;

  function spawnOwned(role, port, args = ['server.js']) {
    const env = { ...process.env };
    if (port === undefined || port === null) delete env.PORT;
    else env.PORT = String(port);
    const child = spawn(node, args, {
      cwd: project,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    const state = {
      role,
      child,
      pid: child.pid,
      exit: null,
      spawnError: null,
      stdout: '',
      stderr: '',
      forced: false,
    };
    state.done = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        state.exit = { code, signal };
        resolve(state.exit);
      });
      child.once('error', (error) => {
        state.spawnError = error;
        if (!state.exit) state.exit = { code: null, signal: null, error: error.message };
        resolve(state.exit);
      });
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (state.stdout.length < 8192) state.stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (state.stderr.length < 8192) state.stderr += chunk;
    });
    owned.push(state);
    if (Number.isSafeInteger(state.pid) && state.pid > 0) {
      allFixturePids.add(state.pid);
    }
    return state;
  }

  async function stopOwnedChild(state, graceMs = 1500) {
    if (state.exit || !isPidAlive(state.pid)) return { forced: false, alreadyExited: true };
    try {
      state.child.kill('SIGTERM');
    } catch {
      // The exit-event/pid check below is authoritative.
    }
    if (await waitForCondition(() => state.exit !== null || !isPidAlive(state.pid), graceMs)) {
      return { forced: false, alreadyExited: false };
    }
    state.forced = true;
    try {
      state.child.kill('SIGKILL');
    } catch {
      // Already gone or not signalable; the final verification reports it.
    }
    await waitForCondition(() => state.exit !== null || !isPidAlive(state.pid), 1500);
    return { forced: true, alreadyExited: false };
  }

  async function observeListener(port) {
    const raw = await scanner.scan();
    const listeners = raw.listeners.filter((entry) => entry.port === port);
    assert.ok(listeners.length >= 1, `expected a listening process on port ${port}`);
    const listener = listeners[0];
    const record = raw.processes.find((entry) => entry.pid === listener.pid);
    assert.ok(record, `expected a process record for listener pid ${listener.pid}`);
    return {
      pid: listener.pid,
      port,
      host: listener.host,
      ppid: record.ppid,
      command: record.command,
      executable: record.executable,
      cwd: raw.cwds.get(listener.pid) ?? null,
      listenerPids: [...new Set(listeners.map((entry) => entry.pid))],
    };
  }

  try {
    originalPort = await pickFreePort();
    checkedPorts.add(originalPort);
    await writeFile(path.join(project, 'package.json'), PACKAGE_JSON, 'utf8');
    await writeFile(path.join(project, 'server.js'), SERVER_SOURCE, 'utf8');
    await writeFile(
      path.join(project, 'configured-port.txt'),
      `${originalPort}\n`,
      'utf8',
    );

    scanner = createMacScanner();
    const store = createRecipeStore({ filePath: storePath });
    const runtime = buildRuntimeProtection({
      env: process.env,
      execPath: process.execPath,
      advertisedUrl: process.env.DSH_WEB_URL,
    });
    controller = createController({ scanner, store, runtime });

    log(`fixture node: ${node}`);
    log(`fixture project: ${project}`);
    log(`loopback port from bind(0): ${originalPort}`);

    // 1. External fixture -> real scan -> candidate in the controller snapshot.
    const initial = spawnOwned('initial-external', null);
    assert.ok(Number.isSafeInteger(initial.pid), 'initial fixture must have a pid');
    allFixturePids.add(initial.pid);
    await waitForHttp(originalPort, initial);
    const initialRaw = await scanner.scan();
    const initialListener = initialRaw.listeners.find(
      (entry) => entry.port === originalPort && entry.pid === initial.pid,
    );
    assert.ok(initialListener, `scanner must see the fixture pid ${initial.pid} on ${originalPort}`);

    const initialSnapshot = await controller.getSnapshot();
    const candidate = initialSnapshot.services.find(
      (service) =>
        service.ports.includes(originalPort)
        && service.detail
        && service.detail.cwd === project,
    );
    assert.ok(candidate, 'controller.getSnapshot must expose the external fixture as a candidate');
    assert.equal(candidate.source, 'external');
    assert.equal(candidate.projectName, PROJECT_NAME);
    assert.equal(candidate.framework, 'vite');
    assert.equal(candidate.ports.includes(originalPort), true);
    assert.equal(candidate.targetId.length > 0, true);
    log(
      `observed candidate pid=${initial.pid} target=${candidate.targetId} `
        + `project=${candidate.projectName} framework=${candidate.framework} `
        + `port=${originalPort} source=${candidate.source}`,
    );

    // 2. Stop through the controller; recipe is persisted only after proof.
    const stop = await controller.stopService({ targetId: candidate.targetId });
    assert.equal(stop.ok, true, `stopService failed: ${JSON.stringify(stop)}`);
    assert.equal(stop.restartSaved, true, 'stop must persist a restart recipe');
    assert.equal(typeof stop.recipeId, 'string');
    await waitForCondition(() => initial.exit !== null || !isPidAlive(initial.pid), 1500);
    const initialPidGone = !isPidAlive(initial.pid);
    assert.equal(initialPidGone, true, 'external fixture pid must be gone after stop');
    const originalPortFreeAfterStop = await waitForCondition(
      () => isPortFree(originalPort),
      1500,
    );
    assert.equal(originalPortFreeAfterStop, true, 'original port must be closed after stop');

    const recent = stop.snapshot.recent.find((entry) => entry.recipeId === stop.recipeId);
    assert.ok(recent, 'stopped service must appear in recent recipes');
    assert.equal(recent.canRestart, true);
    assert.equal(recent.reason, null);
    assert.equal(recent.port, originalPort);
    assert.equal(recent.projectName, PROJECT_NAME);
    assert.equal(recent.url, `http://localhost:${originalPort}`);

    const storedAfterStop = JSON.parse(await readFile(storePath, 'utf8'));
    const storedRecipe = storedAfterStop.recipes.find((entry) => entry.id === stop.recipeId);
    assert.ok(storedRecipe, 'saved recipe must be on disk under the temp store');
    assert.deepEqual(storedRecipe.argv, [node, 'server.js']);
    assert.equal(storedRecipe.cwd, project);
    assert.equal(storedRecipe.port, originalPort);
    assert.equal(storedRecipe.framework, 'vite');
    log(
      `stopped pid=${initial.pid} gone=${initialPidGone} portFree=${originalPortFreeAfterStop} `
        + `recipe=${stop.recipeId} canRestart=${recent.canRestart} argv=${JSON.stringify(storedRecipe.argv)}`,
    );

    // 3. Restart from the recipe on the now-free original port.
    const firstRestart = await controller.restartRecipe({ recipeId: stop.recipeId });
    assert.equal(firstRestart.ok, true, `restartRecipe failed: ${JSON.stringify(firstRestart)}`);
    assert.equal(firstRestart.requestedPort, originalPort);
    assert.equal(firstRestart.actualPort, originalPort);
    assert.equal(firstRestart.recipeSaved, true);
    assert.ok(firstRestart.service, 'restart must report the managed service');
    assert.equal(firstRestart.service.source, 'managed');
    assert.equal(firstRestart.service.url, `http://localhost:${originalPort}`);
    assert.deepEqual(firstRestart.service.ports, [originalPort]);
    assert.equal(await waitForHttp(originalPort, null, { timeoutMs: 2000 }), 200);

    const firstManagedListener = await observeListener(originalPort);
    assert.notEqual(firstManagedListener.pid, initial.pid);
    assert.equal(firstManagedListener.ppid, process.pid);
    assert.match(firstManagedListener.command, /server\.js/);
    assert.equal(firstManagedListener.cwd, project);
    assert.deepEqual(firstManagedListener.listenerPids, [firstManagedListener.pid]);
    managedPids.add(firstManagedListener.pid);
    allFixturePids.add(firstManagedListener.pid);

    const snapshotAfterRestart = await controller.getSnapshot();
    const managedService = snapshotAfterRestart.services.find(
      (service) =>
        service.source === 'managed'
        && service.ports.includes(firstRestart.actualPort)
        && service.detail
        && service.detail.cwd === project,
    );
    assert.ok(managedService, 'snapshot must list the restarted fixture as managed');
    assert.equal(managedService.url, `http://localhost:${firstRestart.actualPort}`);
    assert.equal(managedService.ports.includes(firstRestart.actualPort), true);
    log(
      `restarted recipe=${stop.recipeId} requested=${firstRestart.requestedPort} `
        + `actual=${firstRestart.actualPort} source=${managedService.source} `
        + `pid=${firstManagedListener.pid} parent=${firstManagedListener.ppid} `
        + `url=${managedService.url}`,
    );

    // 4. Port-change scenario: stop the managed fixture first (one process
    // cannot bind the same port twice), then let a second owned fixture occupy
    // the original port before restarting the saved recipe.
    const stopManaged = await controller.stopService({ targetId: managedService.targetId });
    assert.equal(stopManaged.ok, true, `managed stop failed: ${JSON.stringify(stopManaged)}`);
    assert.equal(stopManaged.restartSaved, true);
    await waitForCondition(
      () => !isPidAlive(firstManagedListener.pid) && isPortFree(originalPort),
      2000,
    );
    assert.equal(isPidAlive(firstManagedListener.pid), false);
    assert.equal(await isPortFree(originalPort), true);
    managedStopPidGone = !isPidAlive(firstManagedListener.pid);
    managedStopPortFree = await isPortFree(originalPort);

    const recentBeforeOccupiedRestart = stopManaged.snapshot.recent.find(
      (entry) => entry.recipeId === stop.recipeId,
    );
    assert.ok(recentBeforeOccupiedRestart);
    assert.equal(recentBeforeOccupiedRestart.canRestart, true);

    const occupant = spawnOwned('occupant', originalPort);
    assert.ok(Number.isSafeInteger(occupant.pid), 'occupant fixture must have a pid');
    allFixturePids.add(occupant.pid);
    assert.notEqual(occupant.pid, firstManagedListener.pid);
    await waitForHttp(originalPort, occupant);
    const occupantBefore = await observeListener(originalPort);
    assert.equal(occupantBefore.pid, occupant.pid);
    assert.equal(occupantBefore.cwd, project);
    assert.equal(isPidAlive(occupant.pid), true);
    log(`occupant pid=${occupant.pid} holds original port ${originalPort}`);

    const portChangeRestart = await controller.restartRecipe({ recipeId: stop.recipeId });
    assert.equal(
      portChangeRestart.ok,
      true,
      `port-change restartRecipe failed: ${JSON.stringify(portChangeRestart)}`,
    );
    assert.notEqual(portChangeRestart.actualPort, originalPort);
    assert.ok(portChangeRestart.actualPort > originalPort);
    assert.equal(portChangeRestart.actualPort, portChangeRestart.requestedPort);
    assert.equal(portChangeRestart.recipeSaved, true);
    assert.ok(portChangeRestart.service, 'port-change restart must report the managed service');
    assert.equal(portChangeRestart.service.source, 'managed');
    assert.equal(
      portChangeRestart.service.url,
      `http://localhost:${portChangeRestart.actualPort}`,
    );
    assert.equal(portChangeRestart.service.ports.includes(portChangeRestart.actualPort), true);
    assert.equal(portChangeRestart.service.ports.includes(originalPort), false);
    checkedPorts.add(portChangeRestart.actualPort);

    // Occupant untouched and still serving the original port.
    assert.equal(isPidAlive(occupant.pid), true, 'occupant must survive the restart');
    assert.equal(await waitForHttp(originalPort, occupant, { timeoutMs: 2000 }), 200);
    const occupantAfter = await observeListener(originalPort);
    assert.equal(occupantAfter.pid, occupant.pid);
    assert.deepEqual(occupantAfter.listenerPids, [occupant.pid]);

    // New managed fixture is listening on the actual fallback port via env PORT.
    assert.equal(
      await waitForHttp(portChangeRestart.actualPort, null, { timeoutMs: 2000 }),
      200,
    );
    const portChangeListener = await observeListener(portChangeRestart.actualPort);
    assert.notEqual(portChangeListener.pid, occupant.pid);
    assert.notEqual(portChangeListener.pid, firstManagedListener.pid);
    assert.notEqual(portChangeListener.pid, initial.pid);
    assert.equal(portChangeListener.ppid, process.pid);
    assert.match(portChangeListener.command, /server\.js/);
    assert.equal(portChangeListener.cwd, project);
    assert.deepEqual(portChangeListener.listenerPids, [portChangeListener.pid]);
    managedPids.add(portChangeListener.pid);
    allFixturePids.add(portChangeListener.pid);

    const snapshotAfterPortChange = await controller.getSnapshot();
    const changedManaged = snapshotAfterPortChange.services.find(
      (service) =>
        service.source === 'managed'
        && service.ports.includes(portChangeRestart.actualPort)
        && service.detail
        && service.detail.cwd === project,
    );
    assert.ok(changedManaged, 'snapshot must list the managed fixture on the actual fallback port');
    assert.equal(changedManaged.url, `http://localhost:${portChangeRestart.actualPort}`);
    const occupantService = snapshotAfterPortChange.services.find(
      (service) =>
        service.source === 'external'
        && service.ports.includes(originalPort)
        && service.detail
        && service.detail.cwd === project,
    );
    assert.ok(occupantService, 'snapshot must still list the external occupant on the original port');
    assert.equal(occupantService.url, `http://localhost:${originalPort}`);

    const storedAfterPortChange = JSON.parse(await readFile(storePath, 'utf8'));
    const storedChanged = storedAfterPortChange.recipes.find(
      (entry) => entry.id === stop.recipeId,
    );
    assert.ok(storedChanged);
    assert.equal(storedChanged.port, portChangeRestart.actualPort);
    log(
      `port-change restart requested=${portChangeRestart.requestedPort} `
        + `actual=${portChangeRestart.actualPort} original=${originalPort} `
        + `occupantAlive=${isPidAlive(occupant.pid)} managedPid=${portChangeListener.pid} `
        + `url=${portChangeRestart.service.url}`,
    );

    // 5. A service with an ambiguous external command cannot be saved as a
    // restart recipe, but a verified stop must still keep it in Recently
    // closed as a display-only entry with Restart disabled and a reason.
    const closedPort = await pickFreePort();
    checkedPorts.add(closedPort);
    await writeFile(
      path.join(project, 'configured-port.txt'),
      `${closedPort}\n`,
      'utf8',
    );
    const ambiguousFixture = spawnOwned('ambiguous-command', null, [
      'server.js',
      '--open',
    ]);
    await waitForHttp(closedPort, ambiguousFixture);
    const beforeClosedStop = await controller.getSnapshot();
    const ambiguousCandidate = beforeClosedStop.services.find(
      (service) =>
        service.ports.includes(closedPort)
        && service.detail
        && service.detail.cwd === project,
    );
    assert.ok(ambiguousCandidate, 'ambiguous fixture must be visible before stopping');
    const closedStop = await controller.stopService({
      targetId: ambiguousCandidate.targetId,
    });
    assert.equal(closedStop.ok, true);
    assert.equal(closedStop.restartSaved, false);
    assert.equal(closedStop.closedSaved, true);
    assert.equal(closedStop.restartUnavailableReason, 'ambiguous-command');
    assert.equal(typeof closedStop.closedId, 'string');
    const closedRecent = closedStop.snapshot.recent.find(
      (entry) => entry.recipeId === closedStop.closedId,
    );
    assert.ok(closedRecent, 'un-restartable stop must stay in Recently closed');
    assert.equal(closedRecent.canRestart, false);
    assert.equal(closedRecent.hasRecipe, false);
    assert.equal(closedRecent.reason, 'ambiguous-command');
    assert.equal(closedRecent.port, closedPort);
    const storedClosedFile = JSON.parse(await readFile(storePath, 'utf8'));
    const storedClosed = storedClosedFile.closed.find(
      (entry) => entry.id === closedStop.closedId,
    );
    assert.ok(storedClosed, 'display-only closed history must be persisted');
    assert.deepEqual(Object.keys(storedClosed).sort(), [
      'id',
      'lastUsedAt',
      'port',
      'projectName',
      'reason',
      'url',
    ]);
    assert.equal(JSON.stringify(storedClosed).includes('--open'), false);
    log(
      `closed history: restartSaved=${closedStop.restartSaved} `
        + `closedSaved=${closedStop.closedSaved} reason=${closedRecent.reason} `
        + `canRestart=${closedRecent.canRestart} port=${closedRecent.port}`,
    );

    result = {
      node,
      project,
      originalPort,
      initial: {
        pid: initial.pid,
        targetId: candidate.targetId,
        projectName: candidate.projectName,
        framework: candidate.framework,
        source: candidate.source,
        url: candidate.url,
        ports: [...candidate.ports],
      },
      stop: {
        ok: stop.ok,
        restartSaved: stop.restartSaved,
        recipeId: stop.recipeId,
        pidGone: initialPidGone,
        portFree: originalPortFreeAfterStop,
        recent: {
          recipeId: recent.recipeId,
          projectName: recent.projectName,
          port: recent.port,
          url: recent.url,
          canRestart: recent.canRestart,
          reason: recent.reason,
        },
        storedRecipe: {
          id: storedRecipe.id,
          cwd: storedRecipe.cwd,
          argv: [...storedRecipe.argv],
          port: storedRecipe.port,
          framework: storedRecipe.framework,
          source: storedRecipe.source,
        },
      },
      firstRestart: {
        ok: firstRestart.ok,
        requestedPort: firstRestart.requestedPort,
        actualPort: firstRestart.actualPort,
        recipeSaved: firstRestart.recipeSaved,
        service: {
          targetId: firstRestart.service.targetId,
          projectName: firstRestart.service.projectName,
          url: firstRestart.service.url,
          ports: [...firstRestart.service.ports],
          source: firstRestart.service.source,
          framework: firstRestart.service.framework,
        },
        listener: firstManagedListener,
      },
      managedStop: {
        ok: stopManaged.ok,
        restartSaved: stopManaged.restartSaved,
        pidGone: managedStopPidGone,
        portFree: managedStopPortFree,
      },
      portChange: {
        occupant: {
          pid: occupant.pid,
          port: originalPort,
          listenerBefore: occupantBefore,
          aliveAfterRestart: isPidAlive(occupant.pid),
          httpAfterRestart: await requestStatus(originalPort, 1500),
          listenerAfter: occupantAfter,
        },
        restart: {
          ok: portChangeRestart.ok,
          requestedPort: portChangeRestart.requestedPort,
          actualPort: portChangeRestart.actualPort,
          recipeSaved: portChangeRestart.recipeSaved,
          service: {
            targetId: portChangeRestart.service.targetId,
            projectName: portChangeRestart.service.projectName,
            url: portChangeRestart.service.url,
            ports: [...portChangeRestart.service.ports],
            source: portChangeRestart.service.source,
            framework: portChangeRestart.service.framework,
          },
          listener: portChangeListener,
          httpStatus: await requestStatus(portChangeRestart.actualPort, 1500),
          storedRecipePort: storedChanged.port,
        },
        snapshotSources: {
          managedUrl: changedManaged.url,
          occupantUrl: occupantService.url,
        },
      },
      closedHistory: {
        port: closedPort,
        closedSaved: closedStop.closedSaved,
        restartSaved: closedStop.restartSaved,
        recent: closedRecent,
        stored: storedClosed,
      },
    };
  } catch (error) {
    primaryError = error;
  }

  // Always dispose the controller (managed children) and stop direct owned
  // fixtures with SIGTERM, forcing only those still alive after the grace.
  try {
    if (controller) {
      try {
        await controller.dispose();
        disposed.value = true;
      } catch (error) {
        cleanupError = error;
      }
    }
    for (const state of owned) {
      await stopOwnedChild(state, 1500);
    }
    const pids = [...allFixturePids].filter((pid) => Number.isSafeInteger(pid));
    await waitForCondition(
      () => pids.every((pid) => !isPidAlive(pid)),
      3000,
    );
    const ports = [...checkedPorts];
    const portsFree = await waitForCondition(
      async () => {
        for (const port of ports) {
          if (!(await isPortFree(port))) return false;
        }
        return true;
      },
      3000,
    );
    const ownedPidsGone = pids.every((pid) => !isPidAlive(pid));
    const managedGone = [...managedPids].every((pid) => !isPidAlive(pid));
    cleanup = {
      controllerDisposed: disposed.value,
      ownedPidsGone,
      managedPidsGone: managedGone,
      allFixturesGone: ownedPidsGone && managedGone,
      portsChecked: ports,
      portsFree,
      forcedKills: owned.filter((state) => state.forced).map((state) => state.pid),
      owned: owned.map((state) => ({
        role: state.role,
        pid: state.pid,
        exited: state.exit !== null,
        forced: state.forced,
      })),
    };
    if (!disposed.value && !cleanupError) {
      cleanupError = new Error('controller.dispose() did not complete');
    }
    if (!ownedPidsGone || !managedGone) {
      cleanupError = new Error(
        `owned fixture processes still alive: ${pids.filter((pid) => isPidAlive(pid)).join(', ')}`,
      );
    }
    if (!portsFree) {
      cleanupError = new Error(`fixture ports still in use: ${ports.join(', ')}`);
    }
  } catch (error) {
    if (!cleanupError) cleanupError = error;
  } finally {
    if (hadPort) process.env.PORT = savedPort;
    else delete process.env.PORT;
    try {
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      if (!cleanupError) cleanupError = error;
    }
  }

  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;
  assert.ok(result, 'e2e flow must produce observations');
  assert.ok(cleanup, 'e2e flow must produce cleanup observations');
  return { ...result, cleanup };
}

async function main() {
  const startedAt = Date.now();
  try {
    const result = await runE2eFlow({ log: (line) => console.log(`[e2e] ${line}`) });
    console.log('Port Master macOS e2e smoke: PASS');
    console.log(
      `  candidate: pid=${result.initial.pid} project=${result.initial.projectName} `
        + `framework=${result.initial.framework} port=${result.originalPort} `
        + `source=${result.initial.source} url=${result.initial.url}`,
    );
    console.log(
      `  stop: ok=${result.stop.ok} restartSaved=${result.stop.restartSaved} `
        + `canRestart=${result.stop.recent.canRestart} pidGone=${result.stop.pidGone} `
        + `portFree=${result.stop.portFree} argv=${JSON.stringify(result.stop.storedRecipe.argv)}`,
    );
    console.log(
      `  restart: ok=${result.firstRestart.ok} requested=${result.firstRestart.requestedPort} `
        + `actual=${result.firstRestart.actualPort} source=${result.firstRestart.service.source} `
        + `pid=${result.firstRestart.listener.pid} parent=${result.firstRestart.listener.ppid} `
        + `url=${result.firstRestart.service.url}`,
    );
    console.log(
      `  port change: ok=${result.portChange.restart.ok} `
        + `requested=${result.portChange.restart.requestedPort} `
        + `actual=${result.portChange.restart.actualPort} original=${result.originalPort} `
        + `occupantPid=${result.portChange.occupant.pid} `
        + `occupantAlive=${result.portChange.occupant.aliveAfterRestart} `
        + `occupantHttp=${result.portChange.occupant.httpAfterRestart} `
        + `source=${result.portChange.restart.service.source} `
        + `url=${result.portChange.restart.service.url}`,
    );
    console.log(
      `  closed history: closedSaved=${result.closedHistory.closedSaved} `
        + `reason=${result.closedHistory.recent.reason} `
        + `canRestart=${result.closedHistory.recent.canRestart} `
        + `port=${result.closedHistory.port}`,
    );
    console.log(
      `  cleanup: disposed=${result.cleanup.controllerDisposed} `
        + `fixturesGone=${result.cleanup.allFixturesGone} `
        + `portsFree=${result.cleanup.portsFree} ports=${result.cleanup.portsChecked.join(',')} `
        + `forcedKills=${result.cleanup.forcedKills.length}`,
    );
    console.log(`  duration=${Date.now() - startedAt}ms`);
  } catch (error) {
    console.error(
      `Port Master macOS e2e smoke: FAIL: ${error && error.stack ? error.stack : error}`,
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
