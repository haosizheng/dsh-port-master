import test from 'node:test';
import assert from 'node:assert/strict';

import { createProcessControl } from '../src/process-control.js';

function createClock() {
  let time = 0;
  const sleeps = [];
  return {
    now: () => time,
    sleep: (resolve, ms) => {
      sleeps.push(ms);
      time += ms;
      resolve();
    },
    get time() {
      return time;
    },
    sleeps,
  };
}

function esrch() {
  return Object.assign(new Error('No such process'), { code: 'ESRCH' });
}

test('terminatePids sends SIGTERM once per unique live pid and skips dead or invalid entries', async () => {
  const alive = new Set([101, 102]);
  const signals = [];
  const checkedPids = [];
  const control = createProcessControl({
    sendSignal: async (pid, signal) => {
      signals.push([pid, signal]);
      alive.delete(pid);
    },
    isAlive: (pid) => {
      checkedPids.push(pid);
      return alive.has(pid);
    },
    sleep: () => {
      throw new Error('wait must not run after all targets exit');
    },
    now: () => {
      throw new Error('clock must not be read when no wait is needed');
    },
  });

  const result = await control.terminatePids([
    101,
    102,
    101,
    102,
    0,
    -1,
    -5,
    1.5,
    '103',
    NaN,
    Infinity,
    2 ** 53,
    101,
    103,
  ]);

  assert.deepEqual(signals, [
    [101, 'SIGTERM'],
    [102, 'SIGTERM'],
  ]);
  assert.deepEqual(result, { exited: true, remaining: [] });
  assert.deepEqual([...new Set(checkedPids)], [101, 102, 103]);
});

test('the SIGTERM wait is bounded by graceMs and reports stubborn or slowly exiting pids', async () => {
  const clock = createClock();
  const signals = [];
  const control = createProcessControl({
    sendSignal: (pid, signal) => {
      signals.push([pid, signal]);
    },
    isAlive: (pid) => {
      if (pid === 201) return true;
      if (pid === 202) return clock.time < 100;
      return false;
    },
    sleep: clock.sleep,
    now: clock.now,
  });

  const result = await control.terminatePids([203, 201, 202], { graceMs: 250 });

  assert.deepEqual(signals, [
    [201, 'SIGTERM'],
    [202, 'SIGTERM'],
  ]);
  assert.deepEqual(result, { exited: false, remaining: [201] });
  assert.equal(clock.time, 250);
  assert.ok(clock.sleeps.length >= 1);
  assert.equal(
    clock.sleeps.every((ms) => Number.isFinite(ms) && ms > 0 && ms <= 250),
    true,
  );
});

test('force sends SIGKILL once only to pids that are still alive and never resends SIGTERM', async () => {
  const alive = new Set([302]);
  const signals = [];
  let sleeps = 0;
  const control = createProcessControl({
    sendSignal: async (pid, signal) => {
      signals.push([pid, signal]);
      if (signal === 'SIGKILL') alive.delete(pid);
    },
    isAlive: (pid) => alive.has(pid),
    sleep: () => {
      sleeps += 1;
      throw new Error('wait must not run after the forced target exits');
    },
    now: () => 0,
  });

  const result = await control.terminatePids([301, 302, 303, 302], {
    force: true,
    graceMs: 5000,
  });

  assert.deepEqual(signals, [[302, 'SIGKILL']]);
  assert.deepEqual(result, { exited: true, remaining: [] });
  assert.equal(sleeps, 0);
});

test('forced termination waits at most a short bounded hold even when the pid never exits', async () => {
  const clock = createClock();
  const signals = [];
  const control = createProcessControl({
    sendSignal: (pid, signal) => {
      signals.push([pid, signal]);
    },
    isAlive: () => true,
    sleep: clock.sleep,
    now: clock.now,
  });

  const result = await control.terminatePids([401], { force: true, graceMs: 5000 });

  assert.deepEqual(signals, [[401, 'SIGKILL']]);
  assert.deepEqual(result, { exited: false, remaining: [401] });
  assert.ok(clock.time > 0);
  assert.ok(clock.time <= 1000, `forced hold ${clock.time}ms should stay at or under 1s`);
  assert.equal(
    clock.sleeps.every((ms) => Number.isFinite(ms) && ms > 0 && ms <= 1000),
    true,
  );
});

test('ESRCH from a signal or liveness check means the pid is gone', async () => {
  const signals = [];
  const control = createProcessControl({
    sendSignal: (pid, signal) => {
      signals.push([pid, signal]);
      throw esrch();
    },
    isAlive: () => true,
    sleep: () => {
      throw new Error('ESRCH must not wait');
    },
    now: () => 0,
  });

  const result = await control.terminatePids([501], { graceMs: 1000 });

  assert.deepEqual(signals, [[501, 'SIGTERM']]);
  assert.deepEqual(result, { exited: true, remaining: [] });

  const forcedSignals = [];
  const forced = createProcessControl({
    sendSignal: (pid, signal) => {
      forcedSignals.push([pid, signal]);
      throw esrch();
    },
    isAlive: () => true,
    sleep: () => {
      throw new Error('ESRCH must not wait');
    },
    now: () => 0,
  });

  const forcedResult = await forced.terminatePids([504], { force: true, graceMs: 1000 });

  assert.deepEqual(forcedSignals, [[504, 'SIGKILL']]);
  assert.deepEqual(forcedResult, { exited: true, remaining: [] });

  let checks = 0;
  const signalCalls = [];
  const alreadyGone = createProcessControl({
    sendSignal: () => {
      signalCalls.push('sent');
    },
    isAlive: () => {
      checks += 1;
      throw esrch();
    },
    sleep: () => {
      throw new Error('ESRCH must not wait');
    },
    now: () => 0,
  });

  const goneResult = await alreadyGone.terminatePids([502, 503], {
    force: true,
    graceMs: 1000,
  });

  assert.deepEqual(signalCalls, []);
  assert.deepEqual(goneResult, { exited: true, remaining: [] });
  assert.equal(checks, 2);
});

test('EPERM is reported through remaining while other pids are still terminated', async () => {
  const alive = new Set([601, 602]);
  const signals = [];
  const clock = createClock();
  const control = createProcessControl({
    sendSignal: (pid, signal) => {
      signals.push([pid, signal]);
      if (pid === 601) {
        throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
      }
      alive.delete(pid);
    },
    isAlive: (pid) => alive.has(pid),
    sleep: clock.sleep,
    now: clock.now,
  });

  const result = await control.terminatePids([601, 602], { graceMs: 1000 });

  assert.deepEqual(signals, [
    [601, 'SIGTERM'],
    [602, 'SIGTERM'],
  ]);
  assert.deepEqual(result, { exited: false, remaining: [601] });
});

test('empty or malformed pid lists finish immediately and graceMs 0 performs no wait', async () => {
  let touched = 0;
  const control = createProcessControl({
    sendSignal: () => {
      touched += 1;
    },
    isAlive: () => {
      touched += 1;
      return true;
    },
    sleep: () => {
      throw new Error('must not wait');
    },
    now: () => 0,
  });
  for (const pids of [[], null, undefined, '123', [-1, 0, 1.5, NaN]]) {
    assert.deepEqual(await control.terminatePids(pids, { graceMs: 1000 }), {
      exited: true,
      remaining: [],
    });
  }
  assert.equal(touched, 0);

  const clock = createClock();
  const signals = [];
  const noGrace = createProcessControl({
    sendSignal: (pid, signal) => signals.push([pid, signal]),
    isAlive: () => true,
    sleep: clock.sleep,
    now: clock.now,
  });
  const result = await noGrace.terminatePids([701], { graceMs: 0 });
  assert.deepEqual(signals, [[701, 'SIGTERM']]);
  assert.deepEqual(result, { exited: false, remaining: [701] });
  assert.equal(clock.time, 0);
});

test('a frozen clock cannot cause an unbounded wait', async () => {
  const sleeps = [];
  const signals = [];
  const control = createProcessControl({
    sendSignal: (pid, signal) => {
      signals.push([pid, signal]);
    },
    isAlive: () => true,
    sleep: (resolve, ms) => {
      sleeps.push(ms);
      resolve();
    },
    now: () => 12345,
  });

  const result = await control.terminatePids([801], { graceMs: 200 });

  assert.deepEqual(signals, [[801, 'SIGTERM']]);
  assert.deepEqual(result, { exited: false, remaining: [801] });
  assert.ok(sleeps.length >= 1 && sleeps.length <= 4);
  assert.equal(sleeps.every((ms) => Number.isFinite(ms) && ms > 0), true);
});

test('missing or invalid graceMs falls back to a finite default wait', async () => {
  for (const options of [
    undefined,
    {},
    { graceMs: undefined },
    { graceMs: NaN },
    { graceMs: Infinity },
    { graceMs: -5 },
    { graceMs: '200' },
    { force: false },
  ]) {
    const clock = createClock();
    const control = createProcessControl({
      sendSignal: () => {},
      isAlive: () => true,
      sleep: clock.sleep,
      now: clock.now,
    });
    const result = await control.terminatePids([901], options);
    assert.deepEqual(result, { exited: false, remaining: [901] });
    assert.ok(clock.time > 0);
    assert.ok(clock.time <= 60_000);
    assert.equal(
      clock.sleeps.every((ms) => Number.isFinite(ms) && ms > 0),
      true,
    );
  }
});
