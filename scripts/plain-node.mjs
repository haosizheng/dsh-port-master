// Resolve an ordinary Node executable for test fixtures and the macOS smoke.
//
// Under the installed DSH Electron runtime `process.execPath` points inside
// `/Applications/DeepSeek Harness.app`. A fixture that uses it as its command
// line looks like a protected DSH runtime to the classifier (correctly), so
// tests and the smoke must launch an ordinary `node` from PATH instead. Only
// when PATH has no usable Node may a non-protected `process.execPath` be used.

import {
  accessSync,
  constants as fsConstants,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

const PROTECTED_ROOTS = ['/Applications', '/System'];

/** Whether `candidate` is outside macOS protected application/system paths. */
export function isOrdinaryNodePath(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  if (!path.isAbsolute(candidate)) return false;
  const normalized = path.resolve(candidate);
  for (const root of PROTECTED_ROOTS) {
    if (normalized === root || normalized.startsWith(`${root}/`)) return false;
  }
  if (normalized.includes('.app/Contents/')) return false;
  return true;
}

function isExecutableFile(candidate) {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the first executable `node` on PATH that is not inside the DSH app or a
 * macOS system location. Falls back to `process.execPath` only when that path
 * itself is ordinary (for example a plain Node test run with a sparse PATH).
 *
 * @param {{env?: Record<string, string|undefined>, execPath?: string}} [options]
 * @returns {string} absolute path to an ordinary Node executable
 */
export function resolvePlainNode({
  env = process.env,
  execPath = process.execPath,
} = {}) {
  const pathValue = typeof env?.PATH === 'string' ? env.PATH : '';
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, 'node');
    // `ps command=` joins argv with spaces; a whitespace path would make the
    // reconstructed fixture command ambiguous for the recipe tests.
    if (/\s/.test(candidate)) continue;
    if (!isOrdinaryNodePath(candidate) || !isExecutableFile(candidate)) continue;
    let real = candidate;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isOrdinaryNodePath(real)) continue;
    return candidate;
  }
  if (
    isOrdinaryNodePath(execPath) &&
    !/\s/.test(execPath) &&
    isExecutableFile(execPath)
  ) {
    return execPath;
  }
  throw new Error(
    'No ordinary Node executable was found on PATH; process.execPath is a protected app or system path.',
  );
}
