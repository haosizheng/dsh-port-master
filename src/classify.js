// Pure classification of a macOS scan into actionable development services.
//
// Inputs come from Task 1's parsers / Task 3's scanner and Task 5's project
// metadata lookup. This module performs no I/O and never kills anything: it
// only decides which listener groups are safe candidates, which are protected,
// and which are merely unknown.
//
// Ignored reasons (stable strings for checkPort / UI mapping):
//   protected: pid-1, dsh-runtime, dsh-ancestor, dsh-port, dsh-dir, other-user,
//              low-port, protected-port, protected-process, protected-cwd,
//              database, proxy, system-path, applications
//   other:     no-process, user-unknown, start-unavailable, no-cwd,
//              cwd-not-project, no-dev-evidence

import { posix as pathPosix } from 'node:path';

import { ancestorChain, childrenIndex } from './process-tree.js';
import { serviceTargetId } from './identity.js';
import { detectCommandFramework } from './project.js';

const UNNAMED_PROJECT = '未命名本地服务';

const SHELL_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'ash',
  'mksh',
  'pwsh',
  'nu',
  'elvish',
]);

const RUNTIME_NAMES = new Set([
  'node',
  'nodejs',
  'bun',
  'deno',
  'ruby',
  'php',
  'java',
  'dotnet',
]);

const PYTHON_BIN_RE = /^(?:python(?:\d+(?:\.\d+)*)?|pypy(?:\d+(?:\.\d+)*)?)$/;

// Match by executable name (not by a project path substring). Databases and
// proxies are never offered as cleanable development services.
const DATABASE_PREFIXES = [
  'postgres',
  'postmaster',
  'mysqld',
  'mariadbd',
  'mariadb',
  'redis-server',
  'redis-sentinel',
  'mongod',
  'mongos',
  'memcached',
  'clickhouse',
  'cassandra',
  'neo4j',
  'influxd',
  'etcd',
  'cockroach',
  'sqlservr',
];
const PROXY_PREFIXES = [
  'clash',
  'mihomo',
  'surge',
  'sing-box',
  'v2ray',
  'xray',
  'wireguard',
  'wg-quick',
  'openvpn',
  'tailscaled',
  'cloudflared',
  'shadowsocks',
  'sslocal',
  'ssserver',
  'trojan',
  'hysteria',
  'naive',
];

// A package-manager script only counts as dev evidence for common local
// development scripts, and only when a runtime is actually in the tree.
const DEV_SCRIPT_NAMES = new Set(['dev', 'develop', 'start', 'serve', 'preview']);

// Single-command orchestrators that commonly wrap one dev service (and are
// not shared multi-service supervisors such as pm2).
const DEV_RUNNER_NAMES = new Set([
  'concurrently',
  'nodemon',
  'tsx',
  'ts-node',
  'ts-node-esm',
  'vite-node',
  'webpack-dev-server',
]);

const PACKAGE_MANAGER_TOKENS = new Map([
  ['npm', 'npm'],
  ['npm-cli.js', 'npm'],
  ['npx', 'npx'],
  ['npx-cli.js', 'npx'],
  ['pnpm', 'pnpm'],
  ['pnpm.cjs', 'pnpm'],
  ['pnpm.js', 'pnpm'],
  ['pnpx', 'pnpx'],
  ['pnpx.cjs', 'pnpx'],
  ['yarn', 'yarn'],
  ['yarn.js', 'yarn'],
  ['yarn.cjs', 'yarn'],
  ['yarnpkg', 'yarn'],
  ['yarnpkg.js', 'yarn'],
  ['bun', 'bun'],
  ['bunx', 'bunx'],
  ['corepack', 'corepack'],
  ['corepack.js', 'corepack'],
]);

const PM_OPTIONS_WITH_VALUE = new Set([
  '--prefix',
  '--workspace',
  '-w',
  '--filter',
  '-F',
  '--dir',
  '-C',
  '--cwd',
  '--registry',
  '--cache',
  '--userconfig',
  '--loglevel',
  '--config',
  '--reporter',
  '--store-dir',
  '--virtual-store-dir',
  '--package',
  '-p',
  '--node-options',
]);

const SYSTEM_ROOTS = [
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

function isPid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function mapGet(map, key) {
  if (map instanceof Map) return map.get(key);
  if (map && typeof map === 'object') return map[key];
  return undefined;
}

/** Collapse a POSIX path to an absolute, normalized, trailing-slash-free form. */
function normalizePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    return null;
  }
  if (!value.startsWith('/')) return null;
  let normalized = pathPosix.normalize(value);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isWithin(childPath, dirPath) {
  const child = normalizePath(childPath);
  const dir = normalizePath(dirPath);
  if (!child || !dir) return false;
  if (dir === '/') return true;
  return child === dir || child.startsWith(`${dir}/`);
}

function isTempLocation(normalized) {
  return (
    isWithin(normalized, '/tmp') ||
    isWithin(normalized, '/private/tmp') ||
    isWithin(normalized, '/var/folders') ||
    isWithin(normalized, '/private/var/folders') ||
    isWithin(normalized, '/var/tmp') ||
    isWithin(normalized, '/private/var/tmp')
  );
}

function isApplicationsPath(value) {
  return isWithin(value, '/Applications');
}

/**
 * macOS system-owned locations. User-writable temp areas are deliberately not
 * system paths: test projects (and real web work) live under /tmp and the
 * per-user temp folder returned by os.tmpdir().
 */
function isSystemPath(value) {
  const normalized = normalizePath(value);
  if (!normalized) return false;
  if (normalized === '/') return true;
  if (isTempLocation(normalized)) return false;
  if (normalized === '/private' || normalized === '/var') return true;
  return SYSTEM_ROOTS.some((root) => isWithin(normalized, root));
}

/** A project cwd is an absolute, non-system path with at least two segments. */
function isProjectCwdPath(value) {
  const normalized = normalizePath(value);
  if (!normalized) return false;
  if (isSystemPath(normalized) || isApplicationsPath(normalized)) return false;
  const segments = normalized.split('/').filter(Boolean);
  return segments.length >= 2;
}

function tokensOf(command) {
  if (typeof command !== 'string') return [];
  const tokens = [];
  for (const raw of command.trim().split(/\s+/)) {
    if (!raw) continue;
    const cleaned = raw
      .replace(/^[\s"'`()]+/, '')
      .replace(/[\s"'`();,&|]+$/, '');
    if (cleaned) tokens.push(cleaned);
  }
  return tokens;
}

function baseNameOf(value) {
  if (typeof value !== 'string') return '';
  let text = value.trim();
  if (text.length === 0) return '';
  text = text.replace(/^[\s"'`]+/, '').replace(/[\s"'`]+$/, '');
  const slash = text.lastIndexOf('/');
  return slash === -1 ? text : text.slice(slash + 1);
}

function withoutExtension(name) {
  return name.replace(/\.(?:js|cjs|mjs|ts)$/i, '');
}

function commandMentionsDir(command, dir) {
  if (typeof command !== 'string' || typeof dir !== 'string') return false;
  const needle = dir.replace(/\/+$/, '');
  if (!needle) return false;
  let from = 0;
  while (from <= command.length) {
    const at = command.indexOf(needle, from);
    if (at === -1) return false;
    const before = at === 0 ? '' : command[at - 1];
    const after = command[at + needle.length] ?? '';
    const beforeOk = at === 0 || /[\s"'=:(]/.test(before);
    const afterOk = after === '' || /[\s"'/),;]/.test(after);
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
  return false;
}

const TERMINAL_APP_NAMES = new Set([
  'terminal',
  'iterm',
  'iterm2',
  'wezterm',
  'alacritty',
  'kitty',
  'hyper',
  'warp',
  'ghostty',
  'tabby',
  'rio',
]);

function isGuiApplicationPath(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text) return false;
  if (text.includes('.app/Contents/MacOS/')) return true;
  if (isWithin(text, '/Applications') || isWithin(text, '/System/Applications')) {
    return true;
  }
  return TERMINAL_APP_NAMES.has(baseNameOf(text).toLowerCase());
}

function looksLikeDshAppPath(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text) return false;
  if (text.includes('/DeepSeek Harness.app/')) return true;
  const base = pathPosix.basename(text);
  return (
    base === 'DeepSeek Harness' ||
    base === 'DeepSeek Harness Helper' ||
    base.startsWith('DeepSeek Harness Helper') ||
    base === 'dsh'
  );
}

function signatureForNames(names) {
  for (const raw of names) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    for (const prefix of DATABASE_PREFIXES) {
      if (name === prefix || name.startsWith(prefix)) return 'database';
    }
    for (const prefix of PROXY_PREFIXES) {
      if (name === prefix || name.startsWith(prefix)) return 'proxy';
    }
  }
  return null;
}

function isRuntimeName(name) {
  if (!name) return false;
  const lowered = name.toLowerCase();
  if (RUNTIME_NAMES.has(lowered)) return true;
  return PYTHON_BIN_RE.test(lowered);
}

function skipOptions(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') return index + 1;
    if (!token.startsWith('-') || token === '-') break;
    index += PM_OPTIONS_WITH_VALUE.has(token) ? 2 : 1;
  }
  return index;
}

/**
 * The script name for `npm run dev`, `pnpm dev`, `yarn start`, `bun run dev`,
 * ... or null. `npx`/`pnpm dlx` are runners, not scripts, so they return null.
 */
function packageManagerDevScript(command) {
  const tokens = tokensOf(command);
  if (tokens.length === 0) return null;

  for (let index = 0; index < tokens.length; index += 1) {
    const manager = PACKAGE_MANAGER_TOKENS.get(
      baseNameOf(tokens[index]).toLowerCase(),
    );
    if (!manager) continue;
    if (manager === 'corepack') continue; // the real manager follows
    if (manager === 'npx' || manager === 'pnpx' || manager === 'bunx') {
      return null;
    }

    const rest = tokens.slice(index + 1);
    const subIndex = skipOptions(rest);
    const subcommand = rest[subIndex];
    if (!subcommand) return null;

    if (subcommand === 'run' || subcommand === 'run-script') {
      const after = rest.slice(subIndex + 1);
      const script = after[skipOptions(after)];
      if (script && DEV_SCRIPT_NAMES.has(script.toLowerCase())) {
        return script.toLowerCase();
      }
      return null;
    }
    if (subcommand.toLowerCase() === 'start') return 'start';
    if (manager === 'npm') return null;

    // pnpm / yarn / bun allow the shorthand form: `pnpm dev`, `yarn dev`.
    const shorthand = subcommand.toLowerCase();
    if (DEV_SCRIPT_NAMES.has(shorthand)) return shorthand;
    return null;
  }
  return null;
}

function hostInfo(host) {
  const raw = typeof host === 'string' ? host.trim() : '';
  const lower = raw.toLowerCase();

  const loopback =
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '0:0:0:0:0:0:0:1' ||
    /^127\./.test(lower) ||
    lower.startsWith('::ffff:127.');
  if (loopback) return { kind: 'loopback', host: raw };

  const wildcard =
    raw === '' ||
    raw === '*' ||
    raw === '0.0.0.0' ||
    raw === '::' ||
    raw === '0:0:0:0:0:0:0:0' ||
    raw === '::ffff:0.0.0.0';
  if (wildcard) return { kind: 'wildcard', host: raw };

  if (raw.length > 0 && !/\s/.test(raw) && !raw.includes('/')) {
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
    if (ipv4) {
      const octets = ipv4.slice(1).map(Number);
      if (octets.every((part) => part >= 0 && part <= 255)) {
        return { kind: 'address', host: raw };
      }
      return { kind: 'invalid', host: raw };
    }
    if (raw.includes(':')) {
      if (/^[0-9a-fA-F:.]+$/.test(raw) && raw.includes(':') && !raw.includes(':::')) {
        return { kind: 'address', host: raw };
      }
      return { kind: 'invalid', host: raw };
    }
    if (/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(raw) && /[a-zA-Z]/.test(raw)) {
      return { kind: 'address', host: raw };
    }
  }
  return { kind: 'invalid', host: raw };
}

function hostRank(host) {
  const { kind } = hostInfo(host);
  if (kind === 'loopback') return 0;
  if (kind === 'wildcard') return 1;
  if (kind === 'address') return 2;
  return 3;
}

function urlForHost(port, host) {
  const info = hostInfo(host);
  if (info.kind !== 'address') return `http://localhost:${port}`;
  const formatted = info.host.includes(':') ? `[${info.host}]` : info.host;
  return `http://${formatted}:${port}`;
}

/**
 * Build the classified service snapshot. Pure: no fs, no processes, no timers.
 *
 * @param {object} input
 * @param {Array<{pid:number,port:number,host:string,command?:string,user?:string}>} input.listeners
 * @param {Array<object>} input.processes Task 1 ProcessRecord array
 * @param {Map<number,string>|object} input.cwds pid -> cwd
 * @param {Map<string,{name?:string,framework?:string|null}>|object} input.projectInfos cwd -> project info
 * @param {{currentPid?:number,dshPorts?:number[],dshDirs?:string[],uid?:number}} input.runtime
 * @param {{protectedPorts?:number[],protectedProcesses?:Array<string|number>,protectedCwds?:string[]}} input.config
 * @param {number} [input.now] reserved for callers; never used as a start time
 * @returns {{services: object[], ignored: Array<{port:number,pid:number,kind:'protected'|'other',reason:string}>}}
 */
export function buildServiceSnapshot(input = {}) {
  const args = input ?? {};
  const listeners = Array.isArray(args.listeners) ? args.listeners : [];
  // Task 1's parser returns a Map; Task 3 converts it to an array for this
  // function. Accept either shape so a direct caller stays harmless.
  const processes = args.processes instanceof Map
    ? [...args.processes.values()]
    : Array.isArray(args.processes)
      ? args.processes
      : [];
  const cwds = args.cwds ?? new Map();
  const projectInfos = args.projectInfos ?? new Map();
  const runtime = args.runtime ?? {};
  const config = args.config ?? {};

  const byPid = new Map();
  for (const record of processes) {
    if (!record || typeof record !== 'object' || !isPid(record.pid)) continue;
    byPid.set(record.pid, record);
  }
  const children = childrenIndex(processes);

  const currentPid = isPid(runtime.currentPid) ? runtime.currentPid : null;
  const currentAncestors = new Set(
    currentPid === null ? [] : ancestorChain(currentPid, processes),
  );

  const dshDirs = [];
  for (const dir of Array.isArray(runtime.dshDirs) ? runtime.dshDirs : []) {
    const normalized = normalizePath(dir);
    if (normalized && !dshDirs.includes(normalized)) dshDirs.push(normalized);
  }
  const dshPorts = new Set();
  for (const port of Array.isArray(runtime.dshPorts) ? runtime.dshPorts : []) {
    if (Number.isSafeInteger(port) && port > 0 && port <= 65535) dshPorts.add(port);
  }

  const currentUid = (() => {
    if (Number.isSafeInteger(runtime.uid) && runtime.uid >= 0) return runtime.uid;
    const record = currentPid === null ? undefined : byPid.get(currentPid);
    if (record && Number.isSafeInteger(record.uid) && record.uid >= 0) return record.uid;
    return null;
  })();

  const protectedPorts = new Set();
  for (const raw of Array.isArray(config.protectedPorts) ? config.protectedPorts : []) {
    const port = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (Number.isSafeInteger(port) && port > 0 && port <= 65535) protectedPorts.add(port);
  }

  const protectedCwdDirs = [];
  for (const raw of Array.isArray(config.protectedCwds) ? config.protectedCwds : []) {
    const normalized = normalizePath(raw);
    if (normalized && !protectedCwdDirs.includes(normalized)) protectedCwdDirs.push(normalized);
  }

  const protectedProcessEntries = Array.isArray(config.protectedProcesses)
    ? config.protectedProcesses.filter(
        (entry) =>
          (typeof entry === 'string' && entry.trim().length > 0) ||
          Number.isSafeInteger(entry),
      )
    : [];

  const cwdOf = (pid) => mapGet(cwds, pid);

  function isDshPid(pid) {
    return pid === currentPid || currentAncestors.has(pid);
  }

  function hasDshPathSignal(record) {
    if (!record) return false;
    if (looksLikeDshAppPath(record.executable)) return true;
    if (dshDirs.some((dir) => isWithin(record.executable, dir))) return true;
    if (typeof record.command === 'string') {
      if (record.command.includes('/DeepSeek Harness.app/')) return true;
      if (dshDirs.some((dir) => commandMentionsDir(record.command, dir))) return true;
    }
    const cwd = normalizePath(cwdOf(record.pid));
    if (cwd && dshDirs.some((dir) => isWithin(cwd, dir))) return true;
    return false;
  }

  function isProjectCwd(value) {
    const normalized = normalizePath(value);
    if (!normalized || !isProjectCwdPath(normalized)) return false;
    if (dshDirs.some((dir) => isWithin(normalized, dir))) return false;
    if (protectedCwdDirs.some((dir) => isWithin(normalized, dir))) return false;
    return true;
  }

  function recordSignatureNames(record) {
    const names = [];
    if (record) {
      if (typeof record.executable === 'string') names.push(baseNameOf(record.executable));
      const first = tokensOf(record.command)[0];
      if (first) names.push(baseNameOf(first));
    }
    return names;
  }

  function recordHasProtectedName(record) {
    for (const entry of protectedProcessEntries) {
      if (typeof entry === 'number') {
        if (entry === record.pid) return true;
        continue;
      }
      const wanted = entry.trim().toLowerCase();
      if (!wanted) continue;
      if (/^\d+$/.test(wanted) && Number(wanted) === record.pid) return true;

      const names = new Set();
      const add = (name) => {
        if (typeof name !== 'string') return;
        const lower = name.trim().toLowerCase();
        if (!lower) return;
        names.add(lower);
        names.add(baseNameOf(lower));
        names.add(withoutExtension(baseNameOf(lower)));
      };
      add(record.executable);
      for (const token of tokensOf(record.command)) add(token);
      if (names.has(wanted)) return true;
    }
    return false;
  }

  function groupHasProtectedName(records, groupListeners) {
    for (const record of records) {
      if (recordHasProtectedName(record)) return true;
    }
    for (const listener of groupListeners) {
      const name = typeof listener.command === 'string' ? listener.command.trim().toLowerCase() : '';
      if (!name) continue;
      for (const entry of protectedProcessEntries) {
        if (typeof entry === 'string' && entry.trim().toLowerCase() === name) return true;
      }
    }
    return false;
  }

  function isShellRecord(record) {
    const executableName = baseNameOf(record.executable).replace(/^-+/, '');
    if (SHELL_NAMES.has(executableName)) return true;
    const first = tokensOf(record.command)[0];
    if (!first) return false;
    return SHELL_NAMES.has(baseNameOf(first).replace(/^-+/, ''));
  }

  function isCommandShell(record) {
    const tokens = tokensOf(record.command);
    let shellIndex = -1;
    for (let index = 0; index < tokens.length; index += 1) {
      if (SHELL_NAMES.has(baseNameOf(tokens[index]).replace(/^-+/, ''))) {
        shellIndex = index;
        break;
      }
    }
    if (shellIndex === -1) return false;
    for (let index = shellIndex + 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === '--command') return true;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(token)) return true;
    }
    return false;
  }

  // DSH's own runtime/helpers are never part of a user's service tree. Other
  // descendants stay in the tree so the group protection checks can protect
  // the whole service.
  function isStructuralBoundary(record) {
    if (!record) return true;
    if (record.pid <= 1) return true;
    if (isDshPid(record.pid) || hasDshPathSignal(record)) return true;
    return false;
  }

  function isPackageManagerProcess(record) {
    if (!record) return false;
    const names = [baseNameOf(record.executable).toLowerCase()];
    for (const token of tokensOf(record.command)) {
      names.push(baseNameOf(token).toLowerCase());
    }
    return names.some((name) => PACKAGE_MANAGER_TOKENS.has(name));
  }

  function looksLikeScriptPath(token) {
    if (typeof token !== 'string' || !token || token.startsWith('-')) return false;
    if (token.includes('/')) return true;
    return /\.(?:[cm]?js|jsx|tsx?|mts|cts|py|rb|php|pl|sh)$/i.test(token);
  }

  // A shared daemon/supervisor is never a dev launcher root, even when its
  // script lives inside the project and it starts several listener branches.
  function isSupervisorLikeProcess(record) {
    const names = [baseNameOf(record.executable).toLowerCase()];
    const tokens = tokensOf(record.command);
    for (const token of tokens) {
      if (!looksLikeScriptPath(token)) continue;
      const name = baseNameOf(token).toLowerCase();
      if (name) names.push(name);
    }
    if (tokens[0]) names.push(baseNameOf(tokens[0]).toLowerCase());

    return names.some(
      (name) =>
        name.startsWith('pm2') ||
        name.includes('daemon') ||
        name.includes('supervisor') ||
        name === 'forever' ||
        name === 'forever.js',
    );
  }

  function runtimeScriptInsideProject(record) {
    if (!isRuntimeRecord(record)) return false;
    const cwd = normalizePath(cwdOf(record.pid));
    if (!cwd) return false;
    const tokens = tokensOf(record.command);
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (!looksLikeScriptPath(token)) continue;
      const resolved =
        normalizePath(token) ?? normalizePath(pathPosix.resolve(cwd, token));
      if (resolved && isWithin(resolved, cwd)) return true;
    }
    return false;
  }

  function executableInsideProject(record) {
    const cwd = normalizePath(cwdOf(record.pid));
    const executable = normalizePath(record.executable);
    return Boolean(
      cwd && executable && executable !== cwd && isWithin(executable, cwd),
    );
  }

  // A recognized single dev launcher owns its whole descendant tree: a
  // package-manager script, a framework CLI, a dev runner, or a runtime
  // executing a project-local script (node dev.js, python app.py, ...).
  function isRecognizedDevLauncher(record) {
    if (!record) return false;
    if (isSupervisorLikeProcess(record)) return false;
    if (isPackageManagerProcess(record)) return true;
    if (detectCommandFramework(record.command)) return true;
    if (
      tokensOf(record.command).some((token) =>
        DEV_RUNNER_NAMES.has(baseNameOf(token).toLowerCase()),
      )
    ) {
      return true;
    }
    if (runtimeScriptInsideProject(record)) return true;
    if (executableInsideProject(record)) return true;
    return false;
  }

  // Unrecognized ancestors normally stop root climbing. A protected ancestor
  // (database, configured process, other-user, system path, protected port,
  // ...) must stay in the group so the group protection check blocks the
  // service instead of hiding it.
  function recordIsProtectedAncestor(record) {
    for (const raw of listeners) {
      if (!raw || raw.pid !== record.pid) continue;
      if (!Number.isSafeInteger(raw.port)) continue;
      if (
        raw.port < 1024 ||
        dshPorts.has(raw.port) ||
        protectedPorts.has(raw.port)
      ) {
        return true;
      }
    }
    if (
      currentUid !== null &&
      Number.isSafeInteger(record.uid) &&
      record.uid !== currentUid
    ) {
      return true;
    }
    if (signatureForNames(recordSignatureNames(record))) return true;
    if (recordHasProtectedName(record)) return true;

    const cwd = normalizePath(cwdOf(record.pid));
    if (cwd) {
      if (protectedCwdDirs.some((dir) => isWithin(cwd, dir))) return true;
      if (isApplicationsPath(cwd) || isSystemPath(cwd)) return true;
    }
    const executable = normalizePath(record.executable);
    if (
      executable &&
      !isProjectCwd(cwd) &&
      (isSystemPath(executable) || isApplicationsPath(executable))
    ) {
      return true;
    }
    return false;
  }

  const boundaryMemo = new Map();
  const boundaryVisiting = new Set();

  // Root climbing stops at PID 1, DSH itself, GUI/terminal applications, real
  // shells, and unrecognized non-shell ancestors (shared daemons/supervisors
  // or unknown wrappers). Recognized single dev launchers own their tree even
  // across subdirectories. A non-interactive `-c` shell wrapper belongs to
  // the surrounding service when its parent is itself a service process; this
  // recurses so nested wrappers are traversed at any depth.
  function isBoundary(record) {
    if (!record) return true;
    if (boundaryMemo.has(record.pid)) return boundaryMemo.get(record.pid);
    if (boundaryVisiting.has(record.pid)) return true; // parent-cycle guard
    boundaryVisiting.add(record.pid);

    let boundary;
    if (record.pid <= 1) boundary = true;
    else if (isDshPid(record.pid) || hasDshPathSignal(record)) boundary = true;
    else if (isGuiApplicationPath(record.executable)) boundary = true;
    else if (isShellRecord(record)) {
      const parent = byPid.get(record.ppid);
      boundary = !(isCommandShell(record) && parent && !isBoundary(parent));
    } else if (isRecognizedDevLauncher(record)) {
      boundary = false;
    } else if (recordIsProtectedAncestor(record)) {
      boundary = false;
    } else {
      boundary = true;
    }

    boundaryVisiting.delete(record.pid);
    boundaryMemo.set(record.pid, boundary);
    return boundary;
  }

  function findRootPid(startPid) {
    let root = startPid;
    let cursor = byPid.get(startPid);
    const seen = new Set([startPid]);
    while (cursor) {
      const ppid = cursor.ppid;
      if (!isPid(ppid) || seen.has(ppid)) break;
      const parent = byPid.get(ppid);
      if (!parent) break;
      if (isBoundary(parent)) break;
      root = ppid;
      seen.add(ppid);
      cursor = parent;
    }
    return root;
  }

  function collectGroupPids(rootPid) {
    const seen = new Set([rootPid]);
    const extras = [];
    const queue = [rootPid];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const kids = children.get(queue[cursor]);
      if (!kids) continue;
      for (const childPid of kids) {
        if (seen.has(childPid)) continue;
        const child = byPid.get(childPid);
        if (!child) continue;
        // DSH's own processes are a hard boundary. Every other descendant
        // stays in the tree: a protected descendant must protect the whole
        // service rather than silently be dropped from its pid list.
        if (isStructuralBoundary(child)) continue;
        seen.add(childPid);
        extras.push(childPid);
        queue.push(childPid);
      }
    }
    extras.sort((a, b) => a - b);
    return [rootPid, ...extras];
  }

  function isRuntimeRecord(record) {
    if (!record) return false;
    if (isRuntimeName(baseNameOf(record.executable))) return true;
    const first = tokensOf(record.command)[0];
    return Boolean(first && isRuntimeName(baseNameOf(first)));
  }

  function compareListeners(a, b) {
    if (a.port !== b.port) return a.port - b.port;
    const rankDiff = hostRank(a.host) - hostRank(b.host);
    if (rankDiff !== 0) return rankDiff;
    if (a.host !== b.host) return a.host < b.host ? -1 : 1;
    return a.pid - b.pid;
  }

  function addIgnoredGroup(target, groupListeners, kind, reason) {
    for (const listener of groupListeners) {
      target.push({ port: listener.port, pid: listener.pid, kind, reason });
    }
  }

  const pendingIgnored = [];
  const groups = new Map();

  for (const raw of listeners) {
    if (!raw || typeof raw !== 'object') continue;
    const pid = raw.pid;
    const port = raw.port;
    if (!isPid(pid)) continue;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) continue;

    const record = byPid.get(pid);
    if (!record) {
      pendingIgnored.push({ port, pid, kind: 'other', reason: 'no-process' });
      continue;
    }

    const listener = {
      pid,
      port,
      host: typeof raw.host === 'string' ? raw.host.trim() : '',
      command: typeof raw.command === 'string' ? raw.command : '',
      user: typeof raw.user === 'string' ? raw.user : '',
    };

    const rootPid = findRootPid(pid);
    let group = groups.get(rootPid);
    if (!group) {
      group = [];
      groups.set(rootPid, group);
    }
    group.push(listener);
  }

  const services = [];
  const ignored = [...pendingIgnored];

  for (const [rootPid, groupListeners] of groups) {
    const rootRecord = byPid.get(rootPid);
    const groupPidSet = new Set(collectGroupPids(rootPid));
    // A listener is always part of its own group, even in the unusual case
    // where it is a structural boundary (e.g. a DSH helper descendant).
    for (const listener of groupListeners) groupPidSet.add(listener.pid);
    const groupPids = [
      rootPid,
      ...[...groupPidSet].filter((pid) => pid !== rootPid).sort((a, b) => a - b),
    ];
    const records = groupPids.map((pid) => byPid.get(pid)).filter(Boolean);
    const orderedListeners = [...groupListeners].sort(compareListeners);
    const primaryListener = orderedListeners[0];
    const contextPids = new Set([rootPid, ...groupListeners.map((l) => l.pid)]);

    // --- Protection first: the allow-list is only ever built from what
    // remains after every protection check.
    let protection = null;

    if (groupPids.includes(1)) protection = 'pid-1';
    if (!protection && records.some((record) => record.pid === currentPid)) {
      protection = 'dsh-runtime';
    }
    if (!protection && records.some((record) => currentAncestors.has(record.pid))) {
      protection = 'dsh-ancestor';
    }
    if (!protection && groupListeners.some((listener) => dshPorts.has(listener.port))) {
      protection = 'dsh-port';
    }
    if (!protection && records.some((record) => hasDshPathSignal(record))) {
      protection = 'dsh-dir';
    }

    if (!protection && currentUid !== null) {
      const mismatchedUser = records.some(
        (record) => Number.isSafeInteger(record.uid) && record.uid !== currentUid,
      );
      // currentUid === null is handled later as "other"; never treat that as
      // an ownership match.
      if (mismatchedUser) protection = 'other-user';
    }

    if (!protection && groupListeners.some((listener) => listener.port < 1024)) {
      protection = 'low-port';
    }
    if (
      !protection &&
      groupListeners.some((listener) => protectedPorts.has(listener.port))
    ) {
      protection = 'protected-port';
    }
    if (!protection && groupHasProtectedName(records, groupListeners)) {
      protection = 'protected-process';
    }
    if (!protection) {
      for (const pid of groupPids) {
        const cwd = normalizePath(cwdOf(pid));
        if (cwd && protectedCwdDirs.some((dir) => isWithin(cwd, dir))) {
          protection = 'protected-cwd';
          break;
        }
      }
    }
    if (!protection) {
      for (const record of records) {
        const found = signatureForNames(recordSignatureNames(record));
        if (found) {
          protection = found;
          break;
        }
      }
    }
    if (!protection) {
      for (const listener of groupListeners) {
        const found = signatureForNames([listener.command]);
        if (found) {
          protection = found;
          break;
        }
      }
    }
    if (!protection) {
      for (const record of records) {
        const cwd = normalizePath(cwdOf(record.pid));
        if (cwd) {
          if (isApplicationsPath(cwd)) {
            protection = 'applications';
            break;
          }
          if (isSystemPath(cwd)) {
            protection = 'system-path';
            break;
          }
        }
        if (cwd || contextPids.has(record.pid)) {
          const executable = normalizePath(record.executable);
          if (executable && !isProjectCwd(cwd)) {
            if (isApplicationsPath(executable)) {
              protection = 'applications';
              break;
            }
            if (isSystemPath(executable)) {
              protection = 'system-path';
              break;
            }
          }
        }
      }
    }

    if (protection) {
      addIgnoredGroup(ignored, groupListeners, 'protected', protection);
      continue;
    }

    // --- Other (non-protected) dispositions.
    if (currentUid === null || records.some((record) => !Number.isSafeInteger(record.uid))) {
      addIgnoredGroup(ignored, groupListeners, 'other', 'user-unknown');
      continue;
    }
    if (records.some((record) => record.uid !== currentUid)) {
      addIgnoredGroup(ignored, groupListeners, 'protected', 'other-user');
      continue;
    }

    const rootStartedAt = isFiniteNumber(rootRecord?.startedAt)
      ? rootRecord.startedAt
      : null;
    let listenerStartedAt = null;
    for (const listener of orderedListeners) {
      const record = byPid.get(listener.pid);
      if (record && isFiniteNumber(record.startedAt)) {
        listenerStartedAt = record.startedAt;
        break;
      }
    }
    const startedAt = rootStartedAt ?? listenerStartedAt;
    if (startedAt === null) {
      addIgnoredGroup(ignored, groupListeners, 'other', 'start-unavailable');
      continue;
    }

    // The launch root's own cwd is what a restart must run in (for example
    // `npm run dev` at the monorepo root launches Vite in `mono/web`). Keep
    // the listener-first choice as the display cwd, but record the root cwd
    // separately for recipe inference.
    const rootCwdRaw = cwdOf(rootPid);
    const rootCwd = normalizePath(rootCwdRaw);
    const cwdOrder = [];
    for (const listener of orderedListeners) cwdOrder.push(listener.pid);
    cwdOrder.push(rootPid, ...groupPids);
    let cwd = null;
    let sawCwd = false;
    for (const pid of cwdOrder) {
      const raw = cwdOf(pid);
      if (typeof raw === 'string' && raw.length > 0) {
        sawCwd = true;
        const normalized = normalizePath(raw);
        if (normalized) {
          cwd = normalized;
          break;
        }
      }
    }
    if (!cwd) {
      addIgnoredGroup(ignored, groupListeners, 'other', sawCwd ? 'cwd-not-project' : 'no-cwd');
      continue;
    }
    if (!isProjectCwd(cwd)) {
      addIgnoredGroup(ignored, groupListeners, 'other', 'cwd-not-project');
      continue;
    }

    // --- Project name and framework evidence.
    let projectName = '';
    let projectFramework = null;
    // Task 5's map is keyed by cwd. Accept a pid-keyed entry too so a caller
    // that resolves metadata per listener/root can still pass it through.
    let info = mapGet(projectInfos, cwd);
    if (!info) info = mapGet(projectInfos, primaryListener.pid);
    if (!info) info = mapGet(projectInfos, rootPid);
    if (info && typeof info === 'object') {
      if (typeof info.name === 'string' && info.name.trim().length > 0) {
        projectName = info.name.trim();
      }
      if (typeof info.framework === 'string' && info.framework.trim().length > 0) {
        projectFramework = info.framework.trim();
      }
    }
    if (!projectName) projectName = baseNameOf(cwd) || UNNAMED_PROJECT;

    const evidenceOrder = [];
    for (const listener of orderedListeners) evidenceOrder.push(listener.pid);
    evidenceOrder.push(rootPid, ...groupPids);
    const seenEvidencePids = new Set();

    let commandFramework = null;
    let packageScript = null;
    for (const pid of evidenceOrder) {
      if (seenEvidencePids.has(pid)) continue;
      seenEvidencePids.add(pid);
      const record = byPid.get(pid);
      if (!record) continue;
      if (!commandFramework) {
        const detected = detectCommandFramework(record.command);
        if (detected) commandFramework = detected;
      }
      if (!packageScript) {
        const script = packageManagerDevScript(record.command);
        if (script) packageScript = script;
      }
    }

    const hasRuntime = records.some((record) => isRuntimeRecord(record));
    const scriptEvidence = Boolean(packageScript && hasRuntime);
    if (!commandFramework && !projectFramework && !scriptEvidence) {
      addIgnoredGroup(ignored, groupListeners, 'other', 'no-dev-evidence');
      continue;
    }

    const framework = commandFramework ?? projectFramework ?? null;
    // high: the command line names a framework, or a known package-manager
    // dev script runs with a real runtime in the tree. medium: evidence only
    // comes from the project's dependency metadata.
    let confidence;
    if (commandFramework) confidence = 'high';
    else if (scriptEvidence) confidence = 'high';
    else confidence = 'medium';

    // --- Build the actionable service DTO.
    const ports = [...new Set(groupListeners.map((listener) => listener.port))].sort(
      (a, b) => a - b,
    );
    const primaryPort = ports[0];
    const host = primaryListener.host;

    let memoryKb = 0;
    const counted = new Set();
    for (const pid of groupPids) {
      if (counted.has(pid)) continue;
      counted.add(pid);
      const record = byPid.get(pid);
      if (record && isFiniteNumber(record.rssKb) && record.rssKb > 0) {
        memoryKb += record.rssKb;
      }
    }

    const primaryRecord = byPid.get(primaryListener.pid);
    let command = typeof rootRecord?.command === 'string' ? rootRecord.command : '';
    if (!command && typeof primaryRecord?.command === 'string') {
      command = primaryRecord.command;
    }
    let executable =
      typeof rootRecord?.executable === 'string' ? rootRecord.executable : '';
    if (!executable && typeof primaryRecord?.executable === 'string') {
      executable = primaryRecord.executable;
    }

    services.push({
      targetId: serviceTargetId({ rootPid, startedAt, ports }),
      rootPid,
      pids: groupPids,
      cwd,
      launchCwd: rootCwd ?? cwd,
      projectName,
      framework,
      ports,
      primaryPort,
      host,
      url: urlForHost(primaryPort, host),
      memoryKb,
      startedAt,
      command,
      executable,
      confidence,
    });
  }

  services.sort((a, b) => a.primaryPort - b.primaryPort || a.rootPid - b.rootPid);

  const seenIgnored = new Set();
  const uniqueIgnored = [];
  for (const entry of ignored) {
    const key = `${entry.port}\0${entry.pid}\0${entry.kind}\0${entry.reason}`;
    if (seenIgnored.has(key)) continue;
    seenIgnored.add(key);
    uniqueIgnored.push(entry);
  }
  uniqueIgnored.sort(
    (a, b) =>
      a.port - b.port ||
      a.pid - b.pid ||
      (a.kind === b.kind ? 0 : a.kind < b.kind ? -1 : 1) ||
      (a.reason === b.reason ? 0 : a.reason < b.reason ? -1 : 1),
  );

  return { services, ignored: uniqueIgnored };
}
