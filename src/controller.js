// Serialized service controller: fresh snapshot, read-only port check,
// confirmed stop, restart recipe memory and managed child lifecycle.
//
// Every public operation (including snapshots) runs through one promise queue.
// A stop acts only on the allow-list produced by a fresh classification: the
// targetId from an earlier page snapshot is a lookup key, never permission.
// Recipes are captured before termination and persisted only after a fresh
// rescan proves that every old target PID is gone and no old port is listening.
//
// Managed children are spawned without a shell, observed through fresh scans
// until a listener appears in their own process tree, and always cleaned up
// through the injected PID-only process control.

import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access as fsAccess, stat as fsStat } from 'node:fs/promises';
import path from 'node:path';
import { basename as posixBasename, posix as pathPosix } from 'node:path';

import { buildServiceSnapshot } from './classify.js';
import {
  applyPortOverride,
  choosePort,
  isPortFree as defaultIsPortFree,
} from './ports.js';
import { createProcessControl } from './process-control.js';
import { readProjectInfo } from './project.js';
import {
  inferRecipeFromService,
  isSensitiveArgv,
  redactArgv,
} from './recipes.js';

const DEFAULT_CONFIG = Object.freeze({
  stopGraceMs: 4000,
  startTimeoutMs: 20000,
  recentLimit: 8,
  portSearchSpan: 20,
  protectedPorts: [],
  protectedProcesses: [],
  protectedCwds: [],
});

const UNNAMED_PROJECT = '未命名本地服务';
const REDACTED = '***';
const MAX_LOG_TAIL_BYTES = 16 * 1024;
const START_POLL_INTERVAL_MS = 100;
const STDIO_DRAIN_GRACE_MS = 250;
const ANSI_ESCAPE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[()][A-Za-z0-9]|[@-Z\\-_])|\u009b[0-?]*[ -/]*[@-~]/g;

const STORE_ERROR_CODES = new Set([
  'recipe-store-corrupt',
  'recipe-store-unreadable',
  'recipe-store-write-failed',
  'recipe-store-invalid',
  'recipe-store-sensitive-argv',
  'recipe-store-too-large',
]);

const SCAN_MESSAGES = new Map([
  [
    'SCAN_UNSUPPORTED_PLATFORM',
    'Port Master supports macOS (darwin) only.',
  ],
  ['SCAN_LSOF_FAILED', 'Port Master could not list local TCP listeners.'],
  ['SCAN_PS_FAILED', 'Port Master could not read the local process table.'],
  ['SCAN_CWD_FAILED', 'Port Master could not read process working directories.'],
]);

const CHECK_PORT_REASONS = new Map([
  ['pid-1', 'This port is used by the system launch process and is protected.'],
  [
    'dsh-runtime',
    'This port belongs to the running DeepSeek Harness process and is protected.',
  ],
  [
    'dsh-ancestor',
    'This port belongs to a parent process of DeepSeek Harness and is protected.',
  ],
  [
    'dsh-port',
    'This port is the DeepSeek Harness interface port and is protected.',
  ],
  [
    'dsh-dir',
    'This process runs from a DeepSeek Harness directory and is protected.',
  ],
  [
    'other-user',
    "This port belongs to another user's process and is protected.",
  ],
  [
    'low-port',
    'This port is below 1024 and is treated as a protected system port.',
  ],
  ['protected-port', 'This port is in the configured protected ports list.'],
  [
    'protected-process',
    'This process is in the configured protected processes list.',
  ],
  [
    'protected-cwd',
    'This process runs in a configured protected directory.',
  ],
  ['database', 'This port belongs to a database service and is protected.'],
  ['proxy', 'This port belongs to a proxy or VPN service and is protected.'],
  ['system-path', 'This process runs from a system location and is protected.'],
  [
    'applications',
    'This process runs from an applications directory and is protected.',
  ],
  ['no-process', 'This port is in use by a process that could not be inspected.'],
  [
    'user-unknown',
    'This port is in use by a process whose owner could not be verified.',
  ],
  [
    'start-unavailable',
    'This port is in use, but the process start time could not be verified.',
  ],
  [
    'no-cwd',
    'This port is in use by a process whose working directory could not be read.',
  ],
  [
    'cwd-not-project',
    'This port is used by a process outside an ordinary project directory.',
  ],
  [
    'no-dev-evidence',
    'This port is in use by a process that does not look like a development service.',
  ],
]);

const RESTART_REASONS = new Set([
  'sensitive-argv',
  'ambiguous-command',
  'cwd-missing',
  'recipe-store-save-failed',
  'recipe-store-not-retained',
  'recipe-store-unavailable',
]);

// Mirrors the pure project-path rules in classify.js only to avoid reading
// package.json for system locations and unrelated paths. Classification
// remains the authority for protection and eligibility.
const SYSTEM_PATH_ROOTS = [
  '/System',
  '/Library',
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/dev',
  '/private/etc',
  '/private/var',
  '/var',
];
const TEMP_PATH_ROOTS = [
  '/tmp',
  '/private/tmp',
  '/var/folders',
  '/private/var/folders',
  '/var/tmp',
  '/private/var/tmp',
];

export class ControllerError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ControllerError';
    this.code = code;
  }
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const protectedPorts = Array.isArray(input.protectedPorts)
    ? input.protectedPorts.filter(isValidPort)
    : [];
  const protectedProcesses = Array.isArray(input.protectedProcesses)
    ? input.protectedProcesses.filter(
        (entry) =>
          (typeof entry === 'string' && entry.trim().length > 0) ||
          Number.isSafeInteger(entry),
      )
    : [];
  const protectedCwds = Array.isArray(input.protectedCwds)
    ? input.protectedCwds.filter(
        (entry) => typeof entry === 'string' && entry.length > 0,
      )
    : [];
  return {
    stopGraceMs: isFiniteNonNegative(input.stopGraceMs)
      ? input.stopGraceMs
      : DEFAULT_CONFIG.stopGraceMs,
    startTimeoutMs: isFiniteNonNegative(input.startTimeoutMs)
      ? input.startTimeoutMs
      : DEFAULT_CONFIG.startTimeoutMs,
    recentLimit:
      Number.isInteger(input.recentLimit) && input.recentLimit >= 0
        ? input.recentLimit
        : DEFAULT_CONFIG.recentLimit,
    portSearchSpan: isFiniteNonNegative(input.portSearchSpan)
      ? input.portSearchSpan
      : DEFAULT_CONFIG.portSearchSpan,
    protectedPorts,
    protectedProcesses,
    protectedCwds,
  };
}

function normalizeAbsolutePath(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    !value.startsWith('/')
  ) {
    return null;
  }
  let normalized = pathPosix.normalize(value);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isWithin(child, directory) {
  if (!child || !directory) return false;
  if (directory === '/') return true;
  return child === directory || child.startsWith(`${directory}/`);
}

function normalizeAbsoluteList(values) {
  const result = [];
  if (!Array.isArray(values)) return result;
  for (const value of values) {
    const normalized = normalizeAbsolutePath(value);
    if (normalized && !result.includes(normalized)) result.push(normalized);
  }
  return result;
}

function isPlausibleProjectPath(normalized) {
  if (!normalized || normalized === '/') return false;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length < 2) return false;
  if (isWithin(normalized, '/Applications')) return false;
  if (TEMP_PATH_ROOTS.some((root) => isWithin(normalized, root))) return true;
  if (normalized === '/private' || normalized === '/var') return false;
  if (SYSTEM_PATH_ROOTS.some((root) => isWithin(normalized, root))) return false;
  return true;
}

function normalizeScanError(error) {
  if (error instanceof ControllerError) return error;
  if (
    error &&
    typeof error.code === 'string' &&
    SCAN_MESSAGES.has(error.code)
  ) {
    return new ControllerError(
      error.code,
      SCAN_MESSAGES.get(error.code),
      { cause: error },
    );
  }
  return new ControllerError(
    'scan-failed',
    'Port Master could not scan local services.',
    { cause: error },
  );
}

function safeStoreError(error, fallbackCode, fallbackMessage) {
  const code =
    error &&
    typeof error.code === 'string' &&
    STORE_ERROR_CODES.has(error.code)
      ? error.code
      : fallbackCode;
  const message =
    error &&
    error.name === 'RecipeStoreError' &&
    typeof error.message === 'string' &&
    error.message.length > 0
      ? error.message
      : fallbackMessage;
  return { code, message };
}

function publicError(error, fallbackCode, fallbackMessage) {
  if (error instanceof ControllerError) {
    return { code: error.code, message: error.message };
  }
  return { code: fallbackCode, message: fallbackMessage };
}

function normalizeRestartReason(reason) {
  return RESTART_REASONS.has(reason) ? reason : 'ambiguous-command';
}

function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function utf8Tail(text, maxBytes = MAX_LOG_TAIL_BYTES) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  // A tail starts at a UTF-8 code point boundary, never in the middle of a
  // multi-byte character that would become U+FFFD.
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

function cloneRecipe(recipe) {
  if (!recipe || typeof recipe !== 'object') return recipe;
  return {
    ...recipe,
    argv: Array.isArray(recipe.argv) ? recipe.argv.slice() : recipe.argv,
  };
}

function projectNameForRecipe(recipe) {
  const name =
    typeof recipe.projectName === 'string' && recipe.projectName.trim().length > 0
      ? recipe.projectName
      : null;
  if (name) return name;
  if (typeof recipe.cwd === 'string' && recipe.cwd.length > 0) {
    const base = posixBasename(recipe.cwd);
    if (base && base !== '.' && base !== '/') return base;
  }
  return UNNAMED_PROJECT;
}

function validateRecipeShape(recipe) {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
    return { ok: false, reason: 'invalid-recipe' };
  }
  if (
    typeof recipe.id !== 'string' ||
    recipe.id.length === 0 ||
    typeof recipe.cwd !== 'string' ||
    recipe.cwd.length === 0 ||
    recipe.cwd.includes('\0') ||
    !path.isAbsolute(recipe.cwd) ||
    !Array.isArray(recipe.argv) ||
    recipe.argv.length === 0 ||
    recipe.argv.length > 512 ||
    recipe.argv.some(
      (item) =>
        typeof item !== 'string' ||
        item.length > 16_384 ||
        item.includes('\0'),
    ) ||
    recipe.argv[0].length === 0 ||
    !isValidPort(recipe.port) ||
    typeof recipe.lastUsedAt !== 'number' ||
    !Number.isFinite(recipe.lastUsedAt) ||
    (recipe.framework !== null &&
      recipe.framework !== undefined &&
      typeof recipe.framework !== 'string')
  ) {
    return { ok: false, reason: 'invalid-recipe' };
  }
  if (isSensitiveArgv(recipe.argv)) {
    return { ok: false, reason: 'sensitive-argv' };
  }
  return { ok: true };
}

function coerceCwds(value) {
  if (value instanceof Map) return value;
  const map = new Map();
  if (value && typeof value === 'object') {
    for (const [key, cwd] of Object.entries(value)) {
      const pid = Number(key);
      if (Number.isSafeInteger(pid) && pid > 0) map.set(pid, cwd);
    }
  }
  return map;
}

function coerceProcesses(value) {
  if (value instanceof Map) return [...value.values()];
  if (Array.isArray(value)) return value;
  return [];
}

// Quote-aware display tokenizer: quoted spans and backslash-escaped characters
// stay inside one token so redactArgv sees a complete flag value. This is for
// showing a safe command summary only; it is never used to reconstruct argv.
function splitForRedaction(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote !== null) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      current += char + command[index + 1];
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

// Display redaction is fail-closed. A ps command string can wrap credentials
// in quotes, backslashes, whitespace, assignments, or expression/shell
// punctuation. Only tokens that are visibly plain (simple path/flag/word
// characters), visibly a plain URL, or a visibly plain `--flag=value` pass the
// allowlist. Everything else, and anything redactArgv would change even
// partially, is hidden as a whole token. No quote-stripping or substring guess
// can let part of a credential survive in detail.command.
const SAFE_PLAIN_TOKEN = /^[A-Za-z0-9._~/%+-]+$/;
const SAFE_URL_TOKEN = /^[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9._~:/-]+$/i;
const SAFE_URL_AUTHORITY = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;
const SAFE_FLAG_ASSIGNMENT = /^--?[A-Za-z][A-Za-z0-9_-]*=(.+)$/;

function isAllowlistedUrlToken(token) {
  if (typeof token !== 'string' || !SAFE_URL_TOKEN.test(token)) return false;
  const afterScheme = token.slice(token.indexOf('://') + 3);
  const slash = afterScheme.indexOf('/');
  const authority = slash === -1 ? afterScheme : afterScheme.slice(0, slash);
  if (!SAFE_URL_AUTHORITY.test(authority)) return false;
  const colon = authority.lastIndexOf(':');
  const host = colon === -1 ? authority : authority.slice(0, colon);
  for (const label of host.split('.')) {
    if (label.length === 0 || redactArgv([label])[0] !== label) return false;
  }
  if (slash !== -1) {
    const path = afterScheme.slice(slash + 1);
    for (const segment of path.split('/')) {
      if (segment.length === 0) continue;
      if (redactArgv([segment])[0] !== segment) return false;
    }
  }
  return true;
}

function isAllowlistedDisplayToken(token) {
  if (typeof token !== 'string' || token.length === 0) return false;
  if (SAFE_PLAIN_TOKEN.test(token) || isAllowlistedUrlToken(token)) return true;
  const assignment = SAFE_FLAG_ASSIGNMENT.exec(token);
  if (!assignment) return false;
  return (
    SAFE_PLAIN_TOKEN.test(assignment[1]) ||
    isAllowlistedUrlToken(assignment[1])
  );
}

function displayTokenNeedsMask(token, redactedToken) {
  if (redactedToken !== token) return true;
  if (!isAllowlistedDisplayToken(token)) return true;
  // Even an allowlisted shape is hidden if the shared Task 4 redaction rules
  // consider it sensitive (for example a high-entropy value in a plain flag).
  return redactArgv([token])[0] !== token;
}

function redactCommand(command) {
  if (typeof command !== 'string' || command.length === 0) return '';
  const tokens = splitForRedaction(command);
  const redacted = redactArgv(tokens);
  const masked = tokens.map((token, index) =>
    displayTokenNeedsMask(token, redacted[index]),
  );

  // `NAME = value` is an assignment split across whitespace. Mask the
  // neighboring parts too when an unsafe token ends or starts with '=', so a
  // separate value or name token cannot survive next to the hidden operator.
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (typeof token !== 'string' || token.length === 0) continue;
    if (!masked[index]) continue;
    if (token.startsWith('=') && index > 0) masked[index - 1] = true;
    if (token.endsWith('=') && index + 1 < tokens.length) {
      masked[index + 1] = true;
    }
  }

  return tokens
    .map((token, index) => (masked[index] ? REDACTED : redacted[index]))
    .join(' ');
}

function normalizeTargetPids(service) {
  if (!service || !Array.isArray(service.pids) || service.pids.length === 0) {
    return null;
  }
  if (!Number.isSafeInteger(service.rootPid) || service.rootPid <= 0) {
    return null;
  }
  const seen = new Set();
  for (const pid of service.pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    seen.add(pid);
  }
  if (!seen.has(service.rootPid)) return null;
  const pids = [...seen];
  if (pids[0] !== service.rootPid) return null;
  return pids;
}

function normalizeTargetPorts(service) {
  if (!service || !Array.isArray(service.ports) || service.ports.length === 0) {
    return null;
  }
  const seen = new Set();
  for (const port of service.ports) {
    if (!isValidPort(port)) return null;
    seen.add(port);
  }
  return [...seen];
}

function pidsStillPresent(beforeByPid, afterByPid, pids) {
  const remaining = [];
  for (const pid of pids) {
    const after = afterByPid.get(pid);
    if (!after) continue;
    const before = beforeByPid.get(pid);
    const beforeStart =
      before && typeof before.startedAt === 'number' && Number.isFinite(before.startedAt)
        ? before.startedAt
        : null;
    const afterStart =
      typeof after.startedAt === 'number' && Number.isFinite(after.startedAt)
        ? after.startedAt
        : null;
    // Same pid with a different recorded start identity is a recycled pid, not
    // the process that was stopped. Missing identity is never proof of exit.
    if (beforeStart !== null && afterStart !== null && beforeStart !== afterStart) {
      continue;
    }
    remaining.push(pid);
  }
  return remaining;
}

function portsStillListening(ports, listeners) {
  const wanted = new Set(ports);
  const found = new Set();
  for (const entry of Array.isArray(listeners) ? listeners : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (!Number.isSafeInteger(entry.port) || !wanted.has(entry.port)) continue;
    found.add(entry.port);
  }
  return found.size > 0;
}

function compareRecentRecipes(a, b) {
  if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/**
 * Create the single serialized service controller.
 *
 * @param {object} [deps]
 * @param {{scan:Function}} deps.scanner macOS scanner adapter.
 * @param {{load:Function,list:Function,upsert:Function,remove:Function}} deps.store
 *   Recipe store (one instance per controller).
 * @param {object} [deps.config] Normalized by Task 7; missing fields get safe
 *   defaults here too.
 * @param {() => number} [deps.now]
 * @param {(cwd:string) => Promise<{name?:string,framework?:string|null}>} [deps.projectInfo]
 * @param {{terminatePids:Function}} [deps.processControl]
 * @param {{currentPid?:number,dshPorts?:number[],dshDirs?:string[],uid?:number}} [deps.runtime]
 * @param {(port:number) => Promise<boolean>} [deps.isPortFree] Loopback probe
 *   used only together with the fresh scan's blocked port set.
 * @param {Function} [deps.spawn] node:child_process.spawn-compatible spawner.
 *   Injected in tests; always called with an argv array and shell:false.
 * @param {(ms:number) => Promise<void>|void} [deps.sleep] Readiness delay
 *   paired with now(); injected in tests with a fake clock.
 * @param {{warn?:Function}} [deps.logger]
 */
export function createController({
  scanner,
  store,
  config: rawConfig,
  now = Date.now,
  projectInfo = readProjectInfo,
  processControl = createProcessControl(),
  runtime = {},
  isPortFree = defaultIsPortFree,
  spawn = nodeSpawn,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
} = {}) {
  const config = normalizeConfig(rawConfig);
  const runtimeContext =
    runtime && typeof runtime === 'object' ? { ...runtime } : {};
  const dshDirectories = normalizeAbsoluteList(runtimeContext.dshDirs);
  const protectedCwdDirectories = normalizeAbsoluteList(config.protectedCwds);
  const probePort = typeof isPortFree === 'function' ? isPortFree : defaultIsPortFree;
  const spawnChild = typeof spawn === 'function' ? spawn : nodeSpawn;
  const sleepFn = typeof sleep === 'function' ? sleep : (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  function waitFor(ms) {
    // Promise-style sleep(ms) is the primary contract; callback-style
    // sleep(callback, ms) (process-control convention) is accepted too.
    if (sleepFn.length >= 2) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const fail = (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        try {
          const result = sleepFn(finish, ms);
          if (result && typeof result.then === 'function') {
            result.then(finish, fail);
          }
        } catch (error) {
          fail(error);
        }
      });
    }
    try {
      const result = sleepFn(ms);
      return result && typeof result.then === 'function'
        ? result
        : Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function waitForStart(ms, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve({ aborted: true });
        return;
      }
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => finish({ aborted: true });
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(waitFor(ms)).then(
        () => finish({ aborted: false }),
        (error) => finish({ error }),
      );
    });
  }

  const projectInfoCache = new Map();
  let lastStoreWarningKey = null;
  // One live record per recipe. Records leave these maps on child exit,
  // verified cancel/stop, or dispose; recipes themselves stay in the store.
  const managedByRecipe = new Map();
  const managedByPid = new Map();
  let activeStart = null;
  let shutdownRequested = false;

  let queue = Promise.resolve();
  function enqueue(task) {
    const run = queue.then(task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function currentTime() {
    try {
      const value = Number(now());
      if (Number.isFinite(value)) return value;
    } catch {
      // Fall through to the wall clock; a broken injected clock must not crash.
    }
    return Date.now();
  }

  function noteStoreWarning(warning) {
    const key = `${warning.code}\u0000${warning.message}`;
    if (key === lastStoreWarningKey) return;
    lastStoreWarningKey = key;
    try {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[port-master] ${warning.code}: ${warning.message}`);
      }
    } catch {
      // Logging must never break a snapshot.
    }
  }

  async function getProjectInfo(cwd) {
    if (projectInfoCache.has(cwd)) return projectInfoCache.get(cwd);
    let info = { name: '', framework: null };
    try {
      if (typeof projectInfo === 'function') {
        const raw = await projectInfo(cwd);
        if (raw && typeof raw === 'object') {
          const name = typeof raw.name === 'string' ? raw.name : '';
          const framework =
            typeof raw.framework === 'string' && raw.framework.trim().length > 0
              ? raw.framework.trim()
              : null;
          info = { name, framework };
        }
        // Cache successes (including "no manifest"). A thrown lookup is not
        // cached so a transient failure can recover on a later scan.
        projectInfoCache.set(cwd, info);
      }
    } catch {
      info = { name: '', framework: null };
    }
    return info;
  }

  async function resolveProjectInfos(listeners, byPid, cwds) {
    const relevantPids = new Set();
    for (const entry of listeners) {
      if (!entry || typeof entry !== 'object') continue;
      let cursor = entry.pid;
      const seen = new Set();
      while (
        Number.isSafeInteger(cursor) &&
        cursor > 0 &&
        !seen.has(cursor)
      ) {
        seen.add(cursor);
        const record = byPid.get(cursor);
        if (!record) break;
        relevantPids.add(cursor);
        cursor = record.ppid;
      }
    }

    const needed = new Set();
    for (const pid of relevantPids) {
      const normalized = normalizeAbsolutePath(cwds.get(pid));
      if (!normalized || !isPlausibleProjectPath(normalized)) continue;
      if (dshDirectories.some((dir) => isWithin(normalized, dir))) continue;
      if (protectedCwdDirectories.some((dir) => isWithin(normalized, dir))) {
        continue;
      }
      needed.add(normalized);
    }

    const infos = new Map();
    if (needed.size === 0) return infos;
    const entries = await Promise.all(
      [...needed].map(async (cwd) => [cwd, await getProjectInfo(cwd)]),
    );
    for (const [cwd, info] of entries) infos.set(cwd, info);
    return infos;
  }

  // Internal, unlocked snapshot of the current classification. Public methods
  // call this only from inside the queue.
  async function scanState() {
    if (!scanner || typeof scanner.scan !== 'function') {
      throw new ControllerError(
        'scan-failed',
        'Port Master scanner is not available.',
      );
    }
    let raw;
    try {
      raw = await scanner.scan();
    } catch (error) {
      throw normalizeScanError(error);
    }
    const source = raw && typeof raw === 'object' ? raw : {};
    const listeners = Array.isArray(source.listeners) ? source.listeners : [];
    const processes = coerceProcesses(source.processes);
    const cwds = coerceCwds(source.cwds);

    const byPid = new Map();
    for (const record of processes) {
      if (!record || typeof record !== 'object') continue;
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0) continue;
      byPid.set(record.pid, record);
    }

    const projectInfos = await resolveProjectInfos(listeners, byPid, cwds);
    const scannedAt = currentTime();
    let classification;
    try {
      classification = buildServiceSnapshot({
        listeners,
        processes,
        cwds,
        projectInfos,
        runtime: runtimeContext,
        config,
        now: scannedAt,
      });
    } catch (error) {
      throw new ControllerError(
        'scan-failed',
        'Port Master could not classify the local scan results.',
        { cause: error },
      );
    }
    return {
      scannedAt,
      listeners,
      byPid,
      services: classification.services,
      ignored: classification.ignored,
    };
  }

  async function readRecipes() {
    const warnings = [];
    if (
      !store ||
      typeof store.load !== 'function' ||
      typeof store.list !== 'function'
    ) {
      const warning = {
        code: 'recipe-store-unavailable',
        message:
          'Recipe storage is not available, so recent recipes cannot be shown.',
      };
      warnings.push(warning);
      noteStoreWarning(warning);
      return { recipes: [], closed: [], warnings };
    }

    try {
      await store.load();
    } catch (error) {
      const warning = safeStoreError(
        error,
        'recipe-store-unreadable',
        'The saved recipes could not be loaded.',
      );
      warnings.push(warning);
      noteStoreWarning(warning);
      return { recipes: [], closed: [], warnings };
    }

    let listed;
    let listedClosed;
    try {
      listed = store.list();
      listedClosed =
        typeof store.listClosed === 'function' ? store.listClosed() : [];
    } catch (error) {
      const warning = safeStoreError(
        error,
        'recipe-store-unreadable',
        'The saved recipe list could not be read.',
      );
      warnings.push(warning);
      noteStoreWarning(warning);
      return { recipes: [], closed: [], warnings };
    }
    lastStoreWarningKey = null;
    return {
      recipes: Array.isArray(listed) ? listed : [],
      closed: Array.isArray(listedClosed) ? listedClosed : [],
      warnings,
    };
  }

  function detachManaged(record) {
    if (!record) return;
    if (managedByRecipe.get(record.recipeId) === record) {
      managedByRecipe.delete(record.recipeId);
    }
    if (record.pid && managedByPid.get(record.pid) === record) {
      managedByPid.delete(record.pid);
    }
  }

  function appendLog(record, chunk) {
    let text;
    if (typeof chunk === 'string') text = chunk;
    else if (Buffer.isBuffer(chunk)) text = chunk.toString('utf8');
    else if (chunk instanceof Uint8Array) text = Buffer.from(chunk).toString('utf8');
    else if (chunk !== undefined && chunk !== null) text = String(chunk);
    else return;
    // Keep a tiny escape-sequence fringe so a split ANSI sequence can still
    // be stripped; the public tail itself stays within 16 KiB.
    record.rawTail = utf8Tail(
      (record.rawTail ?? '') + text,
      MAX_LOG_TAIL_BYTES + 128,
    );
    record.logTail = utf8Tail(stripAnsi(record.rawTail), MAX_LOG_TAIL_BYTES);
  }

  function maybeResolveStdioDrain(record) {
    if (!(record.closed || (record.stdoutEnded && record.stderrEnded))) return;
    const waiters = record.drainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  function attachOutputStream(record, stream, name) {
    if (!stream || typeof stream.on !== 'function') {
      record[`${name}Ended`] = true;
      return;
    }
    const markEnded = () => {
      if (record[`${name}Ended`]) return;
      record[`${name}Ended`] = true;
      maybeResolveStdioDrain(record);
    };
    stream.on('data', (chunk) => {
      try {
        appendLog(record, chunk);
      } catch {
        // A malformed stream chunk must never break a restart or snapshot.
      }
    });
    stream.on('error', () => {});
    stream.on('end', markEnded);
    stream.on('close', markEnded);
  }

  function waitForStdioDrain(record) {
    if (record.closed || (record.stdoutEnded && record.stderrEnded)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        const index = record.drainWaiters.indexOf(finish);
        if (index !== -1) record.drainWaiters.splice(index, 1);
        resolve();
      };
      record.drainWaiters.push(finish);
      timer = setTimeout(finish, STDIO_DRAIN_GRACE_MS);
    });
  }

  function bindChildEvents(record) {
    const child = record.child;
    if (!child || typeof child.on !== 'function') return;
    const onExit = () => {
      record.exited = true;
      if (!record.retainUntilVerified) detachManaged(record);
    };
    const onClose = () => {
      record.closed = true;
      record.exited = true;
      maybeResolveStdioDrain(record);
      if (!record.retainUntilVerified) detachManaged(record);
    };
    const onError = () => {
      record.error = true;
      record.exited = true;
      maybeResolveStdioDrain(record);
      if (!record.retainUntilVerified) detachManaged(record);
    };
    child.on('exit', onExit);
    child.on('close', onClose);
    child.on('error', onError);
  }

  function trackOwnedTree(record, state) {
    if (!(record.knownTree instanceof Map)) record.knownTree = new Map();
    if (!(record.knownPorts instanceof Set)) record.knownPorts = new Set();
    const known = record.knownTree;
    const pids = new Set();
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return pids;
    if (
      !known.has(record.pid)
    ) {
      known.set(record.pid, null);
    }
    if (!state || !(state.byPid instanceof Map)) return pids;
    const byPid = state.byPid;

    // Only processes whose start identity matches a previously observed
    // managed process may be adopted. The active root may bind its identity
    // once; an exited/retained root may never claim a recycled PID.
    for (const [pid, startedAt] of [...known]) {
      const processRecord = byPid.get(pid);
      if (!processRecord) continue;
      if (startedAt === null || startedAt === undefined) {
        if (
          pid === record.pid &&
          !record.exited &&
          !record.error &&
          Number.isFinite(processRecord.startedAt)
        ) {
          known.set(pid, processRecord.startedAt);
          pids.add(pid);
        }
        continue;
      }
      if (
        Number.isFinite(processRecord.startedAt) &&
        processRecord.startedAt === startedAt
      ) {
        pids.add(pid);
      }
    }

    // Walk descendants only from identity-verified managed processes. A
    // newly discovered child caches the identity it had under that verified
    // parent; a known PID with a different start time is a recycled stranger
    // and is neither added nor traversed.
    let changed = true;
    while (changed) {
      changed = false;
      for (const processRecord of byPid.values()) {
        if (!processRecord) continue;
        const pid = processRecord.pid;
        if (!Number.isSafeInteger(pid) || pid <= 0 || pids.has(pid)) continue;
        if (!pids.has(processRecord.ppid)) continue;
        if (known.has(pid)) continue;
        if (!Number.isFinite(processRecord.startedAt)) continue;
        known.set(pid, processRecord.startedAt);
        pids.add(pid);
        changed = true;
      }
    }
    // Cache listener ports observed on identity-verified members so a later
    // verification scan can still check the service's owned ports when the
    // pre-kill scan was unavailable.
    for (const entry of Array.isArray(state.listeners) ? state.listeners : []) {
      if (!entry || typeof entry !== 'object') continue;
      if (!Number.isSafeInteger(entry.pid) || !pids.has(entry.pid)) continue;
      if (!isValidPort(entry.port)) continue;
      record.knownPorts.add(entry.port);
    }
    return pids;
  }

  function trackedPidsForRecord(record, state) {
    return new Set(trackOwnedTree(record, state));
  }

  // Ports a managed record owns once observed or requested: listener ports
  // seen on its identity-verified tree, its actual ready port, and the port
  // its launch explicitly requested. A retained record whose root exited must
  // stay attached while one of these ports is still held, otherwise snapshot
  // reconciliation would drop the record and re-expose its hidden recipe.
  function knownRecordPorts(record) {
    const ports = new Set();
    if (!record || typeof record !== 'object') return ports;
    if (record.knownPorts instanceof Set) {
      for (const port of record.knownPorts) {
        if (isValidPort(port)) ports.add(port);
      }
    }
    if (isValidPort(record.actualPort)) ports.add(record.actualPort);
    if (record.launch && isValidPort(record.launch.requestedPort)) {
      ports.add(record.launch.requestedPort);
    }
    return ports;
  }

  function knownOwnedPortStillHeld(record, state) {
    if (!state || !Array.isArray(state.listeners)) return true;
    const ports = knownRecordPorts(record);
    if (ports.size === 0) return false;
    for (const entry of state.listeners) {
      if (!entry || typeof entry !== 'object') continue;
      if (!isValidPort(entry.port) || !ports.has(entry.port)) continue;
      return true;
    }
    return false;
  }

  function recordTreeHasLivePid(record, state) {
    if (!state || !(state.byPid instanceof Map)) return true;
    const tracked = trackedPidsForRecord(record, state);
    for (const pid of tracked) {
      const processRecord = state.byPid.get(pid);
      if (!processRecord) continue;
      const startedAt = record.knownTree?.get(pid);
      if (
        startedAt !== null &&
        startedAt !== undefined &&
        Number.isFinite(processRecord.startedAt) &&
        processRecord.startedAt !== startedAt
      ) {
        continue;
      }
      return true;
    }
    for (const entry of Array.isArray(state.listeners) ? state.listeners : []) {
      if (entry && tracked.has(entry.pid)) return true;
    }
    return false;
  }

  function findOwnedListenerPort(record, state) {
    const tree = trackedPidsForRecord(record, state);
    const ports = new Set();
    for (const entry of Array.isArray(state.listeners) ? state.listeners : []) {
      if (!entry || typeof entry !== 'object') continue;
      if (!Number.isSafeInteger(entry.pid) || !tree.has(entry.pid)) continue;
      if (!isValidPort(entry.port)) continue;
      ports.add(entry.port);
    }
    if (ports.size === 0) return null;
    const requested = record.launch ? record.launch.requestedPort : null;
    if (isValidPort(requested) && ports.has(requested)) return requested;
    return Math.min(...ports);
  }

  function managedRecordForService(service, state) {
    if (!service || !Array.isArray(service.pids)) return null;
    for (const record of managedByRecipe.values()) {
      const tree = trackedPidsForRecord(record, state);
      for (const pid of service.pids) {
        if (tree.has(pid)) return record;
      }
    }
    return null;
  }

  function reconcileManaged(state) {
    const promoted = [];
    for (const record of [...managedByRecipe.values()]) {
      if (record.exited || record.error) {
        if (!record.retainUntilVerified) {
          detachManaged(record);
          continue;
        }
        trackOwnedTree(record, state);
        if (
          !recordTreeHasLivePid(record, state) &&
          !knownOwnedPortStillHeld(record, state)
        ) {
          record.retainUntilVerified = false;
          detachManaged(record);
        }
        continue;
      }
      if (record.stage !== 'starting') continue;
      const port = findOwnedListenerPort(record, state);
      if (port === null) continue;
      record.stage = 'ready';
      record.actualPort = port;
      record.readyAt = currentTime();
      promoted.push(record);
    }
    return promoted;
  }

  // Update the in-memory recipe and persist it. `saved` keeps the historical
  // boolean semantics (true only after the store accepted the write); a
  // nonfatal `warning` describes why persistence did not happen so a restart
  // that already succeeded can tell the user the saved method is now stale.
  async function updateRecipeAfterLaunch(record, actualPort, at) {
    if (!record || !record.recipe || typeof record.recipe !== 'object') {
      return { saved: false, warning: null };
    }
    const updated = {
      ...record.recipe,
      argv: record.recipe.argv.slice(),
      port: actualPort,
      lastUsedAt: at,
    };
    record.recipe = updated;
    if (!store || typeof store.upsert !== 'function') {
      return {
        saved: false,
        warning: {
          code: 'recipe-store-unavailable',
          message:
            'The service started, but recipe storage is unavailable, so the new launch method and port could not be saved.',
        },
      };
    }
    try {
      await store.upsert(cloneRecipe(updated));
      return { saved: true, warning: null };
    } catch (error) {
      return {
        saved: false,
        warning: safeStoreError(
          error,
          'recipe-store-write-failed',
          'The service started, but the saved launch method and port could not be updated.',
        ),
      };
    }
  }

  function collectBlockedPorts(state) {
    const blocked = new Set();
    for (const entry of Array.isArray(state.listeners) ? state.listeners : []) {
      if (entry && isValidPort(entry.port)) blocked.add(entry.port);
    }
    for (const port of config.protectedPorts) {
      if (isValidPort(port)) blocked.add(port);
    }
    for (const port of Array.isArray(runtimeContext.dshPorts) ? runtimeContext.dshPorts : []) {
      if (isValidPort(port)) blocked.add(port);
    }
    // Ports below 1024 are always protected by classification.
    for (let port = 1; port < 1024; port += 1) blocked.add(port);
    return blocked;
  }

  function allCandidatesBlocked(originalPort, blocked) {
    const span =
      Number.isFinite(config.portSearchSpan) && config.portSearchSpan >= 0
        ? Math.floor(config.portSearchSpan)
        : 0;
    const last = Math.min(65535, originalPort + span);
    for (let candidate = originalPort; candidate <= last; candidate += 1) {
      if (!blocked.has(candidate)) return false;
    }
    return true;
  }

  async function checkCwdAvailable(cwd) {
    try {
      const info = await fsStat(cwd);
      if (!info.isDirectory()) return 'cwd-missing';
    } catch (error) {
      const code = error && error.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'cwd-missing';
      return 'cwd-unreadable';
    }
    try {
      await fsAccess(cwd, fsConstants.R_OK | fsConstants.X_OK);
      return null;
    } catch {
      return 'cwd-unreadable';
    }
  }

  async function checkExecutableAvailable(command, cwd, pathValue) {
    const candidates = [];
    if (command.includes('/')) {
      candidates.push(path.resolve(cwd, command));
    } else {
      const searchPath =
        typeof pathValue === 'string' && pathValue.length > 0
          ? pathValue
          : process.env.PATH ?? '';
      for (const directory of searchPath.split(path.delimiter)) {
        if (!directory) continue;
        candidates.push(path.join(directory, command));
      }
    }
    for (const candidate of candidates) {
      try {
        const info = await fsStat(candidate);
        if (!info.isFile()) continue;
        await fsAccess(candidate, fsConstants.X_OK);
        return null;
      } catch {
        // Try the next PATH entry.
      }
    }
    return 'executable-missing';
  }

  async function recipeRestartability(recipe, state) {
    const shape = validateRecipeShape(recipe);
    if (!shape.ok) return { canRestart: false, reason: shape.reason };
    const cwdIssue = await checkCwdAvailable(recipe.cwd);
    if (cwdIssue) return { canRestart: false, reason: cwdIssue };
    const executableIssue = await checkExecutableAvailable(
      recipe.argv[0],
      recipe.cwd,
      process.env.PATH,
    );
    if (executableIssue) return { canRestart: false, reason: executableIssue };
    const blocked = collectBlockedPorts(state);
    if (allCandidatesBlocked(recipe.port, blocked)) {
      return { canRestart: false, reason: 'no-port-available' };
    }
    return { canRestart: true, reason: null };
  }

  function activeRecipeIds(state) {
    const active = new Set();
    // A managed recipe is active from spawn through ready and stays hidden
    // from recents until its child exits or is stopped.
    for (const recipeId of managedByRecipe.keys()) active.add(recipeId);
    for (const service of state.services) {
      // Managed services are matched by their Port Master-owned process tree.
      if (managedRecordForService(service, state)) continue;
      // External services are matched by re-inferring their launch identity.
      const inferred = inferRecipeFromService(
        service,
        state.byPid.get(service.rootPid),
        { now: state.scannedAt },
      );
      if (inferred.ok) active.add(inferred.recipe.id);
    }
    return active;
  }

  function toPublicService(service, managedRecord) {
    return {
      targetId: service.targetId,
      projectName: service.projectName,
      url: service.url,
      ports: [...service.ports],
      memoryMb: Math.max(0, Math.round((Number(service.memoryKb) || 0) / 1024)),
      startedAt: service.startedAt,
      framework: service.framework,
      source: managedRecord ? 'managed' : 'external',
      detail: {
        cwd: service.cwd,
        command: redactCommand(service.command),
      },
    };
  }

  function toRecent(recipe, restartability) {
    const availability = restartability ?? { canRestart: true, reason: null };
    return {
      recipeId: recipe.id,
      projectName: projectNameForRecipe(recipe),
      url: `http://localhost:${recipe.port}`,
      port: recipe.port,
      lastUsedAt: recipe.lastUsedAt,
      canRestart: availability.canRestart,
      reason: availability.reason,
    };
  }

  function closedProjectLabel(value) {
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : UNNAMED_PROJECT;
  }

  function closedActiveKey(projectName, port) {
    return `${closedProjectLabel(projectName)}\u0000${port}`;
  }

  // One stable history row per project name and port, so stopping the same
  // un-restartable service again refreshes its entry instead of duplicating it.
  function closedHistoryId(projectName, port) {
    const digest = createHash('sha256')
      .update(JSON.stringify([closedProjectLabel(projectName), port]))
      .digest('hex')
      .slice(0, 24);
    return `closed-${digest}`;
  }

  // A history entry for a confirmed stop without a usable start method. It is
  // display-only: restart is always disabled and the reason is the tooltip.
  function toClosedRecent(record) {
    return {
      recipeId: record.id,
      projectName: closedProjectLabel(record.projectName),
      url: record.url,
      port: record.port,
      lastUsedAt: record.lastUsedAt,
      canRestart: false,
      reason: normalizeRestartReason(record.reason),
      hasRecipe: false,
    };
  }

  // Assemble the public snapshot from an already-fresh classification. Store
  // failures become warnings; they never hide the scan.
  async function buildPublicSnapshot(state) {
    const promoted = reconcileManaged(state);
    for (const record of promoted) {
      await updateRecipeAfterLaunch(record, record.actualPort, currentTime());
    }
    const { recipes, closed = [], warnings } = await readRecipes();
    const active = activeRecipeIds(state);
    const activeClosed = new Set();
    for (const service of state.services) {
      const primary = isValidPort(service.primaryPort)
        ? service.primaryPort
        : Array.isArray(service.ports)
          ? service.ports.find(isValidPort)
          : undefined;
      if (isValidPort(primary)) {
        activeClosed.add(closedActiveKey(service.projectName, primary));
      }
    }
    // A restartable saved method wins over closed-only history for the same
    // service, so an older display-only row can never shadow Restart.
    for (const recipe of recipes) {
      if (
        recipe &&
        typeof recipe === 'object' &&
        typeof recipe.id === 'string' &&
        recipe.id.length > 0 &&
        isValidPort(recipe.port)
      ) {
        activeClosed.add(
          closedActiveKey(projectNameForRecipe(recipe), recipe.port),
        );
      }
    }
    const candidates = [];
    for (const recipe of recipes) {
      if (
        !recipe ||
        typeof recipe !== 'object' ||
        typeof recipe.id !== 'string' ||
        recipe.id.length === 0 ||
        !isValidPort(recipe.port) ||
        typeof recipe.lastUsedAt !== 'number' ||
        !Number.isFinite(recipe.lastUsedAt)
      ) {
        continue;
      }
      candidates.push({
        kind: 'recipe',
        recipe,
        time: recipe.lastUsedAt,
        created:
          typeof recipe.createdAt === 'number' && Number.isFinite(recipe.createdAt)
            ? recipe.createdAt
            : recipe.lastUsedAt,
        id: recipe.id,
      });
    }
    for (const record of closed) {
      if (
        !record ||
        typeof record !== 'object' ||
        typeof record.id !== 'string' ||
        record.id.length === 0 ||
        typeof record.projectName !== 'string' ||
        record.projectName.trim().length === 0 ||
        typeof record.url !== 'string' ||
        record.url.length === 0 ||
        !isValidPort(record.port) ||
        !RESTART_REASONS.has(record.reason) ||
        typeof record.lastUsedAt !== 'number' ||
        !Number.isFinite(record.lastUsedAt)
      ) {
        continue;
      }
      candidates.push({
        kind: 'closed',
        record,
        time: record.lastUsedAt,
        created: record.lastUsedAt,
        id: record.id,
      });
    }
    candidates.sort((a, b) => {
      if (b.time !== a.time) return b.time - a.time;
      if (b.created !== a.created) return b.created - a.created;
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });
    const recent = [];
    for (const candidate of candidates) {
      if (recent.length >= config.recentLimit) break;
      if (candidate.kind === 'closed') {
        if (
          activeClosed.has(
            closedActiveKey(candidate.record.projectName, candidate.record.port),
          )
        ) {
          continue;
        }
        recent.push(toClosedRecent(candidate.record));
        continue;
      }
      const recipe = candidate.recipe;
      if (active.has(recipe.id)) continue;
      let restartability;
      try {
        restartability = await recipeRestartability(recipe, state);
      } catch {
        restartability = { canRestart: false, reason: 'recipe-unavailable' };
      }
      recent.push(toRecent(recipe, restartability));
    }

    const starting = [];
    for (const record of managedByRecipe.values()) {
      if (record.exited || record.error || record.stage !== 'starting') continue;
      starting.push({
        recipeId: record.recipeId,
        pid: record.pid,
        projectName: projectNameForRecipe(record.recipe),
        startedAt: record.startedAt,
        logTail: record.logTail,
      });
    }

    return {
      scannedAt: state.scannedAt,
      services: state.services.map((service) =>
        toPublicService(service, managedRecordForService(service, state)),
      ),
      recent,
      starting,
      ignoredCount: state.ignored.length,
      warnings,
    };
  }

  async function bestEffortPublicSnapshot() {
    try {
      const state = await scanState();
      return await buildPublicSnapshot(state);
    } catch {
      return null;
    }
  }

  async function getSnapshotUnlocked() {
    const state = await scanState();
    return buildPublicSnapshot(state);
  }

  async function checkPortUnlocked(port) {
    if (!isValidPort(port)) {
      throw new ControllerError(
        'invalid-port',
        'Port must be an integer between 1 and 65535.',
      );
    }
    const state = await scanState();
    const service = state.services.find((entry) =>
      entry.ports.includes(port),
    );
    if (service) {
      return {
        port,
        inUse: true,
        kind: 'candidate',
        service: {
          projectName: service.projectName,
          url: service.url,
          actionable: true,
        },
      };
    }
    const occupants = state.ignored.filter((entry) => entry.port === port);
    if (occupants.length > 0) {
      const protectedEntry = occupants.find(
        (entry) => entry.kind === 'protected',
      );
      const entry = protectedEntry ?? occupants[0];
      const kind = protectedEntry ? 'protected' : 'other';
      return {
        port,
        inUse: true,
        kind,
        reason:
          CHECK_PORT_REASONS.get(entry.reason) ??
          (kind === 'protected'
            ? 'This port is in use by a protected local process.'
            : 'This port is in use by another local process.'),
      };
    }
    return {
      port,
      inUse: false,
      kind: 'free',
      reason: 'No local TCP listener is using this port.',
    };
  }

  function captureRecipeBeforeStop(service, state, at, managedRecord) {
    // A managed service keeps the exact recipe that launched it; do not
    // re-infer argv from a command line that may contain sensitive details.
    if (managedRecord && managedRecord.recipe) {
      return { ok: true, recipe: cloneRecipe(managedRecord.recipe) };
    }
    const inferred = inferRecipeFromService(
      service,
      state.byPid.get(service.rootPid),
      { now: at },
    );
    if (inferred.ok) return { ok: true, recipe: inferred.recipe };
    return {
      ok: false,
      reason: normalizeRestartReason(inferred.reason),
    };
  }

  async function stopServiceUnlocked(input) {
    const request = input && typeof input === 'object' ? input : {};
    const { targetId } = request;
    if (typeof targetId !== 'string' || targetId.length === 0) {
      return {
        ok: false,
        code: 'invalid-target',
        message: 'A service target id is required.',
      };
    }
    const force = request.force === true;

    let state;
    try {
      state = await scanState();
    } catch (error) {
      return {
        ok: false,
        ...publicError(
          error,
          'scan-failed',
          'Port Master could not scan local services.',
        ),
      };
    }

    const service = state.services.find((entry) => entry.targetId === targetId);
    if (!service) {
      return {
        ok: false,
        code: 'stale',
        message:
          'This service is no longer running as observed. Refresh and try again.',
        snapshot: await buildPublicSnapshot(state),
      };
    }

    // The fresh classified candidate is the complete allow-list. Validate it
    // defensively before any pid can reach the process-control primitive.
    const pids = normalizeTargetPids(service);
    const ports = normalizeTargetPorts(service);
    if (!pids || !ports) {
      return {
        ok: false,
        code: 'stale',
        message:
          'This service target could not be validated. Refresh and try again.',
        snapshot: await buildPublicSnapshot(state),
      };
    }

    // Recipe candidate is computed before the first signal. It stays only in
    // memory until a fresh scan proves the target gone.
    const managedRecord = managedRecordForService(service, state);
    // A classified service can start below the DSH-spawned root when that
    // root is a classification boundary. Managed stop therefore expands the
    // signal and verification set to the whole owned process tree.
    const managedTreePids = managedRecord
      ? collectManagedPids([managedRecord], state)
      : [];
    const terminationPids = managedRecord
      ? [...new Set([...pids, ...managedTreePids])].sort((a, b) => a - b)
      : pids;
    const terminationPorts = managedRecord
      ? [
          ...new Set([
            ...ports,
            ...managedListenerPorts([managedRecord], state),
          ]),
        ]
      : ports;
    const recipeCandidate = captureRecipeBeforeStop(
      service,
      state,
      currentTime(),
      managedRecord,
    );
    if (managedRecord) managedRecord.retainUntilVerified = true;

    let termination;
    try {
      if (!processControl || typeof processControl.terminatePids !== 'function') {
        throw new TypeError('process control is not available');
      }
      termination = await processControl.terminatePids(terminationPids, {
        force,
        graceMs: config.stopGraceMs,
      });
    } catch {
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'stop-failed',
        message: 'Port Master could not stop the service.',
        ...(snapshot ? { snapshot } : {}),
      };
    }

    const terminationConfirmed =
      Boolean(termination) &&
      termination.exited === true &&
      (!Array.isArray(termination.remaining) ||
        termination.remaining.length === 0);
    if (!terminationConfirmed) {
      const snapshot = await bestEffortPublicSnapshot();
      const response = {
        ok: false,
        code: 'still-running',
        message: force
          ? 'The service is still running after a force stop.'
          : 'The service did not stop within the grace period.',
        ...(snapshot ? { snapshot } : {}),
      };
      if (!force) response.canForce = true;
      return response;
    }

    // Never trust the termination boolean alone: a fresh scan must prove every
    // old target process is gone and every old port is no longer listening.
    let after;
    try {
      after = await scanState();
    } catch {
      return {
        ok: false,
        code: 'stop-unconfirmed',
        message: 'The stop could not be verified with a fresh scan.',
      };
    }

    const remainingPids = pidsStillPresent(
      state.byPid,
      after.byPid,
      terminationPids,
    );
    const portStillHeld = portsStillListening(
      terminationPorts,
      after.listeners,
    );
    if (remainingPids.length > 0 || portStillHeld) {
      const snapshot = await buildPublicSnapshot(after);
      if (remainingPids.length > 0) {
        return {
          ok: false,
          code: 'still-running',
          message: 'The service is still running after the stop request.',
          ...(!force ? { canForce: true } : {}),
          snapshot,
        };
      }
      return {
        ok: false,
        code: 'still-running',
        message:
          'The service stopped, but an old port is still in use, so the stop could not be confirmed.',
        snapshot,
      };
    }

    // The fresh scan proved the managed tree is gone, so the recipe becomes
    // a recent entry again (or is upserted below if saving later fails).
    if (managedRecord) {
      markManagedGone([managedRecord]);
    }

    // Verified stop. Persist the recipe now; a store failure never turns a
    // confirmed stop into a failed stop, but it is reported honestly.
    let restartSaved = false;
    let closedSaved = false;
    let closedId;
    let recipeId;
    let restartUnavailableReason;
    let saveError;
    let message;
    let closedError;

    async function recordClosedHistory(reason) {
      if (
        !store ||
        typeof store.recordClosed !== 'function' ||
        typeof store.listClosed !== 'function'
      ) {
        return {
          saved: false,
          message:
            'The service was stopped, but its recent history entry could not be saved.',
          error: {
            code: 'recipe-store-unavailable',
            message: 'Recipe storage is not available.',
          },
        };
      }
      const primaryPort = isValidPort(service.primaryPort)
        ? service.primaryPort
        : Array.isArray(service.ports)
          ? service.ports.find(isValidPort)
          : undefined;
      try {
        const recorded = await store.recordClosed({
          id: closedHistoryId(service.projectName, primaryPort),
          projectName: closedProjectLabel(service.projectName),
          url:
            typeof service.url === 'string' && service.url.length > 0
              ? service.url
              : `http://localhost:${primaryPort}`,
          port: primaryPort,
          reason,
          lastUsedAt: currentTime(),
        });
        let retained = false;
        try {
          const listed = store.listClosed();
          retained =
            Array.isArray(listed) &&
            listed.some(
              (entry) => entry && recorded && entry.id === recorded.id,
            );
        } catch {
          retained = false;
        }
        if (retained) return { saved: true, id: recorded.id };
        return {
          saved: false,
          message:
            'The service was stopped, but its recent history entry was not kept.',
          error: {
            code: 'recipe-store-not-retained',
            message: 'The recent history entry was not kept.',
          },
        };
      } catch (error) {
        return {
          saved: false,
          message:
            'The service was stopped, but its recent history entry could not be saved.',
          error: safeStoreError(
            error,
            'recipe-store-write-failed',
            'The recent history entry could not be saved.',
          ),
        };
      }
    }

    let recordClosedReason = null;
    if (!recipeCandidate.ok) {
      restartUnavailableReason = recipeCandidate.reason;
      recordClosedReason = restartUnavailableReason;
    } else if (
      !store ||
      typeof store.upsert !== 'function' ||
      typeof store.list !== 'function'
    ) {
      restartUnavailableReason = 'recipe-store-unavailable';
      message =
        'The service was stopped, but recipe storage is unavailable, so restart was not saved.';
      saveError = {
        code: 'recipe-store-unavailable',
        message: 'Recipe storage is not available.',
      };
      recordClosedReason = restartUnavailableReason;
    } else {
      const recipe = recipeCandidate.recipe;
      try {
        await store.upsert(recipe);
        let retained = false;
        try {
          const listed = store.list();
          retained =
            Array.isArray(listed) &&
            listed.some((entry) => entry && entry.id === recipe.id);
        } catch {
          retained = false;
        }
        if (retained) {
          restartSaved = true;
          recipeId = recipe.id;
        } else {
          restartUnavailableReason = 'recipe-store-not-retained';
          message =
            'The service was stopped, but its restart recipe was not kept among the recent recipes.';
          saveError = {
            code: 'recipe-store-not-retained',
            message: 'The saved recipe was not kept among the recent recipes.',
          };
          recordClosedReason = restartUnavailableReason;
        }
      } catch (error) {
        saveError = safeStoreError(
          error,
          'recipe-store-write-failed',
          'The restart recipe could not be saved.',
        );
        restartUnavailableReason = 'recipe-store-save-failed';
        message =
          'The service was stopped, but its restart recipe could not be saved.';
        recordClosedReason = restartUnavailableReason;
      }
    }

    if (!restartSaved) {
      // The stop is already verified. Even when no restartable recipe was
      // retained, try to keep a safe display-only history entry so the service
      // remains visible in Recently closed with Restart disabled and a reason.
      const history = await recordClosedHistory(recordClosedReason);
      if (history.saved) {
        closedSaved = true;
        closedId = history.id;
      } else {
        closedError = history.error;
        if (saveError) {
          message =
            'The service was stopped, but neither its restart recipe nor its recent history could be saved.';
        } else {
          message = history.message;
        }
      }
    }

    const snapshot = await buildPublicSnapshot(after);
    if (restartSaved) {
      return { ok: true, restartSaved: true, recipeId, snapshot };
    }
    if (closedSaved) {
      return {
        ok: true,
        restartSaved: false,
        closedSaved: true,
        closedId,
        restartUnavailableReason,
        snapshot,
      };
    }
    return {
      ok: true,
      restartSaved: false,
      restartUnavailableReason,
      ...(message ? { message } : {}),
      ...(saveError || closedError
        ? { saveError: saveError || closedError }
        : {}),
      snapshot,
    };
  }

  async function forgetRecipeUnlocked(input) {
    const request = input && typeof input === 'object' ? input : {};
    const { recipeId } = request;
    if (typeof recipeId !== 'string' || recipeId.length === 0) {
      return {
        ok: false,
        code: 'invalid-recipe-id',
        message: 'A recipe id is required.',
      };
    }
    if (!store || typeof store.remove !== 'function') {
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'recipe-store-unavailable',
        message: 'Recipe storage is not available.',
        ...(snapshot ? { snapshot } : {}),
      };
    }

    let removed;
    try {
      removed = await store.remove(recipeId);
    } catch (error) {
      const info = safeStoreError(
        error,
        'recipe-store-write-failed',
        'The saved recipe could not be removed.',
      );
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        ...info,
        ...(snapshot ? { snapshot } : {}),
      };
    }

    const snapshot = await bestEffortPublicSnapshot();
    if (!removed) {
      return {
        ok: false,
        code: 'recipe-not-found',
        message: 'That saved recipe was not found.',
        ...(snapshot ? { snapshot } : {}),
      };
    }
    return { ok: true, ...(snapshot ? { snapshot } : {}) };
  }

  function controlConfirmed(result) {
    return (
      Boolean(result) &&
      result.exited === true &&
      (!Array.isArray(result.remaining) || result.remaining.length === 0)
    );
  }

  function remainingFromControl(result, fallback) {
    const raw = Array.isArray(result && result.remaining)
      ? result.remaining.filter(
          (pid) => Number.isSafeInteger(pid) && fallback.includes(pid),
        )
      : [];
    if (raw.length > 0) return [...new Set(raw)];
    if (result && result.exited === true) return [];
    return fallback.slice();
  }

  function collectManagedPids(records, state) {
    const pids = new Set();
    for (const record of records) {
      for (const pid of trackedPidsForRecord(record, state)) {
        if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
      }
    }
    return [...pids].sort((a, b) => a - b);
  }

  function managedListenerPorts(records, state) {
    if (!state) return [];
    const pids = new Set(collectManagedPids(records, state));
    const ports = new Set();
    for (const entry of Array.isArray(state.listeners) ? state.listeners : []) {
      if (!entry || !Number.isSafeInteger(entry.pid) || !pids.has(entry.pid)) {
        continue;
      }
      if (isValidPort(entry.port)) ports.add(entry.port);
    }
    return [...ports];
  }

  // The direct child we spawned is the only PID whose identity stays proven
  // without a fresh scan: Node keeps the PID reserved while the handle is
  // live, and the exit/close/error events mark it gone. Descendants from an
  // older scan (record.knownTree) may have exited and been recycled since, so
  // they are never signalled from stale data.
  function liveManagedChildPid(record) {
    if (!record || typeof record !== 'object') return null;
    if (record.exited || record.error || record.closed) return null;
    const child = record.child;
    if (!child || typeof child !== 'object') return null;
    const pid = Number(child.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    if (record.pid !== null && record.pid !== pid) return null;
    if (child.exitCode !== null && child.exitCode !== undefined) return null;
    if (child.signalCode !== null && child.signalCode !== undefined) return null;
    return pid;
  }

  function fallbackManagedPids(records) {
    const pids = new Set();
    for (const record of records) {
      const pid = liveManagedChildPid(record);
      if (pid !== null) pids.add(pid);
    }
    return [...pids].sort((a, b) => a - b);
  }

  // Force escalation without a fresh scan may target only PIDs whose identity
  // is still proven by a live direct child handle. A numeric PID reported
  // still alive after the grace period may already be a recycled stranger, so
  // it must be dropped when the child handle has exited.
  function fallbackForcePids(records, remaining) {
    const wanted = new Set(remaining);
    return fallbackManagedPids(records).filter((pid) => wanted.has(pid));
  }

  // Identity information from the last verified tracked tree, used to verify
  // a fallback cancellation after the scanner recovers when no pre-kill scan
  // state exists.
  function knownManagedTree(records) {
    const beforeByPid = new Map();
    const pids = new Set();
    const ports = new Set();
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      if (record.knownTree instanceof Map) {
        for (const [pid, startedAt] of record.knownTree) {
          if (!Number.isSafeInteger(pid) || pid <= 0) continue;
          pids.add(pid);
          const finite = Number.isFinite(startedAt) ? startedAt : null;
          const existing = beforeByPid.get(pid);
          if (!existing || (existing.startedAt === null && finite !== null)) {
            beforeByPid.set(pid, { pid, startedAt: finite });
          }
        }
      }
      for (const port of knownRecordPorts(record)) ports.add(port);
    }
    return { beforeByPid, pids: [...pids], ports: [...ports] };
  }

  async function terminateManagedRecords(records) {
    for (const record of records) record.retainUntilVerified = true;
    let beforeState = null;
    try {
      beforeState = await scanState();
    } catch {
      beforeState = null;
    }
    // If the scanner is unavailable (for example a transient lsof/ps failure
    // during unload), fall back to the still-live direct child handles. This
    // keeps the normal-unload cleanup promise without ever signalling a PID
    // whose identity cannot be proven now.
    const fallback = !beforeState;
    if (fallback) {
      // Remember persistently that this record's cleanup could not be proven
      // by a pre-kill scan. A later healthy retry must still verify the known
      // tracked identities and known owned ports before clearing it.
      for (const record of records) {
        if (record && typeof record === 'object') {
          record.unresolvedFallback = true;
        }
      }
    }
    const pids = fallback
      ? fallbackManagedPids(records)
      : collectManagedPids(records, beforeState);
    const extra = fallback ? { fallback: true } : {};
    if (pids.length === 0) {
      return { ok: true, confirmed: true, pids, beforeState, final: null, ...extra };
    }
    if (!processControl || typeof processControl.terminatePids !== 'function') {
      return { ok: false, code: 'stop-failed', pids, beforeState, ...extra };
    }
    let first;
    try {
      first = await processControl.terminatePids(pids, {
        force: false,
        graceMs: config.stopGraceMs,
      });
    } catch {
      return { ok: false, code: 'stop-failed', pids, beforeState, ...extra };
    }
    let final = first;
    if (!controlConfirmed(first)) {
      const remaining = remainingFromControl(first, pids);
      if (remaining.length > 0) {
        const forcePids = fallback
          ? fallbackForcePids(records, remaining)
          : remaining;
        if (forcePids.length > 0) {
          try {
            final = await processControl.terminatePids(forcePids, {
              force: true,
              graceMs: config.stopGraceMs,
            });
          } catch {
            return {
              ok: false,
              code: 'stop-failed',
              pids,
              beforeState,
              final: first,
              ...extra,
            };
          }
        }
      }
    }
    return {
      ok: true,
      confirmed: controlConfirmed(final),
      pids,
      beforeState,
      final,
      ...extra,
    };
  }

  function markManagedGone(records) {
    for (const record of records) {
      if (!record) continue;
      record.exited = true;
      record.retainUntilVerified = false;
      record.unresolvedFallback = false;
      detachManaged(record);
    }
  }

  async function restartRecipeUnlocked(input) {
    const request = input && typeof input === 'object' ? input : {};
    const { recipeId } = request;
    if (typeof recipeId !== 'string' || recipeId.length === 0) {
      return {
        ok: false,
        code: 'invalid-recipe-id',
        message: 'A recipe id is required.',
      };
    }
    const controller = new AbortController();
    activeStart = { recipeId, controller };
    try {
      return await restartRecipeWithSignal(request, controller.signal);
    } finally {
      if (activeStart && activeStart.controller === controller) {
        activeStart = null;
      }
    }
  }

  async function restartRecipeWithSignal(request, signal) {
    const { recipeId } = request;
    const cancelled = (record) => ({
      ok: false,
      code: 'launch-failed',
      message: 'The service start was cancelled.',
      logTail: record ? record.logTail : '',
    });
    if (signal.aborted || shutdownRequested) return cancelled(null);
    const retained = managedByRecipe.get(recipeId);
    if (
      retained &&
      retained.retainUntilVerified &&
      (retained.exited || retained.error)
    ) {
      try {
        reconcileManaged(await scanState());
      } catch {
        // Keep the conservative already-running answer if proof is unavailable.
      }
    }
    if (managedByRecipe.has(recipeId)) {
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'already-running',
        message: 'This service is already running under Port Master.',
        ...(snapshot ? { snapshot } : {}),
      };
    }

    const { recipes, warnings } = await readRecipes();
    if (warnings.length > 0) {
      return {
        ok: false,
        code: 'recipe-unavailable',
        message: 'Saved recipes are not available.',
      };
    }
    const recipe = recipes.find(
      (entry) => entry && typeof entry === 'object' && entry.id === recipeId,
    );
    if (!recipe) {
      return {
        ok: false,
        code: 'recipe-not-found',
        message: 'That saved recipe was not found.',
      };
    }
    const shape = validateRecipeShape(recipe);
    if (!shape.ok) {
      return {
        ok: false,
        code: 'recipe-unavailable',
        message: 'The saved launch recipe cannot be used.',
      };
    }
    const cwdIssue = await checkCwdAvailable(recipe.cwd);
    if (cwdIssue) {
      return {
        ok: false,
        code: 'recipe-unavailable',
        message: 'The project folder for this recipe is no longer available.',
      };
    }
    const executableIssue = await checkExecutableAvailable(
      recipe.argv[0],
      recipe.cwd,
      process.env.PATH,
    );
    if (executableIssue) {
      return {
        ok: false,
        code: 'recipe-unavailable',
        message: 'The program for this recipe is no longer available.',
      };
    }
    if (signal.aborted || shutdownRequested) return cancelled(null);

    let state;
    try {
      state = await scanState();
    } catch (error) {
      return {
        ok: false,
        ...publicError(
          error,
          'scan-failed',
          'Port Master could not scan local services.',
        ),
      };
    }
    if (signal.aborted || shutdownRequested) return cancelled(null);
    // Every observed listener port is blocked even when a loopback probe
    // would report it free (for example beside a 0.0.0.0 wildcard listener).
    const blockedPorts = collectBlockedPorts(state);
    let targetPort;
    try {
      targetPort = await choosePort({
        originalPort: recipe.port,
        blockedPorts,
        isFree: probePort,
        span: config.portSearchSpan,
      });
    } catch {
      targetPort = null;
    }
    if (signal.aborted || shutdownRequested) return cancelled(null);
    if (!isValidPort(targetPort)) {
      const snapshot = await buildPublicSnapshot(state);
      return {
        ok: false,
        code: 'no-port-available',
        message: 'No free port was found for this service.',
        snapshot,
      };
    }

    let launchArgv;
    let launchEnv;
    let strategy;
    if (targetPort === recipe.port) {
      launchArgv = recipe.argv.slice();
      launchEnv = {};
      strategy = 'unchanged';
    } else {
      try {
        const override = applyPortOverride({
          argv: recipe.argv,
          framework: recipe.framework ?? null,
          originalPort: recipe.port,
          targetPort,
        });
        launchArgv = override.argv;
        launchEnv = override.env;
        strategy = override.strategy;
      } catch {
        return {
          ok: false,
          code: 'recipe-unavailable',
          message: 'The saved launch recipe cannot be used.',
        };
      }
    }

    const spawnOptions = {
      cwd: recipe.cwd,
      env: { ...process.env, ...launchEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    };
    if (signal.aborted || shutdownRequested) return cancelled(null);
    let child;
    try {
      child = spawnChild(launchArgv[0], launchArgv.slice(1), spawnOptions);
    } catch {
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'launch-failed',
        message: 'The service could not be started.',
        logTail: '',
        ...(snapshot ? { snapshot } : {}),
      };
    }
    if (!child || typeof child !== 'object') {
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'launch-failed',
        message: 'The service could not be started.',
        logTail: '',
        ...(snapshot ? { snapshot } : {}),
      };
    }

    const initialPid = Number(child.pid);
    const record = {
      recipeId,
      recipe: cloneRecipe(recipe),
      child,
      pid:
        Number.isSafeInteger(initialPid) && initialPid > 0 ? initialPid : null,
      startedAt: currentTime(),
      stage: 'starting',
      logTail: '',
      rawTail: '',
      exited: false,
      closed: false,
      error: false,
      stdoutEnded: false,
      stderrEnded: false,
      drainWaiters: [],
      retainUntilVerified: false,
      unresolvedFallback: false,
      knownTree: new Map(),
      knownPorts: new Set(),
      actualPort: null,
      launch: {
        requestedPort: targetPort,
        argv: launchArgv.slice(),
        env: { ...launchEnv },
        strategy,
      },
    };
    attachOutputStream(record, child.stdout, 'stdout');
    attachOutputStream(record, child.stderr, 'stderr');
    bindChildEvents(record);

    // Node reports spawn errors and very early output asynchronously. Give
    // those events one turn to arrive before polling starts, including a PID
    // that Node only assigns on the next tick.
    await new Promise((resolve) => setImmediate(resolve));
    const latePid = Number(child.pid);
    if (
      record.pid === null &&
      Number.isSafeInteger(latePid) &&
      latePid > 0
    ) {
      record.pid = latePid;
    }
    if (record.error || record.exited || record.pid === null) {
      detachManaged(record);
      if (record.error || record.exited) await waitForStdioDrain(record);
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'launch-failed',
        message:
          record.exited && !record.error
            ? 'The service exited before it was ready.'
            : 'The service could not be started.',
        logTail: record.logTail,
        ...(snapshot ? { snapshot } : {}),
      };
    }
    managedByRecipe.set(recipeId, record);
    managedByPid.set(record.pid, record);
    record.knownTree.set(record.pid, null);

    const asyncSpawnFailure = async () => {
      detachManaged(record);
      await waitForStdioDrain(record);
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'launch-failed',
        message: 'The service could not be started.',
        logTail: record.logTail,
        ...(snapshot ? { snapshot } : {}),
      };
    };
    const earlyExitFailure = async (knownState) => {
      detachManaged(record);
      await waitForStdioDrain(record);
      let snapshot = null;
      if (knownState) {
        try {
          snapshot = await buildPublicSnapshot(knownState);
        } catch {
          snapshot = null;
        }
      }
      if (!snapshot) snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'launch-failed',
        message: 'The service exited before it was ready.',
        logTail: record.logTail,
        ...(snapshot ? { snapshot } : {}),
      };
    };

    const deadline = record.startedAt + config.startTimeoutMs;
    const maxPolls = Math.max(
      1,
      Math.ceil(config.startTimeoutMs / START_POLL_INTERVAL_MS) + 1,
    );
    let polls = 0;
    let lastState = null;
    let actualPort = null;
    while (true) {
      if (signal.aborted || shutdownRequested) return cancelled(record);
      if (record.error) return asyncSpawnFailure();
      if (record.exited) return earlyExitFailure(lastState);
      let scanned;
      try {
        scanned = await scanState();
      } catch (error) {
        return {
          ok: false,
          ...publicError(
            error,
            'scan-failed',
            'Port Master could not scan local services.',
          ),
          stillRunning: true,
          logTail: record.logTail,
        };
      }
      lastState = scanned;
      if (signal.aborted || shutdownRequested) return cancelled(record);
      if (record.error) return asyncSpawnFailure();
      if (record.exited) return earlyExitFailure(scanned);
      const port = findOwnedListenerPort(record, scanned);
      if (port !== null) {
        actualPort = port;
        break;
      }
      const moment = currentTime();
      if (moment >= deadline || polls >= maxPolls) {
        const snapshot = await buildPublicSnapshot(scanned);
        return {
          ok: false,
          code: 'startup-timeout',
          message:
            'The service is still starting, but no listening port has been detected yet.',
          stillRunning: true,
          logTail: record.logTail,
          snapshot,
        };
      }
      const delay = Math.max(
        1,
        Math.min(START_POLL_INTERVAL_MS, deadline - moment),
      );
      const waited = await waitForStart(delay, signal);
      if (waited.aborted || signal.aborted || shutdownRequested) {
        return cancelled(record);
      }
      if (waited.error) {
        const snapshot = await buildPublicSnapshot(scanned);
        return {
          ok: false,
          code: 'startup-timeout',
          message:
            'The service is still starting, but no listening port has been detected yet.',
          stillRunning: true,
          logTail: record.logTail,
          snapshot,
        };
      }
      polls += 1;
    }

    if (signal.aborted || shutdownRequested) return cancelled(record);
    record.stage = 'ready';
    record.actualPort = actualPort;
    record.readyAt = currentTime();
    const recipeSave = await updateRecipeAfterLaunch(
      record,
      actualPort,
      record.readyAt,
    );
    const recipeSaved = recipeSave.saved === true;
    const recipeSaveWarning = recipeSave.warning ?? null;
    if (signal.aborted || shutdownRequested) return cancelled(record);
    const snapshot = await buildPublicSnapshot(lastState);
    const internalService = lastState.services.find(
      (service) => managedRecordForService(service, lastState) === record,
    );
    const service = internalService
      ? toPublicService(internalService, record)
      : undefined;
    return {
      ok: true,
      ...(service ? { service } : {}),
      snapshot,
      requestedPort: targetPort,
      actualPort,
      recipeSaved,
      ...(recipeSaveWarning ? { recipeSaveWarning } : {}),
    };
  }

  async function cancelStartUnlocked(input) {
    const request = input && typeof input === 'object' ? input : {};
    const { recipeId } = request;
    if (typeof recipeId !== 'string' || recipeId.length === 0) {
      return {
        ok: false,
        code: 'invalid-recipe-id',
        message: 'A recipe id is required.',
      };
    }
    const record = managedByRecipe.get(recipeId);
    if (!record) {
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'not-running',
        message: 'This saved service is not running under Port Master.',
        ...(snapshot ? { snapshot } : {}),
      };
    }
    const records = [record];
    const termination = await terminateManagedRecords(records);
    if (!termination.ok) {
      const snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: termination.code,
        message: 'Port Master could not stop the starting service.',
        ...(snapshot ? { snapshot } : {}),
      };
    }
    if (!termination.confirmed) {
      let snapshot = null;
      if (termination.beforeState) {
        try {
          snapshot = await buildPublicSnapshot(termination.beforeState);
        } catch {
          snapshot = null;
        }
      }
      if (!snapshot) snapshot = await bestEffortPublicSnapshot();
      return {
        ok: false,
        code: 'still-running',
        message: 'The service is still running after the stop request.',
        stillRunning: true,
        ...(snapshot ? { snapshot } : {}),
      };
    }

    let afterState;
    try {
      afterState = await scanState();
    } catch {
      return {
        ok: false,
        code: 'stop-unconfirmed',
        message: 'The stop could not be verified with a fresh scan.',
      };
    }
    // A record left unresolved by a failed fallback cleanup must keep the
    // known-tree/known-owned-port verification on every later healthy retry,
    // not only on the first attempt where the pre-kill scan was null.
    const needsKnownVerification = records.some(
      (record) => record && record.unresolvedFallback === true,
    );
    let remainingPids;
    let oldPorts;
    if (termination.beforeState && !needsKnownVerification) {
      remainingPids = pidsStillPresent(
        termination.beforeState.byPid,
        afterState.byPid,
        termination.pids,
      );
      oldPorts = managedListenerPorts(records, termination.beforeState);
    } else {
      // The pre-kill scan failed, or this record was previously left
      // unresolved by fallback cleanup. Verify the whole last
      // identity-verified tracked tree and its known owned ports; otherwise a
      // surviving descendant (or a still held owned port, including an
      // untracked late holder) would be mistaken for completed cleanup.
      const known = knownManagedTree(records);
      remainingPids = pidsStillPresent(
        known.beforeByPid,
        afterState.byPid,
        known.pids,
      );
      oldPorts = known.ports;
    }
    const portStillHeld = portsStillListening(oldPorts, afterState.listeners);
    if (remainingPids.length > 0 || portStillHeld) {
      const snapshot = await buildPublicSnapshot(afterState);
      return {
        ok: false,
        code: 'still-running',
        message: 'The service is still running after the stop request.',
        stillRunning: true,
        snapshot,
      };
    }
    markManagedGone(records);
    const snapshot = await buildPublicSnapshot(afterState);
    return { ok: true, snapshot };
  }

  async function disposeUnlocked() {
    const records = [...managedByRecipe.values()];
    if (records.length === 0) return;
    const termination = await terminateManagedRecords(records);
    if (!termination.ok) return;
    const unresolved = new Set(
      records.filter((record) => record && record.unresolvedFallback === true),
    );
    if (termination.beforeState) {
      // Records never left unresolved by a failed fallback keep the existing
      // healthy dispose behavior exactly.
      if (termination.confirmed) {
        for (const record of records) {
          if (!unresolved.has(record)) markManagedGone([record]);
        }
      } else {
        const survivors = new Set(
          remainingFromControl(termination.final, termination.pids),
        );
        for (const record of records) {
          if (unresolved.has(record)) continue;
          const tree = new Set(
            collectManagedPids([record], termination.beforeState),
          );
          const stubborn = [...tree].filter((pid) => survivors.has(pid));
          if (stubborn.length === 0) {
            markManagedGone([record]);
          }
        }
      }
      if (unresolved.size === 0) return;
      // Previously unresolved fallback records clear only after a fresh scan
      // proves their known tracked identities and known owned ports gone.
      let afterState = null;
      try {
        afterState = await scanState();
      } catch {
        afterState = null;
      }
      if (!afterState) return;
      for (const record of unresolved) {
        const known = knownManagedTree([record]);
        const remainingPids = pidsStillPresent(
          known.beforeByPid,
          afterState.byPid,
          known.pids,
        );
        const portStillHeld = portsStillListening(
          known.ports,
          afterState.listeners,
        );
        if (remainingPids.length === 0 && !portStillHeld) {
          markManagedGone([record]);
        }
      }
      return;
    }
    // Scanner-failure fallback: only live direct child handles were proven
    // and signalled, and every record is now marked unresolved. Without a
    // fresh scan neither tracked descendants nor known owned ports can be
    // proven gone, so records stay attached for a later healthy
    // verification/cancel/dispose instead of claiming cleanup.
  }

  return {
    getSnapshot() {
      return enqueue(() => getSnapshotUnlocked());
    },
    checkPort(port) {
      return enqueue(() => checkPortUnlocked(port));
    },
    stopService(input) {
      return enqueue(() => stopServiceUnlocked(input));
    },
    forgetRecipe(input) {
      return enqueue(() => forgetRecipeUnlocked(input));
    },
    restartRecipe(input) {
      return enqueue(() => restartRecipeUnlocked(input));
    },
    cancelStart(input) {
      const recipeId =
        input && typeof input === 'object' ? input.recipeId : undefined;
      if (
        typeof recipeId === 'string' &&
        activeStart &&
        activeStart.recipeId === recipeId
      ) {
        activeStart.controller.abort();
      }
      return enqueue(() => cancelStartUnlocked(input));
    },
    dispose() {
      shutdownRequested = true;
      if (activeStart) activeStart.controller.abort();
      return enqueue(() => disposeUnlocked());
    },
  };
}
