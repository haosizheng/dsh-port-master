// macOS scanner adapter. Every external command is an argv array: no shell,
// no interpolation, and no elevation. Output is bounded and parsed elsewhere.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  parseLsofCwds,
  parseLsofListeners,
  parsePsTable,
} from './parse.js';

const execFileAsync = promisify(execFile);

const LISTENER_ARGS = ['-nP', '-iTCP', '-sTCP:LISTEN', '-FpcnPTL'];
const PS_ARGS = ['-axo', 'pid=,ppid=,pgid=,uid=,lstart=,etime=,rss=,command='];
const CWD_ARGS_PREFIX = ['-a', '-d', 'cwd', '-Fn', '-p'];

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 5000;
const CWD_BATCH_SIZE = 32;
const MAX_CWD_QUERY_PIDS = 512;
const MAX_ANCESTOR_DEPTH = 32;
const LSOF_NO_MATCH_EXIT = 1;

function scanError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function commandOptions() {
  return {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: COMMAND_TIMEOUT_MS,
    shell: false,
  };
}

// lsof exits 1 when it has nothing to report (no listeners, or a pid vanished
// before its cwd could be read). Any partial stdout is still valid data.
async function lsofStdout(run, args) {
  try {
    const result = await run('lsof', [...args], commandOptions());
    return typeof result?.stdout === 'string' ? result.stdout : '';
  } catch (error) {
    if (
      error &&
      error.code === LSOF_NO_MATCH_EXIT &&
      error.killed !== true
    ) {
      return typeof error.stdout === 'string' ? error.stdout : '';
    }
    throw error;
  }
}

async function readListeners(run) {
  try {
    return parseLsofListeners(await lsofStdout(run, LISTENER_ARGS));
  } catch {
    throw scanError(
      'SCAN_LSOF_FAILED',
      'Port Master could not list local TCP listeners with lsof.',
    );
  }
}

async function readProcesses(run) {
  try {
    const result = await run('ps', [...PS_ARGS], {
      ...commandOptions(),
      env: { ...process.env, LC_ALL: 'C' },
    });
    const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
    return parsePsTable(stdout);
  } catch {
    throw scanError(
      'SCAN_PS_FAILED',
      'Port Master could not read the process table with ps.',
    );
  }
}

/**
 * Listener pids plus their same-user ancestor chains. Paths are needed for the
 * whole chain (not only the listener) so the classifier can identify a
 * launcher such as `npm run dev` or a project-local `node dev.js`.
 */
function collectCwdPids(listeners, processesByPid, currentUid) {
  if (!Number.isSafeInteger(currentUid) || currentUid < 0) return [];

  const wanted = new Set();
  for (const listener of listeners) {
    const record = processesByPid.get(listener.pid);
    if (!record || record.uid !== currentUid) continue;

    if (!wanted.has(record.pid)) {
      if (wanted.size >= MAX_CWD_QUERY_PIDS) break;
      wanted.add(record.pid);
    }

    const seen = new Set([record.pid]);
    let cursor = record;
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      const parentPid = cursor.ppid;
      if (
        !Number.isSafeInteger(parentPid) ||
        parentPid <= 0 ||
        seen.has(parentPid)
      ) {
        break;
      }
      const parent = processesByPid.get(parentPid);
      if (!parent || parent.uid !== currentUid) break;

      seen.add(parentPid);
      if (!wanted.has(parentPid)) {
        if (wanted.size >= MAX_CWD_QUERY_PIDS) return [...wanted];
        wanted.add(parentPid);
      }
      cursor = parent;
    }
    if (wanted.size >= MAX_CWD_QUERY_PIDS) break;
  }
  return [...wanted];
}

async function readCwds(run, pids) {
  const cwds = new Map();
  for (let start = 0; start < pids.length; start += CWD_BATCH_SIZE) {
    const batch = pids.slice(start, start + CWD_BATCH_SIZE);
    try {
      const stdout = await lsofStdout(run, [
        ...CWD_ARGS_PREFIX,
        batch.join(','),
      ]);
      const requested = new Set(batch);
      for (const [pid, cwd] of parseLsofCwds(stdout)) {
        if (requested.has(pid)) cwds.set(pid, cwd);
      }
    } catch {
      throw scanError(
        'SCAN_CWD_FAILED',
        'Port Master could not read process working directories with lsof.',
      );
    }
  }
  return cwds;
}

/**
 * Create the macOS scanner. `run(file, args, options)` is injectable for tests
 * and defaults to the promise form of child_process.execFile.
 *
 * @param {{platform?:string, run?:Function, getuid?:Function}} [options]
 * @returns {{scan: () => Promise<{listeners:object[], processes:object[], cwds:Map<number,string>}>}}
 */
export function createMacScanner({
  platform = process.platform,
  run = execFileAsync,
  getuid = process.getuid,
} = {}) {
  return {
    async scan() {
      if (platform !== 'darwin') {
        throw scanError(
          'SCAN_UNSUPPORTED_PLATFORM',
          `Port Master scanner supports macOS (darwin) only; current platform is "${String(platform)}".`,
        );
      }

      const listeners = await readListeners(run);
      const processTable = await readProcesses(run);

      let currentUid = null;
      try {
        currentUid = typeof getuid === 'function' ? getuid() : null;
      } catch {
        currentUid = null;
      }

      const cwdPids = collectCwdPids(listeners, processTable, currentUid);
      const cwds = cwdPids.length > 0 ? await readCwds(run, cwdPids) : new Map();

      return {
        listeners,
        processes: [...processTable.values()],
        cwds,
      };
    },
  };
}
