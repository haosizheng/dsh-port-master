// Project metadata and command-line framework detection.
// Pure apart from the injected package.json reader.

import { readFile as fsReadFile } from 'node:fs/promises';
import path from 'node:path';

const FRAMEWORK_DEPENDENCIES = [
  'next',
  'vite',
  'astro',
  'nuxt',
  'flask',
  'fastapi',
  'django',
];

function hasRuntimeDependency(manifest, name) {
  for (const section of ['dependencies', 'devDependencies']) {
    const dependencies = manifest[section];
    if (
      !dependencies ||
      typeof dependencies !== 'object' ||
      Array.isArray(dependencies)
    ) {
      continue;
    }
    if (!Object.hasOwn(dependencies, name)) continue;
    const version = dependencies[name];
    if (typeof version === 'string' && version.trim().length > 0) return true;
  }
  return false;
}

function decodeManifest(raw) {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  return String(raw);
}

/**
 * Read project name and framework from `<cwd>/package.json`.
 * Missing, unreadable, or malformed manifests never throw: the directory
 * basename and a null framework are returned instead.
 */
export async function readProjectInfo(cwd, { readFile = fsReadFile } = {}) {
  let name = '';
  try {
    name = path.basename(cwd);
  } catch {
    name = '';
  }

  let manifest = null;
  try {
    const raw = await readFile(path.join(cwd, 'package.json'), 'utf8');
    const parsed = JSON.parse(decodeManifest(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      manifest = parsed;
    }
  } catch {
    manifest = null;
  }

  if (!manifest) return { name, framework: null };

  if (typeof manifest.name === 'string') {
    const candidate = manifest.name.trim();
    if (candidate.length > 0) name = candidate;
  }

  let framework = null;
  for (const candidate of FRAMEWORK_DEPENDENCIES) {
    if (hasRuntimeDependency(manifest, candidate)) {
      framework = candidate;
      break;
    }
  }
  return { name, framework };
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PYTHON_BIN_RE = /^(?:python(?:\d+(?:\.\d+)*)?|pypy(?:\d+(?:\.\d+)*)?)$/;
const NODE_RUNNERS = new Set(['node', 'nodejs', 'bun']);
const BIN_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'yarnpkg', 'bun']);
const NODE_OPTIONS_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--loader',
  '--experimental-loader',
  '--import',
  '--env-file',
  '--conditions',
  '-C',
  '--input-type',
  '--inspect-port',
  '--title',
  '--max-old-space-size',
]);
const RUNNER_OPTIONS_WITH_VALUE = new Set([
  '-p',
  '--package',
  '-c',
  '--call',
  '--cache',
  '--registry',
  '--userconfig',
  '--node-options',
  '--filter',
  '-F',
  '--dir',
  '-C',
  '--workspace',
  '-w',
]);
const PYTHON_OPTIONS_WITH_VALUE = new Set([
  '-W',
  '-X',
  '-Q',
  '--check-hash-based-pycs',
]);
const ENV_OPTIONS_WITH_VALUE = new Set([
  '-u',
  '--unset',
  '-C',
  '--chdir',
  '-S',
  '--split-string',
]);

function basename(token) {
  const slash = token.lastIndexOf('/');
  return slash === -1 ? token : token.slice(slash + 1);
}

function stripVersionSuffix(name) {
  const at = name.lastIndexOf('@');
  return at > 0 ? name.slice(0, at) : name;
}

function tokenize(commandLine) {
  if (typeof commandLine !== 'string') return [];
  const tokens = [];
  for (const raw of commandLine.trim().split(/\s+/)) {
    if (!raw) continue;
    const cleaned = raw
      .replace(/^[\s"'`()]+/, '')
      .replace(/[\s"'`();,&|]+$/, '');
    if (cleaned) tokens.push(cleaned);
  }
  return tokens;
}

function executableDescriptor(token) {
  if (typeof token !== 'string' || token.length === 0) return null;
  const name = stripVersionSuffix(basename(token));
  switch (name) {
    case 'vite':
    case 'vite.js':
    case 'vite.mjs':
    case 'vite.cjs':
      return 'vite';
    case 'next':
      return 'next';
    case 'astro':
    case 'astro.js':
    case 'astro.mjs':
    case 'astro.cjs':
      return 'astro';
    case 'nuxt':
    case 'nuxi':
    case 'nuxt.mjs':
    case 'nuxi.mjs':
      return 'nuxt';
    case 'flask':
      return 'flask';
    case 'uvicorn':
      return 'uvicorn';
    case 'manage.py':
      return 'django';
    case 'http.server':
      return 'http.server';
    default:
      return null;
  }
}

function resolveDescriptor(kind, followingTokens) {
  switch (kind) {
    case 'next':
      return followingTokens.includes('dev') ? 'next' : null;
    case 'flask':
      return followingTokens.includes('run') ? 'flask' : null;
    case 'django':
      return followingTokens.includes('runserver') ? 'django' : null;
    case 'vite':
    case 'astro':
    case 'nuxt':
    case 'uvicorn':
    case 'http.server':
      return kind;
    default:
      return null;
  }
}

function pythonModuleDescriptor(token) {
  const name = basename(token);
  if (name === 'flask') return 'flask';
  if (name === 'uvicorn') return 'uvicorn';
  if (name === 'http.server') return 'http.server';
  return null;
}

function classifyPython(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];

    if (token === '-m') {
      if (index + 1 >= tokens.length) return null;
      const kind = pythonModuleDescriptor(tokens[index + 1]);
      return kind ? resolveDescriptor(kind, tokens.slice(index + 2)) : null;
    }
    if (token.startsWith('-m') && token.length > 2) {
      const kind = pythonModuleDescriptor(token.slice(2));
      return kind ? resolveDescriptor(kind, tokens.slice(index + 1)) : null;
    }
    if (token === '-c' || token.startsWith('-c')) return null;
    if (token.startsWith('-')) {
      index += PYTHON_OPTIONS_WITH_VALUE.has(token) ? 2 : 1;
      continue;
    }

    const kind = executableDescriptor(token);
    if (!kind) return null;
    return resolveDescriptor(kind, tokens.slice(index + 1));
  }
  return null;
}

function classifyNodeLike(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') {
      index += 1;
      break;
    }
    if (!token.startsWith('-')) break;
    index += NODE_OPTIONS_WITH_VALUE.has(token) ? 2 : 1;
  }
  if (index >= tokens.length) return null;
  const kind = executableDescriptor(tokens[index]);
  if (!kind) return null;
  return resolveDescriptor(kind, tokens.slice(index + 1));
}

function binaryAfter(tokens, start) {
  let index = start;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') {
      index += 1;
      break;
    }
    if (token.startsWith('-')) {
      index += RUNNER_OPTIONS_WITH_VALUE.has(token) ? 2 : 1;
      continue;
    }
    break;
  }
  if (index >= tokens.length) return null;
  const kind = executableDescriptor(tokens[index]);
  if (!kind) return null;
  return resolveDescriptor(kind, tokens.slice(index + 1));
}

function classifyPackageManager(base, tokens) {
  if (BIN_RUNNERS.has(base)) return binaryAfter(tokens, 0);

  let index = 0;
  while (index < tokens.length && tokens[index].startsWith('-')) {
    index += RUNNER_OPTIONS_WITH_VALUE.has(tokens[index]) ? 2 : 1;
  }
  if (index >= tokens.length) return null;
  const subcommand = tokens[index];

  if (base === 'npm') {
    if (subcommand === 'exec' || subcommand === 'x') {
      return binaryAfter(tokens, index + 1);
    }
    return null;
  }
  if (base === 'pnpm' || base === 'yarn' || base === 'yarnpkg') {
    if (subcommand === 'exec' || subcommand === 'dlx') {
      return binaryAfter(tokens, index + 1);
    }
    return null;
  }
  return null;
}

function skipEnvPrefix(tokens) {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[index])) {
    index += 1;
  }
  if (index >= tokens.length || basename(tokens[index]) !== 'env') return index;

  index += 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') {
      index += 1;
      break;
    }
    if (token.startsWith('-')) {
      index += ENV_OPTIONS_WITH_VALUE.has(token) ? 2 : 1;
      continue;
    }
    if (ENV_ASSIGNMENT_RE.test(token)) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function classifyExecutable(tokens) {
  const start = skipEnvPrefix(tokens);
  if (start >= tokens.length) return null;

  const executable = tokens[start];
  const rest = tokens.slice(start + 1);
  const base = stripVersionSuffix(basename(executable));

  if (PYTHON_BIN_RE.test(base)) return classifyPython(rest);

  if (NODE_RUNNERS.has(base)) {
    if (
      base === 'bun' &&
      rest.length > 0 &&
      (rest[0] === 'x' || rest[0] === 'exec' || rest[0] === 'dlx')
    ) {
      return binaryAfter(rest, 1);
    }
    return classifyNodeLike(rest);
  }

  if (BIN_RUNNERS.has(base) || PACKAGE_MANAGERS.has(base)) {
    return classifyPackageManager(base, rest);
  }

  const kind = executableDescriptor(executable);
  if (!kind) return null;
  return resolveDescriptor(kind, rest);
}

/**
 * Recognise the framework behind a ps-style command line.
 * Returns one of 'vite' | 'next' | 'astro' | 'nuxt' | 'flask' | 'uvicorn' |
 * 'django' | 'http.server', or null when there is no clear evidence.
 */
export function detectCommandFramework(commandLine) {
  const tokens = tokenize(commandLine);
  if (tokens.length === 0) return null;
  return classifyExecutable(tokens);
}
