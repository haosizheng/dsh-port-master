// Pure, cycle-safe helpers over Task 1 ProcessRecord arrays.
// No OS calls and no I/O: callers pass the process table they already read.

function isPid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function recordsByPid(processes) {
  const byPid = new Map();
  let list;
  if (processes instanceof Map) list = processes.values();
  else if (Array.isArray(processes)) list = processes;
  else return byPid;

  for (const record of list) {
    if (!record || typeof record !== 'object') continue;
    if (!isPid(record.pid)) continue;
    // The ps parser stores a Map (last row wins); keep that same rule when an
    // array accidentally contains two rows for one pid.
    byPid.set(record.pid, record);
  }
  return byPid;
}

/**
 * Direct child pids for every parent that is present in the table, in the
 * process input order. Roots and leaves have no entry. References to missing
 * parents, malformed pids, and self-parent rows are ignored.
 *
 * @param {Array<{pid:number, ppid:number}>|Map<number, object>} processes
 * @returns {Map<number, number[]>}
 */
export function childrenIndex(processes) {
  const byPid = recordsByPid(processes);
  const index = new Map();

  for (const record of byPid.values()) {
    const { pid, ppid } = record;
    if (!isPid(ppid) || ppid === pid) continue;
    if (!byPid.has(ppid)) continue;
    let children = index.get(ppid);
    if (!children) {
      children = [];
      index.set(ppid, children);
    }
    children.push(pid);
  }
  return index;
}

/**
 * Every pid below rootPid that is present in the process table, once each.
 * Breadth-first order. The root itself is never included, missing pids are
 * skipped, and parent cycles cannot loop forever.
 */
export function descendantPids(rootPid, processes) {
  if (!isPid(rootPid)) return [];
  const index = childrenIndex(processes);
  if (!index.has(rootPid)) return [];

  const result = [];
  const visited = new Set([rootPid]);
  const queue = [rootPid];

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const children = index.get(queue[cursor]);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child)) continue;
      visited.add(child);
      result.push(child);
      queue.push(child);
    }
  }
  return result;
}

/**
 * Parent chain of pid, nearest parent first, excluding pid itself. Stops at a
 * pid that is not present in the table, a malformed ppid, or a repeated pid
 * (cycles and self-parent rows).
 */
export function ancestorChain(pid, processes) {
  if (!isPid(pid)) return [];
  const byPid = recordsByPid(processes);
  if (!byPid.has(pid)) return [];

  const chain = [];
  const seen = new Set([pid]);
  let cursor = byPid.get(pid);

  while (cursor) {
    const ppid = cursor.ppid;
    if (!isPid(ppid) || seen.has(ppid)) break;
    const parent = byPid.get(ppid);
    if (!parent) break;
    chain.push(ppid);
    seen.add(ppid);
    cursor = parent;
  }
  return chain;
}
