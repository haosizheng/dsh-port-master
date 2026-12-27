import test from 'node:test';
import assert from 'node:assert/strict';

import { runE2eFlow } from '../scripts/e2e-smoke.mjs';

// Real macOS integration test: no fake scanner, controller, process control or
// recipe store. Owned fixture processes run from a temporary project and are
// always cleaned up inside runE2eFlow's finally block. The flow is shared with
// `node scripts/e2e-smoke.mjs` so both exercise the same product path.
test(
  'macOS e2e: real scan sees fixture, stop saves recipe, restart is managed, occupied port falls back honestly, and un-restartable stops keep closed history',
  { timeout: 90_000 },
  async () => {
    const result = await runE2eFlow();

    assert.equal(result.initial.source, 'external');
    assert.equal(result.initial.projectName, 'port-master-e2e-fixture');
    assert.equal(result.initial.framework, 'vite');
    assert.equal(result.initial.ports.includes(result.originalPort), true);

    assert.equal(result.stop.ok, true);
    assert.equal(result.stop.restartSaved, true);
    assert.equal(result.stop.pidGone, true);
    assert.equal(result.stop.portFree, true);
    assert.equal(result.stop.recent.canRestart, true);
    assert.equal(result.stop.recent.port, result.originalPort);
    assert.deepEqual(result.stop.storedRecipe.argv, [result.node, 'server.js']);
    assert.equal(result.stop.storedRecipe.cwd, result.project);

    assert.equal(result.firstRestart.ok, true);
    assert.equal(result.firstRestart.requestedPort, result.originalPort);
    assert.equal(result.firstRestart.actualPort, result.originalPort);
    assert.equal(result.firstRestart.service.source, 'managed');
    assert.equal(
      result.firstRestart.service.url,
      `http://localhost:${result.originalPort}`,
    );
    assert.notEqual(result.firstRestart.listener.pid, result.initial.pid);
    assert.equal(result.firstRestart.listener.ppid, process.pid);
    assert.equal(result.firstRestart.listener.cwd, result.project);

    assert.equal(result.managedStop.ok, true);
    assert.equal(result.managedStop.pidGone, true);
    assert.equal(result.managedStop.portFree, true);

    assert.equal(result.portChange.occupant.aliveAfterRestart, true);
    assert.equal(result.portChange.occupant.httpAfterRestart, 200);
    assert.equal(
      result.portChange.occupant.listenerAfter.pid,
      result.portChange.occupant.pid,
    );
    assert.equal(result.portChange.restart.ok, true);
    assert.notEqual(result.portChange.restart.actualPort, result.originalPort);
    assert.equal(
      result.portChange.restart.actualPort,
      result.portChange.restart.requestedPort,
    );
    assert.equal(result.portChange.restart.service.source, 'managed');
    assert.equal(
      result.portChange.restart.service.url,
      `http://localhost:${result.portChange.restart.actualPort}`,
    );
    assert.equal(result.portChange.restart.httpStatus, 200);
    assert.equal(result.portChange.restart.listener.ppid, process.pid);
    assert.equal(result.portChange.restart.listener.cwd, result.project);
    assert.notEqual(
      result.portChange.restart.listener.pid,
      result.portChange.occupant.pid,
    );
    assert.equal(
      result.portChange.restart.storedRecipePort,
      result.portChange.restart.actualPort,
    );

    assert.equal(result.closedHistory.closedSaved, true);
    assert.equal(result.closedHistory.restartSaved, false);
    assert.equal(result.closedHistory.recent.canRestart, false);
    assert.equal(result.closedHistory.recent.hasRecipe, false);
    assert.equal(result.closedHistory.recent.reason, 'ambiguous-command');
    assert.equal(result.closedHistory.recent.port, result.closedHistory.port);
    assert.deepEqual(result.closedHistory.stored, {
      id: result.closedHistory.recent.recipeId,
      projectName: 'port-master-e2e-fixture',
      url: `http://localhost:${result.closedHistory.port}`,
      port: result.closedHistory.port,
      reason: 'ambiguous-command',
      lastUsedAt: result.closedHistory.stored.lastUsedAt,
    });

    assert.equal(result.cleanup.controllerDisposed, true);
    assert.equal(result.cleanup.allFixturesGone, true);
    assert.equal(result.cleanup.portsFree, true);
    assert.deepEqual(
      result.cleanup.portsChecked.slice().sort((a, b) => a - b),
      [
        ...new Set([
          result.originalPort,
          result.portChange.restart.actualPort,
          result.closedHistory.port,
        ]),
      ].sort((a, b) => a - b),
    );
  },
);
