// Serialized service controller: fresh snapshot, read-only port check,
// confirmed stop and restart recipe memory.
//
// Every public operation (including snapshots) runs through one promise queue.
// A stop acts only on the allow-list produced by a fresh classification: the
// targetId from an earlier page snapshot is a lookup key, never permission.
// Recipes are captured before termination and persisted only after a fresh
// rescan proves that every old target PID is gone and no old port is listening.
//
// Task 6 extends this module with restart/readiness/starting/cancelStart/
// dispose. No spawn or restart code lives here yet.

import { basename as posixBasename, posix as pathPosix } from 'node:path';

import { buildServiceSnapshot } from './classify.js';
import { isPortFree as defaultIsPortFree } from './ports.js';
import { createProcessControl } from './process-control.js';
import { readProjectInfo } from './project.js';
import { inferRecipeFromService, redactArgv } from './recipes.js';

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
 * @param {(port:number) => Promise<boolean>} [deps.isPortFree] Reserved for
 *   Task 6's restart port choice; Task 5's checkPort is scan-only on purpose.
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
  logger = console,
} = {}) {
  // Task 6 consumes isPortFree when choosing a restart port. Keeping it out of
  // this task avoids any real socket probes while checking ports via scan.
  void isPortFree;

  const config = normalizeConfig(rawConfig);
  const runtimeContext =
    runtime && typeof runtime === 'object' ? { ...runtime } : {};
  const dshDirectories = normalizeAbsoluteList(runtimeContext.dshDirs);
  const protectedCwdDirectories = normalizeAbsoluteList(config.protectedCwds);

  const projectInfoCache = new Map();
  let lastStoreWarningKey = null;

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
      return { recipes: [], warnings };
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
      return { recipes: [], warnings };
    }

    let listed;
    try {
      listed = store.list();
    } catch (error) {
      const warning = safeStoreError(
        error,
        'recipe-store-unreadable',
        'The saved recipe list could not be read.',
      );
      warnings.push(warning);
      noteStoreWarning(warning);
      return { recipes: [], warnings };
    }
    lastStoreWarningKey = null;
    return { recipes: Array.isArray(listed) ? listed : [], warnings };
  }

  function activeRecipeIds(state) {
    const active = new Set();
    for (const service of state.services) {
      // Managed services (Task 6) will add their recipe id here directly.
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

  function toPublicService(service) {
    return {
      targetId: service.targetId,
      projectName: service.projectName,
      url: service.url,
      ports: [...service.ports],
      memoryMb: Math.max(0, Math.round((Number(service.memoryKb) || 0) / 1024)),
      startedAt: service.startedAt,
      framework: service.framework,
      source: 'external',
      detail: {
        cwd: service.cwd,
        command: redactCommand(service.command),
      },
    };
  }

  function toRecent(recipe) {
    const name =
      typeof recipe.projectName === 'string' && recipe.projectName.trim().length > 0
        ? recipe.projectName
        : (typeof recipe.cwd === 'string' && posixBasename(recipe.cwd)) ||
          UNNAMED_PROJECT;
    return {
      recipeId: recipe.id,
      projectName: name,
      url: `http://localhost:${recipe.port}`,
      port: recipe.port,
      lastUsedAt: recipe.lastUsedAt,
      canRestart: true,
      reason: null,
    };
  }

  // Assemble the public snapshot from an already-fresh classification. Store
  // failures become warnings; they never hide the scan.
  async function buildPublicSnapshot(state) {
    const { recipes, warnings } = await readRecipes();
    const active = activeRecipeIds(state);
    const sorted = recipes
      .filter(
        (recipe) =>
          recipe &&
          typeof recipe === 'object' &&
          typeof recipe.id === 'string' &&
          recipe.id.length > 0 &&
          isValidPort(recipe.port) &&
          typeof recipe.lastUsedAt === 'number' &&
          Number.isFinite(recipe.lastUsedAt),
      )
      .slice()
      .sort(compareRecentRecipes);
    const recent = [];
    for (const recipe of sorted) {
      if (recent.length >= config.recentLimit) break;
      if (active.has(recipe.id)) continue;
      recent.push(toRecent(recipe));
    }

    return {
      scannedAt: state.scannedAt,
      services: state.services.map(toPublicService),
      recent,
      starting: [],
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

  function captureRecipeBeforeStop(service, state, at) {
    // Managed services are added in Task 6: their exact saved recipe is
    // unchanged. Until then every actionable service was started externally.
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
    const recipeCandidate = captureRecipeBeforeStop(
      service,
      state,
      currentTime(),
    );

    let termination;
    try {
      if (!processControl || typeof processControl.terminatePids !== 'function') {
        throw new TypeError('process control is not available');
      }
      termination = await processControl.terminatePids(pids, {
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

    const remainingPids = pidsStillPresent(state.byPid, after.byPid, pids);
    const portStillHeld = portsStillListening(ports, after.listeners);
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

    // Verified stop. Persist the recipe now; a store failure never turns a
    // confirmed stop into a failed stop, but it is reported honestly.
    let restartSaved = false;
    let recipeId;
    let restartUnavailableReason;
    let saveError;
    let message;

    if (!recipeCandidate.ok) {
      restartUnavailableReason = recipeCandidate.reason;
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
      }
    }

    const snapshot = await buildPublicSnapshot(after);
    if (restartSaved) {
      return { ok: true, restartSaved: true, recipeId, snapshot };
    }
    return {
      ok: true,
      restartSaved: false,
      restartUnavailableReason,
      ...(message ? { message } : {}),
      ...(saveError ? { saveError } : {}),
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
  };
}
