// Bounded, PID-only termination. This module never signals a process group or
// invokes a shell; callers must pass only pids that a fresh decision approved.

const DEFAULT_GRACE_MS = 4000;
const MAX_GRACE_MS = 60_000;
const FORCE_HOLD_MS = 1000;
const POLL_INTERVAL_MS = 50;

function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM still means the pid exists; only ESRCH proves it is gone.
    return !(error && error.code === 'ESRCH');
  }
}

function isEsrch(error) {
  return Boolean(error && error.code === 'ESRCH');
}

function normalizePids(pids) {
  if (!Array.isArray(pids)) return [];
  const seen = new Set();
  for (const pid of pids) {
    if (Number.isSafeInteger(pid) && pid > 0) seen.add(pid);
  }
  return [...seen];
}

function normalizeGraceMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return DEFAULT_GRACE_MS;
  }
  return Math.min(value, MAX_GRACE_MS);
}

/**
 * Create bounded PID termination. `sleep` follows setTimeout's
 * `(callback, delayMs)` calling convention and is injectable with a fake clock.
 *
 * @param {{sendSignal?:Function, isAlive?:Function, sleep?:Function, now?:Function}} [options]
 * @returns {{terminatePids: (pids:number[], options?:{force?:boolean, graceMs?:number}) => Promise<{exited:boolean, remaining:number[]}>}}
 */
export function createProcessControl({
  sendSignal = (pid, sig) => process.kill(pid, sig),
  isAlive = defaultIsAlive,
  sleep = setTimeout,
  now = Date.now,
} = {}) {
  function alive(pid) {
    try {
      return Boolean(isAlive(pid));
    } catch (error) {
      return !isEsrch(error);
    }
  }

  function wait(ms) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        const result = sleep(finish, ms);
        if (result && typeof result.then === 'function') {
          result.then(finish, (error) => {
            if (settled) return;
            settled = true;
            reject(error);
          });
        }
      } catch (error) {
        if (settled) return;
        settled = true;
        reject(error);
      }
    });
  }

  /**
   * SIGTERM live pids and wait up to graceMs; with force, SIGKILL only the
   * pids still alive and wait a short bounded hold. Pids reported alive in
   * `remaining` were not confirmed gone (stubborn, EPERM, or wait exhausted).
   */
  async function terminatePids(pids, { force = false, graceMs } = {}) {
    const targets = normalizePids(pids);
    if (targets.length === 0) return { exited: true, remaining: [] };

    const liveTargets = [];
    for (const pid of targets) {
      if (alive(pid)) liveTargets.push(pid);
    }
    if (liveTargets.length === 0) return { exited: true, remaining: [] };

    const gone = new Set();
    const blocked = new Set();
    const signal = force ? 'SIGKILL' : 'SIGTERM';
    for (const pid of liveTargets) {
      try {
        await sendSignal(pid, signal);
      } catch (error) {
        // ESRCH is authoritative proof that the target no longer exists.
        // EPERM (and any other failure) leaves the pid alive and unconfirmed.
        if (isEsrch(error)) gone.add(pid);
        else blocked.add(pid);
      }
    }

    const grace = normalizeGraceMs(graceMs);
    const waitMs = force ? Math.min(grace, FORCE_HOLD_MS) : grace;
    const remaining = [];
    const pollable = [];
    for (const pid of liveTargets) {
      if (gone.has(pid)) continue;
      if (blocked.has(pid)) {
        remaining.push(pid);
        continue;
      }
      if (alive(pid)) {
        remaining.push(pid);
        pollable.push(pid);
      }
    }
    if (pollable.length === 0 || waitMs <= 0) {
      return { exited: remaining.length === 0, remaining };
    }

    const startedAt = Number(now());
    const hasClock = Number.isFinite(startedAt);
    const deadline = hasClock ? startedAt + waitMs : null;
    // Both the deadline and this poll count bound the wait, so a clock that
    // does not advance still cannot keep the termination pending forever.
    const maxPolls = Math.max(1, Math.ceil(waitMs / POLL_INTERVAL_MS));
    let waiting = pollable;
    let polls = 0;

    while (waiting.length > 0 && polls < maxPolls) {
      let step = Math.min(POLL_INTERVAL_MS, waitMs);
      if (hasClock) {
        const current = Number(now());
        if (Number.isFinite(current)) {
          const left = deadline - current;
          if (left <= 0) break;
          step = Math.min(step, left);
        }
      }
      await wait(step);
      polls += 1;
      waiting = waiting.filter((pid) => alive(pid));
      if (waiting.length === 0) break;
    }

    const stillWaiting = new Set(waiting);
    const finalRemaining = remaining.filter(
      (pid) => blocked.has(pid) || stillWaiting.has(pid),
    );
    return { exited: finalRemaining.length === 0, remaining: finalRemaining };
  }

  return { terminatePids };
}
