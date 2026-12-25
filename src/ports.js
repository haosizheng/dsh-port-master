// Port probes and port-change strategy.
//
// isPortFree briefly binds both loopback addresses and closes immediately.
// choosePort only finds a free neighbour; it never touches the occupant.
// applyPortOverride only edits argv for launch shapes whose port flag is known
// to work. Unknown frameworks (and unrecognised launch shapes) get env.PORT
// alone: the caller must still observe the real listener before showing a URL.

import net from 'node:net';

const DEFAULT_SPAN = 20;
const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];
// Binding ::1 fails on systems without IPv6. Those failures mean "not
// applicable", not "occupied". Every other error is treated as not free.
const IPV6_UNAVAILABLE_CODES = new Set([
  'EAFNOSUPPORT',
  'EADDRNOTAVAIL',
  'EPROTONOSUPPORT',
  'ENETUNREACH',
]);

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidPortText(value) {
  return typeof value === 'string' && /^\d{1,5}$/.test(value) && isValidPort(Number(value));
}

function probeLoopback(host, port) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (free) => {
      if (settled) return;
      settled = true;
      resolve(free);
    };

    let server;
    try {
      server = net.createServer();
    } catch {
      finish(false);
      return;
    }

    server.once('error', (error) => {
      if (
        host === '::1' &&
        error &&
        typeof error.code === 'string' &&
        IPV6_UNAVAILABLE_CODES.has(error.code)
      ) {
        finish(true);
        return;
      }
      finish(false);
    });

    try {
      server.listen({ host, port, exclusive: true }, () => {
        server.close((closeError) => {
          // A failed close would leave the probe socket holding the port.
          finish(!closeError);
        });
      });
    } catch {
      finish(false);
    }
  });
}

/**
 * Whether a TCP port can be bound on both 127.0.0.1 and ::1 right now. The
 * probe sockets are closed before the promise settles. Invalid ports are
 * reported as not free.
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export async function isPortFree(port) {
  if (!isValidPort(port)) return false;
  const results = await Promise.all(
    LOOPBACK_HOSTS.map((host) => probeLoopback(host, port)),
  );
  return results.every(Boolean);
}

function blockedPortSet(blockedPorts) {
  const blocked = new Set();
  if (blockedPorts === null || blockedPorts === undefined) return blocked;
  if (typeof blockedPorts === 'string') return blocked;
  if (typeof blockedPorts[Symbol.iterator] !== 'function') return blocked;
  for (const value of blockedPorts) {
    if (isValidPort(value)) blocked.add(value);
  }
  return blocked;
}

/**
 * First free candidate at originalPort or within `span` ports above it,
 * skipping blocked (for example configured-protected) ports entirely.
 * `isFree` defaults to isPortFree and may be async; a throwing probe is
 * treated as "not free" and the search continues.
 *
 * @param {{originalPort:number, blockedPorts?:Iterable<number>,
 *   isFree?:(port:number)=>boolean|Promise<boolean>, span?:number}} input
 * @returns {Promise<number|null>}
 */
export async function choosePort({
  originalPort,
  blockedPorts = [],
  isFree = isPortFree,
  span = DEFAULT_SPAN,
} = {}) {
  if (!isValidPort(originalPort)) return null;
  const blocked = blockedPortSet(blockedPorts);
  const limit = Number.isFinite(span) && span >= 0 ? Math.floor(span) : DEFAULT_SPAN;
  const last = Math.min(65535, originalPort + limit);

  for (let candidate = originalPort; candidate <= last; candidate += 1) {
    if (blocked.has(candidate)) continue;
    let free = false;
    try {
      free = Boolean(await isFree(candidate));
    } catch {
      free = false;
    }
    if (free) return candidate;
  }
  return null;
}

// --- shape recognition for overrides --------------------------------------

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const WRAPPED_PACKAGE_MANAGERS = new Map([
  ['npm-cli.js', 'npm'],
  ['npm.cjs', 'npm'],
  ['pnpm.cjs', 'pnpm'],
  ['pnpm.mjs', 'pnpm'],
  ['pnpm.js', 'pnpm'],
  ['yarn.js', 'yarn'],
  ['yarn.cjs', 'yarn'],
  ['yarn.mjs', 'yarn'],
]);
const NON_SCRIPT_SUBCOMMANDS = new Set([
  'add', 'audit', 'bin', 'cache', 'config', 'create', 'dlx', 'env', 'exec',
  'get', 'global', 'help', 'i', 'import', 'info', 'init', 'install', 'link',
  'list', 'login', 'logout', 'ls', 'node', 'outdated', 'pack', 'patch',
  'patch-commit', 'pm', 'prune', 'publish', 'rebuild', 'remove', 'rm', 'root',
  'run', 'run-script', 'set', 'setup', 'store', 'uninstall', 'unlink', 'up',
  'update', 'upgrade', 'version', 'view', 'whoami', 'why', 'workspace',
  'workspaces', 'x',
]);
const SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:_.@+-]*$/;

function baseName(token) {
  if (typeof token !== 'string') return '';
  const slash = token.lastIndexOf('/');
  return slash >= 0 ? token.slice(slash + 1) : token;
}

function executableName(token) {
  return baseName(token).toLowerCase();
}

function isNodeBinary(token) {
  const name = executableName(token);
  return name === 'node' || name === 'nodejs';
}

function isPythonBinary(token) {
  return /^python(?:\d+(?:\.\d+)*)?$/.test(executableName(token));
}

function isCliScript(token, name) {
  const base = executableName(token);
  return base === name || base === `${name}.js` || base === `${name}.cjs` || base === `${name}.mjs`;
}

// Index of the first argument after a package-manager script name, or -1.
function scriptArgsStart(argv) {
  const first = executableName(argv[0]);
  let manager = null;
  let offset = 0;
  if (PACKAGE_MANAGERS.has(first)) {
    manager = first;
    offset = 1;
  } else if (isNodeBinary(argv[0]) && argv.length > 1) {
    manager = WRAPPED_PACKAGE_MANAGERS.get(executableName(argv[1])) ?? null;
    offset = 2;
  }
  if (!manager) return -1;

  const verb = argv[offset];
  if (typeof verb !== 'string' || verb.length === 0) return -1;

  if (verb === 'run' || verb === 'run-script') {
    const script = argv[offset + 1];
    if (typeof script !== 'string' || !SCRIPT_NAME_RE.test(script)) return -1;
    return offset + 2;
  }
  if (manager === 'npm') {
    if (verb === 'start' || verb === 'restart' || verb === 'test') return offset + 1;
    return -1;
  }
  if (verb.startsWith('-') || NON_SCRIPT_SUBCOMMANDS.has(verb)) return -1;
  if (!SCRIPT_NAME_RE.test(verb)) return -1;
  return offset + 1;
}

// Index of the first argument after `vite`, or -1.
function viteArgsStart(argv) {
  if (executableName(argv[0]) === 'vite') return 1;
  if (isNodeBinary(argv[0]) && argv.length > 1 && isCliScript(argv[1], 'vite')) {
    return 2;
  }
  return -1;
}

// Index of the first argument after `next dev` / `next start`, or -1.
function nextArgsStart(argv) {
  let start = -1;
  if (executableName(argv[0]) === 'next') start = 1;
  else if (isNodeBinary(argv[0]) && argv.length > 1 && isCliScript(argv[1], 'next')) {
    start = 2;
  }
  if (start === -1) return -1;
  if (argv[start] !== 'dev' && argv[start] !== 'start') return -1;
  return start + 1;
}

// Index of the first argument after `flask run`, or -1.
function flaskRunArgsStart(argv) {
  let start = -1;
  if (executableName(argv[0]) === 'flask') start = 1;
  else if (isPythonBinary(argv[0])) {
    if (argv[1] === '-m' && executableName(argv[2]) === 'flask') start = 3;
    else if (isCliScript(argv[1] ?? '', 'flask')) start = 2;
  }
  if (start === -1 || argv[start] !== 'run') return -1;
  return start + 1;
}

// Index of the first argument after `python -m http.server`, or -1.
function httpServerArgsStart(argv) {
  if (!isPythonBinary(argv[0])) return -1;
  if (argv[1] !== '-m' || argv[2] !== 'http.server') return -1;
  return 3;
}

// Index of the first argument after the uvicorn CLI, or -1.
function uvicornArgsStart(argv) {
  if (executableName(argv[0]) === 'uvicorn') return 1;
  if (isPythonBinary(argv[0])) {
    if (argv[1] === '-m' && executableName(argv[2]) === 'uvicorn') return 3;
    if (isCliScript(argv[1] ?? '', 'uvicorn')) return 2;
  }
  return -1;
}

// Replace every occurrence of the given port flags (separated or `=`-joined)
// at or after startIndex. Returns the new argv and whether anything matched.
function replacePortFlags(argv, startIndex, flagNames, targetPort) {
  const result = argv.slice();
  let replaced = false;
  for (let index = startIndex; index < result.length; index += 1) {
    const token = result[index];
    for (const name of flagNames) {
      if (token === name) {
        const value = result[index + 1];
        if (isValidPortText(value)) {
          result[index + 1] = String(targetPort);
          replaced = true;
          index += 1;
        }
        break;
      }
      if (token.startsWith(`${name}=`)) {
        result[index] = `${name}=${targetPort}`;
        replaced = true;
        break;
      }
    }
  }
  return { argv: result, replaced };
}

// Replace the positional port of python -m http.server, or append one. Returns
// null for a tail we do not recognise so the caller can fall back to env.PORT.
function overrideHttpServerPort(argv, startIndex, targetPort) {
  const result = argv.slice();
  let portIndex = -1;
  let index = startIndex;
  while (index < result.length) {
    const token = result[index];
    if (
      token === '--bind' ||
      token === '-b' ||
      token === '--directory' ||
      token === '-d'
    ) {
      if (index + 1 >= result.length) return null;
      index += 2;
      continue;
    }
    if (
      /^--(?:bind|directory)=/.test(token) ||
      /^-(?:b|d)=/.test(token)
    ) {
      index += 1;
      continue;
    }
    if (/^\d+$/.test(token)) {
      if (portIndex !== -1 || !isValidPortText(token)) return null;
      portIndex = index;
      index += 1;
      continue;
    }
    return null;
  }

  if (portIndex !== -1) {
    result[portIndex] = String(targetPort);
    return result;
  }
  return [...argv, String(targetPort)];
}

/**
 * Apply a target port using an argv flag only when the framework and launch
 * shape make that flag safe. Every other case returns argv unchanged with
 * env.PORT set. The returned argv is always a new array.
 *
 * @param {{argv:string[], framework:string|null|undefined,
 *   originalPort:number, targetPort:number}} input
 * @returns {{argv:string[], env:Record<string,string>, strategy:'argv'|'env'|'unchanged'}}
 */
export function applyPortOverride({
  argv,
  framework,
  originalPort,
  targetPort,
} = {}) {
  if (!Array.isArray(argv) || argv.some((token) => typeof token !== 'string')) {
    throw new TypeError('argv must be an array of strings');
  }
  if (!isValidPort(targetPort)) {
    throw new RangeError('targetPort must be an integer between 1 and 65535');
  }

  if (targetPort === originalPort) {
    return { argv: argv.slice(), env: {}, strategy: 'unchanged' };
  }

  const fw = typeof framework === 'string' ? framework.trim().toLowerCase() : '';
  let next = null;

  // Vite and Next behind package-manager scripts: forwarded arguments need
  // the `--` separator exactly once.
  if (fw === 'vite' || fw === 'next') {
    const start = scriptArgsStart(argv);
    if (start !== -1) {
      const flagNames = fw === 'next' ? ['--port', '-p'] : ['--port'];
      const replaced = replacePortFlags(argv, start, flagNames, targetPort);
      if (replaced.replaced) next = replaced.argv;
      else if (argv.includes('--', start)) next = [...argv, '--port', String(targetPort)];
      else next = [...argv, '--', '--port', String(targetPort)];
    }
  }

  if (!next && fw === 'vite') {
    const start = viteArgsStart(argv);
    if (start !== -1) {
      const replaced = replacePortFlags(argv, start, ['--port'], targetPort);
      next = replaced.replaced
        ? replaced.argv
        : [...argv, '--port', String(targetPort)];
    }
  }

  if (!next && fw === 'next') {
    const start = nextArgsStart(argv);
    if (start !== -1) {
      const replaced = replacePortFlags(
        argv,
        start,
        ['--port', '-p'],
        targetPort,
      );
      next = replaced.replaced
        ? replaced.argv
        : [...argv, '--port', String(targetPort)];
    }
  }

  if (!next && fw === 'flask') {
    const start = flaskRunArgsStart(argv);
    if (start !== -1) {
      const replaced = replacePortFlags(argv, start, ['--port'], targetPort);
      next = replaced.replaced
        ? replaced.argv
        : [...argv, '--port', String(targetPort)];
    }
  }

  if (!next && fw === 'http.server') {
    const start = httpServerArgsStart(argv);
    if (start !== -1) next = overrideHttpServerPort(argv, start, targetPort);
  }

  if (!next && fw === 'uvicorn') {
    const start = uvicornArgsStart(argv);
    if (start !== -1) {
      const replaced = replacePortFlags(argv, start, ['--port'], targetPort);
      next = replaced.replaced
        ? replaced.argv
        : [...argv, '--port', String(targetPort)];
    }
  }

  if (next) return { argv: next, env: {}, strategy: 'argv' };
  return {
    argv: argv.slice(),
    env: { PORT: String(targetPort) },
    strategy: 'env',
  };
}
