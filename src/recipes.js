// Launch recipes: a deterministic, secret-safe restart record.
//
// A managed launch has exact argv, so recipeFromLaunch only validates and
// fingerprints it. An external launch is known only through `ps command=`,
// which concatenates argv with spaces and loses quoting. inferRecipeFromService
// therefore accepts only a small set of unambiguous launch shapes and refuses
// everything else instead of guessing a command that might do something else.
//
// Pure module: no I/O, no shell, no environment capture.

import { createHash } from 'node:crypto';
import path from 'node:path';

const RECIPE_VERSION = 1;
const RECIPE_ID_HEX_LENGTH = 24;
const REDACTED = '***';
const MAX_ARGV_ITEM_LENGTH = 16_384;
const MAX_INFERRED_COMMAND_LENGTH = 4096;

// --- shared validation / naming -------------------------------------------

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isValidPortText(value) {
  return typeof value === 'string' && /^\d{1,5}$/.test(value) && isValidPort(Number(value));
}

function normalizeCwd(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    return null;
  }
  if (!path.isAbsolute(value)) return null;
  return path.resolve(value);
}

function normalizeFramework(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function recipeIdFor(cwd, argv) {
  return createHash('sha256')
    .update(JSON.stringify([cwd, argv]))
    .digest('hex')
    .slice(0, RECIPE_ID_HEX_LENGTH);
}

// --- sensitivity and redaction ---------------------------------------------

// Word-bounded flag-name fragments. `--tokenizer` and `--author` must not match.
const SENSITIVE_NAME_RE =
  /(?:^|[-_])(token|secret|password|passwd|api[-_]?key|authorization|auth|cookie)(?=$|[-_])/;

function normalizeName(name) {
  return String(name)
    .replace(/^[-]+/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[.\s]+/g, '-')
    .toLowerCase();
}

function isSensitiveName(name) {
  return SENSITIVE_NAME_RE.test(normalizeName(name));
}

function parseFlagToken(token) {
  if (typeof token !== 'string' || token.length < 2 || token[0] !== '-') return null;
  if (token === '--' || token === '-' || token.startsWith('---')) return null;
  const equals = token.indexOf('=');
  return {
    rawName: equals > 0 ? token.slice(0, equals) : token,
    value: equals > 0 ? token.slice(equals + 1) : null,
    hasInline: equals > 0,
  };
}

const TOKEN_PREFIX_RE =
  /^(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30,})$/;
const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function shannonEntropy(text) {
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

// "Obvious token-like" values only: known key prefixes, JWTs, and long
// random-looking opaque strings. Long paths and ordinary flag names are not
// flagged (a false positive only disables restart, but noise is still noise).
function looksLikeHighEntropyToken(value) {
  if (value.length < 24 || value.length > 4096) return false;
  if (/[/\\]/.test(value)) return false;
  if (!/^[A-Za-z0-9+/_.=-]+$/.test(value)) return false;
  if (/^[0-9a-fA-F]{32,}$/.test(value)) return true;
  let classes = 0;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/[0-9]/.test(value)) classes += 1;
  if (classes < 2) return false;
  return shannonEntropy(value) >= 4.0;
}

function looksLikeTokenValue(value) {
  if (typeof value !== 'string' || value.length < 8) return false;
  if (TOKEN_PREFIX_RE.test(value)) return true;
  if (JWT_RE.test(value)) return true;
  if (value.startsWith('-----BEGIN ') && value.includes('PRIVATE KEY-----')) return true;
  return looksLikeHighEntropyToken(value);
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function queryLooksSensitive(token) {
  const queryStart = token.indexOf('?');
  if (queryStart < 0) return false;
  const query = token.slice(queryStart + 1).split('#')[0];
  for (const pair of query.split('&')) {
    const equals = pair.indexOf('=');
    if (equals <= 0) continue;
    if (equals === pair.length - 1) continue;
    if (isSensitiveName(safeDecode(pair.slice(0, equals)))) return true;
  }
  return false;
}

function urlLooksSensitive(token) {
  if (!URL_SCHEME_RE.test(token)) return false;
  const authority = token.slice(token.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  if (authority.lastIndexOf('@') > 0) return true;
  return queryLooksSensitive(token);
}

function redactUrlToken(token) {
  let output = token.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i,
    `$1${REDACTED}@`,
  );
  output = output.replace(/([?&])([^=&#]+)=([^&#]*)/g, (whole, separator, rawKey, value) => {
    if (value.length === 0) return whole;
    if (!isSensitiveName(safeDecode(rawKey))) return whole;
    return `${separator}${rawKey}=${REDACTED}`;
  });
  return output;
}

const HEADER_VALUE_RE = /(?:^|[\s,;])(?:authorization|cookie|set-cookie)\s*:/i;
const BEARER_VALUE_RE = /(?:^|\s)bearer\s+\S/i;
const MAX_VALUE_INSPECTION_DEPTH = 8;

// Inspect a token or value slot for credential material. Values can be
// assignments themselves (`DATABASE_URL=...`) or flag values
// (`--url=...`, `--header=...`), so descend through the part after '=' a
// bounded number of times instead of only checking a token's prefix.
function textLooksSensitive(text, depth = 0) {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (depth > MAX_VALUE_INSPECTION_DEPTH) return false;

  if (HEADER_VALUE_RE.test(text)) return true;
  if (BEARER_VALUE_RE.test(text)) return true;
  if (queryLooksSensitive(text)) return true;
  if (URL_SCHEME_RE.test(text) && urlLooksSensitive(text)) return true;

  const equals = text.indexOf('=');
  if (equals > 0 && equals < text.length - 1) {
    const name = text.slice(0, equals);
    const value = text.slice(equals + 1);
    if (isSensitiveName(name)) return true;
    if (textLooksSensitive(value, depth + 1)) return true;
  }

  return looksLikeTokenValue(text);
}

/**
 * Whether argv looks like it carries a credential. This only disables saving
 * and restart; it never gates stopping a service.
 * @param {string[]} argv
 * @returns {boolean}
 */
export function isSensitiveArgv(argv) {
  if (!Array.isArray(argv)) return false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== 'string' || token.length === 0) continue;

    if (/^bearer$/i.test(token) && index + 1 < argv.length) return true;

    const flag = parseFlagToken(token);
    if (flag && isSensitiveName(flag.rawName)) {
      if (flag.hasInline) {
        if (flag.value.length > 0) return true;
      } else if (index + 1 < argv.length) {
        // The next token is the value position. Being conservative here only
        // costs a restart option, never a secret.
        return true;
      }
    }

    // Covers header/Bearer syntax, credential URLs, sensitive query names,
    // env-style assignments and secrets embedded in flag values.
    if (textLooksSensitive(token)) return true;
  }
  return false;
}

/**
 * A display-safe copy of argv: secret-ish flag values, high-entropy values,
 * credential URLs and sensitive query values are masked. The input is never
 * mutated and no original secret value survives in the result.
 * @param {string[]} argv
 * @returns {string[]}
 */
export function redactArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const output = argv.map((token) => (typeof token === 'string' ? token : String(token ?? '')));

  for (let index = 0; index < output.length; index += 1) {
    if (typeof argv[index] !== 'string') continue;
    const token = output[index];

    // Header-shaped arguments can carry a bearer credential without any
    // secret-ish flag name (`curl -H 'Authorization: Bearer ...'`).
    if (/^bearer$/i.test(token) && index + 1 < output.length) {
      output[index + 1] = REDACTED;
      index += 1;
      continue;
    }
    const header = /^(authorization|cookie|set-cookie)(\s*:)([\s\S]*)$/i.exec(token);
    if (header) {
      const rest = header[3].trim();
      if (rest.length > 0) {
        output[index] = `${header[1]}${header[2]} ${REDACTED}`;
        if (/^bearer$/i.test(rest) && index + 1 < output.length) {
          output[index + 1] = REDACTED;
          index += 1;
        }
      } else if (
        index + 1 < output.length &&
        !/^bearer$/i.test(output[index + 1])
      ) {
        // `Authorization:` with the credential in the next argv token. The
        // Bearer-word chain is left to the bearer branch below.
        output[index + 1] = REDACTED;
        index += 1;
      }
      continue;
    }

    const flag = parseFlagToken(token);
    if (flag) {
      if (isSensitiveName(flag.rawName)) {
        if (flag.hasInline) {
          output[index] = `${flag.rawName}=${REDACTED}`;
        } else if (index + 1 < output.length) {
          output[index + 1] = REDACTED;
          index += 1;
        }
        continue;
      }
      if (flag.hasInline && flag.value && textLooksSensitive(flag.value)) {
        output[index] = `${flag.rawName}=${REDACTED}`;
        continue;
      }
      // Not masked by flag name or inline value alone: fall through so the
      // shared assignment/URL/query checks can still detect credential
      // material embedded in the whole token.
    }

    const equals = token.indexOf('=');
    if (equals > 0) {
      const name = token.slice(0, equals);
      const value = token.slice(equals + 1);
      if (value.length > 0 && (isSensitiveName(name) || textLooksSensitive(value))) {
        output[index] = `${name}=${REDACTED}`;
        continue;
      }
    }

    if (URL_SCHEME_RE.test(token) && urlLooksSensitive(token)) {
      output[index] = redactUrlToken(token);
      continue;
    }
    if (textLooksSensitive(token)) {
      output[index] = REDACTED;
    }
  }

  return output;
}

// --- recipe construction ----------------------------------------------------

/**
 * Build the single canonical recipe shape from an exact (managed) launch.
 * @param {{cwd:string, projectName?:string, argv:string[], port:number,
 *   framework?:string|null, source:'managed'|'external', now?:number}} launch
 * @returns {{ok:true, recipe:object}|{ok:false, reason:string}}
 */
export function recipeFromLaunch(launch = {}) {
  const {
    cwd: rawCwd,
    projectName,
    argv,
    port,
    framework,
    source,
    now = Date.now(),
  } = launch ?? {};

  const cwd = normalizeCwd(rawCwd);
  if (!cwd) return { ok: false, reason: 'cwd-missing' };

  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 512) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (
    argv.some(
      (item) =>
        typeof item !== 'string' ||
        item.length > MAX_ARGV_ITEM_LENGTH ||
        item.includes('\0'),
    )
  ) {
    return { ok: false, reason: 'invalid-input' };
  }
  // Empty arguments after argv[0] are legitimate (`--title ''`); only the
  // executable itself cannot be empty.
  if (argv[0].length === 0) return { ok: false, reason: 'invalid-input' };
  if (!isValidPort(port)) return { ok: false, reason: 'invalid-input' };
  if (source !== 'managed' && source !== 'external') {
    return { ok: false, reason: 'invalid-input' };
  }
  const normalizedFramework = normalizeFramework(framework);
  if (normalizedFramework === undefined) return { ok: false, reason: 'invalid-input' };
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (
    projectName !== undefined &&
    projectName !== null &&
    typeof projectName !== 'string'
  ) {
    return { ok: false, reason: 'invalid-input' };
  }

  if (isSensitiveArgv(argv)) return { ok: false, reason: 'sensitive-argv' };

  const argvCopy = argv.slice();
  const project =
    typeof projectName === 'string' && projectName.trim().length > 0
      ? projectName
      : path.basename(cwd) || cwd;

  return {
    ok: true,
    recipe: {
      version: RECIPE_VERSION,
      id: recipeIdFor(cwd, argvCopy),
      cwd,
      projectName: project,
      argv: argvCopy,
      port,
      framework: normalizedFramework,
      source,
      createdAt: now,
      lastUsedAt: now,
    },
  };
}

// --- conservative external reconstruction ----------------------------------

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

// Package managers are often started through a Node shebang: `ps` can show
// `node /path/to/npm-cli.js run dev` on some installations.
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

// pnpm/yarn/bun allow `pm <script>` shorthand. Anything that is actually a
// package-manager builtin must not be mistaken for a script invocation.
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

// The flags we accept in a reconstructed command. Anything outside these
// small, framework-known sets makes the shape ambiguous and is refused.
const VITE_FLAGS = {
  '--port': { kind: 'port' },
  '--host': { kind: 'optional-value' },
  '--strictPort': { kind: 'boolean' },
};
const NEXT_FLAGS = {
  '--port': { kind: 'port' },
  '-p': { kind: 'port' },
  '--hostname': { kind: 'value' },
  '-H': { kind: 'value' },
  '--turbopack': { kind: 'boolean' },
};
const FLASK_FLAGS = {
  '--port': { kind: 'port' },
  '--host': { kind: 'value' },
};
const HTTP_SERVER_FLAGS = {
  '--bind': { kind: 'value' },
  '-b': { kind: 'value' },
  '--directory': { kind: 'value' },
  '-d': { kind: 'value' },
};
// For package-manager scripts we only know that a port flag is a port flag;
// framework-specific extras are accepted only when the framework is Vite or
// Next (the script forms those launch shapes are documented with).
const PORT_ONLY_FLAGS = { '--port': { kind: 'port' } };

// Returns the next index after one known flag, or -1 when the token is not a
// valid occurrence of the supplied flag grammar.
function consumeFlag(tokens, index, specs) {
  const token = tokens[index];
  if (typeof token !== 'string' || !token.startsWith('-') || token === '--') return -1;

  const equals = token.indexOf('=');
  const name = equals > 0 ? token.slice(0, equals) : token;
  const hasInline = equals > 0;
  const inline = hasInline ? token.slice(equals + 1) : null;
  const spec = Object.hasOwn(specs, name) ? specs[name] : null;
  if (!spec) return -1;

  if (spec.kind === 'port') {
    const value = hasInline ? inline : tokens[index + 1];
    if (!isValidPortText(value)) return -1;
    return hasInline ? index + 1 : index + 2;
  }
  if (spec.kind === 'boolean') {
    return hasInline ? -1 : index + 1;
  }
  if (spec.kind === 'optional-value') {
    if (hasInline) return inline.length > 0 ? index + 1 : -1;
    const next = tokens[index + 1];
    if (typeof next === 'string' && next.length > 0 && !next.startsWith('-')) {
      return index + 2;
    }
    return index + 1;
  }
  const value = hasInline ? inline : tokens[index + 1];
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('-')) {
    return -1;
  }
  return hasInline ? index + 1 : index + 2;
}

function validFlagTail(tokens, start, specs) {
  let index = start;
  while (index < tokens.length) {
    const next = consumeFlag(tokens, index, specs);
    if (next === -1) return false;
    index = next;
  }
  return true;
}

function validHttpServerTail(tokens, start) {
  let index = start;
  let portSeen = false;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^\d+$/.test(token)) {
      if (portSeen || !isValidPortText(token)) return false;
      portSeen = true;
      index += 1;
      continue;
    }
    const next = consumeFlag(tokens, index, HTTP_SERVER_FLAGS);
    if (next === -1) return false;
    index = next;
  }
  return true;
}

// Index of the first argument after a package-manager script name, or -1.
function scriptArgsStart(tokens) {
  const first = executableName(tokens[0]);
  let manager = null;
  let offset = 0;
  if (PACKAGE_MANAGERS.has(first)) {
    manager = first;
    offset = 1;
  } else if (isNodeBinary(tokens[0]) && tokens.length > 1) {
    manager = WRAPPED_PACKAGE_MANAGERS.get(executableName(tokens[1])) ?? null;
    offset = 2;
  }
  if (!manager) return -1;

  const args = tokens.slice(offset);
  const verb = args[0];
  if (typeof verb !== 'string' || verb.length === 0) return -1;

  if (verb === 'run' || verb === 'run-script') {
    const script = args[1];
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

// Index of the token right after `vite`, or -1.
function viteCliStart(tokens) {
  if (executableName(tokens[0]) === 'vite') return 1;
  if (isNodeBinary(tokens[0]) && tokens.length > 1 && isCliScript(tokens[1], 'vite')) {
    return 2;
  }
  return -1;
}

// Index of the first argument after `next dev` / `next start`, or -1.
function nextCliArgsStart(tokens) {
  let start = -1;
  if (executableName(tokens[0]) === 'next') start = 1;
  else if (isNodeBinary(tokens[0]) && tokens.length > 1 && isCliScript(tokens[1], 'next')) {
    start = 2;
  }
  if (start === -1) return -1;
  if (tokens[start] !== 'dev' && tokens[start] !== 'start') return -1;
  return start + 1;
}

// Index of the first argument after `flask run`, or -1.
function flaskRunArgsStart(tokens) {
  let start = -1;
  if (executableName(tokens[0]) === 'flask') start = 1;
  else if (isPythonBinary(tokens[0])) {
    if (tokens[1] === '-m' && executableName(tokens[2]) === 'flask') start = 3;
    else if (isCliScript(tokens[1] ?? '', 'flask')) start = 2;
  }
  if (start === -1 || tokens[start] !== 'run') return -1;
  return start + 1;
}

// Index of the first argument after `python -m http.server`, or -1.
function httpServerArgsStart(tokens) {
  if (!isPythonBinary(tokens[0])) return -1;
  if (tokens[1] !== '-m' || tokens[2] !== 'http.server') return -1;
  return 3;
}

function reconstructArgv(tokens, framework) {
  const fw = typeof framework === 'string' ? framework.toLowerCase() : null;

  const scriptStart = scriptArgsStart(tokens);
  if (scriptStart !== -1) {
    // `npm run dev -- --port 3000`: the separator is part of the tail.
    const tailStart = tokens[scriptStart] === '--' ? scriptStart + 1 : scriptStart;
    const specs =
      fw === 'vite' ? VITE_FLAGS : fw === 'next' ? NEXT_FLAGS : PORT_ONLY_FLAGS;
    return validFlagTail(tokens, tailStart, specs) ? tokens.slice() : null;
  }

  const viteStart = viteCliStart(tokens);
  if (viteStart !== -1) {
    return validFlagTail(tokens, viteStart, VITE_FLAGS) ? tokens.slice() : null;
  }

  const nextArgsStart = nextCliArgsStart(tokens);
  if (nextArgsStart !== -1) {
    return validFlagTail(tokens, nextArgsStart, NEXT_FLAGS) ? tokens.slice() : null;
  }

  const flaskArgsStart = flaskRunArgsStart(tokens);
  if (flaskArgsStart !== -1) {
    return validFlagTail(tokens, flaskArgsStart, FLASK_FLAGS) ? tokens.slice() : null;
  }

  const httpStart = httpServerArgsStart(tokens);
  if (httpStart !== -1) {
    return validHttpServerTail(tokens, httpStart) ? tokens.slice() : null;
  }

  // `node server.js` with no arguments: the only node shape that is
  // unambiguously reconstructible without knowing the script.
  if (
    isNodeBinary(tokens[0]) &&
    tokens.length === 2 &&
    tokens[1].length > 0 &&
    !tokens[1].startsWith('-')
  ) {
    return tokens.slice();
  }

  return null;
}

const COMMAND_META_RE = /["'`$;|&<>()\\]/;
const COMMAND_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * Infer a recipe for an externally launched service from its launch-root
 * process record (`ps command=`). Only documented simple shapes are accepted;
 * an ambiguous or lossy command line yields no recipe rather than a guess.
 *
 * @param {object} service Task 2 ServiceCandidate (uses cwd, projectName,
 *   framework, primaryPort)
 * @param {{command?:string}|undefined} rootProcess Task 1 ProcessRecord
 * @param {{now?:number}} [options]
 * @returns {{ok:true, recipe:object}|{ok:false, reason:string}}
 */
export function inferRecipeFromService(service, rootProcess, options = {}) {
  if (!service || typeof service !== 'object') {
    return { ok: false, reason: 'ambiguous-command' };
  }
  // A service's displayed cwd is listener-first, which may be a subdirectory
  // (for example Vite under mono/web). The recipe must run where the launch
  // root actually ran, so prefer the separately recorded launch root cwd and
  // fall back to service.cwd only when no usable root cwd was recorded.
  const launchCwd =
    typeof service.launchCwd === 'string' && service.launchCwd.length > 0
      ? service.launchCwd
      : null;
  let cwd = launchCwd === null ? null : normalizeCwd(launchCwd);
  if (!cwd) cwd = normalizeCwd(service.cwd);
  if (!cwd) return { ok: false, reason: 'cwd-missing' };
  if (!isValidPort(service.primaryPort)) return { ok: false, reason: 'invalid-input' };
  if (!rootProcess || typeof rootProcess !== 'object') {
    return { ok: false, reason: 'ambiguous-command' };
  }

  const raw = rootProcess.command;
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, reason: 'ambiguous-command' };
  }
  if (raw.length > MAX_INFERRED_COMMAND_LENGTH) {
    return { ok: false, reason: 'ambiguous-command' };
  }
  if (COMMAND_CONTROL_RE.test(raw)) return { ok: false, reason: 'ambiguous-command' };

  // ps joins argv with spaces and loses quoting. Leading, trailing or repeated
  // spaces are the only remaining signal for empty argv elements; trimming or
  // collapsing them would silently change the command (for example
  // `vite --host  --port 5173` has an empty host value, whereas the single
  // space form `vite --host --port 5173` is the no-value --host form).
  if (raw !== raw.trim() || /\s{2,}/.test(raw)) {
    return { ok: false, reason: 'ambiguous-command' };
  }

  // Split only at the exact single spaces validated above; never trim or
  // collapse the reconstructed command.
  const tokens = raw.split(' ');
  if (isSensitiveArgv(tokens)) return { ok: false, reason: 'sensitive-argv' };

  // Quotes and shell metacharacters mean ps already lost information (or the
  // command was interpreted by a shell). Neither can be reconstructed safely.
  if (COMMAND_META_RE.test(raw)) return { ok: false, reason: 'ambiguous-command' };

  const framework =
    typeof service.framework === 'string' && service.framework.length > 0
      ? service.framework
      : null;
  const argv = reconstructArgv(tokens, framework);
  if (!argv) return { ok: false, reason: 'ambiguous-command' };

  const now = options && options.now !== undefined ? options.now : Date.now();
  return recipeFromLaunch({
    cwd,
    projectName: service.projectName,
    argv,
    port: service.primaryPort,
    framework,
    source: 'external',
    now,
  });
}
