// Host runtime facts used to protect DSH itself and to locate local recipe data.
// This module never scans processes and only reads the values it is handed
// (the Host context's optional webApp service, environment, and paths).

import os from 'node:os';
import path from 'node:path';

export const RECIPE_STORAGE_PATH = Object.freeze([
  'storages',
  'port-master',
  'recipes.json',
]);

const MAX_PATH_LENGTH = 4096;

function defaultHomedir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function stripTrailingSeparator(value) {
  if (value.length > 1 && (value.endsWith('/') || value.endsWith(path.sep))) {
    return value.slice(0, -1);
  }
  return value;
}

function normalizeAbsolute(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    value.includes('\0') ||
    !path.isAbsolute(value)
  ) {
    return null;
  }
  return stripTrailingSeparator(path.normalize(value));
}

function normalizeHomeBase(homedir) {
  const provided =
    typeof homedir === 'string' && homedir.trim().length > 0
      ? homedir.trim()
      : '';
  const absolute = normalizeAbsolute(provided);
  if (absolute !== null) return absolute;
  const fallback = normalizeAbsolute(defaultHomedir());
  return fallback ?? '';
}

/**
 * Resolve $DSH_HOME, or `~/.dsh` when it is unset or unsafe. A relative or
 * malformed DSH_HOME never makes recipe data live relative to the cwd.
 *
 * @param {{env?:object, homedir?:string}} [options]
 * @returns {string}
 */
export function resolveDshHome({ env = process.env, homedir } = {}) {
  const source = env && typeof env === 'object' ? env : {};
  const configured = normalizeAbsolute(
    typeof source.DSH_HOME === 'string' ? source.DSH_HOME.trim() : '',
  );
  if (configured !== null && configured !== path.parse(configured).root) {
    return configured;
  }
  const home = normalizeHomeBase(homedir);
  return home ? path.join(home, '.dsh') : path.join('.dsh');
}

/**
 * The single recipe-store file path. `recipesPath` (test/dev override) wins
 * over `dataDir`, which replaces `<DSH home>/storages/port-master` and holds
 * one `recipes.json`. Invalid overrides fall back to the DSH-home path.
 *
 * @param {{env?:object, homedir?:string, dataDir?:string, recipesPath?:string}} [options]
 * @returns {string}
 */
export function resolveRecipeStorePath({
  env = process.env,
  homedir,
  dataDir,
  recipesPath,
} = {}) {
  const explicitFile = normalizeAbsolute(recipesPath);
  if (explicitFile !== null) return explicitFile;
  const explicitDir = normalizeAbsolute(dataDir);
  if (explicitDir !== null) return path.join(explicitDir, 'recipes.json');
  return path.join(resolveDshHome({ env, homedir }), ...RECIPE_STORAGE_PATH);
}

/**
 * A macOS `.app` bundle inside a path, plus its Resources directory. Derived
 * only for paths explicitly supplied as DSH's executable/install locations.
 */
function appBundlePaths(value) {
  const normalized = normalizeAbsolute(value);
  if (normalized === null) return [];
  const parts = normalized.split(/[\\/]+/);
  let bundleParts = null;
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index].endsWith('.app')) {
      bundleParts = parts.slice(0, index + 1);
      break;
    }
  }
  if (bundleParts === null) return [];
  const bundle = bundleParts.join(path.sep);
  if (!bundle || !path.isAbsolute(bundle)) return [];
  return [bundle, path.join(bundle, 'Contents', 'Resources')];
}

function addProtectionDir(list, seen, value) {
  const normalized = normalizeAbsolute(
    typeof value === 'string' ? value.trim() : value,
  );
  if (normalized === null || normalized === path.parse(normalized).root) {
    return null;
  }
  if (!seen.has(normalized)) {
    seen.add(normalized);
    list.push(normalized);
  }
  return normalized;
}

function addAppProtectionDirs(list, seen, value) {
  let added = false;
  for (const candidate of appBundlePaths(value)) {
    if (addProtectionDir(list, seen, candidate) !== null) added = true;
  }
  return added;
}

function parseAdvertisedPort(advertisedUrl) {
  let text = advertisedUrl;
  if (text instanceof URL) text = text.href;
  if (typeof text !== 'string' || text.trim().length === 0) return null;
  let url;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  let port;
  if (url.port) {
    port = Number(url.port);
  } else if (url.protocol === 'http:') {
    port = 80;
  } else if (url.protocol === 'https:') {
    port = 443;
  } else {
    return null;
  }
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Build the runtime protection context the controller/classifier consumes.
 * No process scanning happens here.
 *
 * @param {object} [options]
 * @param {object} [options.env]
 * @param {string} [options.homedir]
 * @param {string} [options.execPath]
 * @param {number} [options.pid]
 * @param {number|null} [options.uid]
 * @param {string|URL} [options.advertisedUrl]
 * @returns {{currentPid:number|null,uid:number|null,dshPorts:number[],dshDirs:string[]}}
 */
export function buildRuntimeProtection({
  env = process.env,
  homedir,
  execPath = process.execPath,
  pid = process.pid,
  uid,
  advertisedUrl,
} = {}) {
  const source = env && typeof env === 'object' ? env : {};
  const dshDirs = [];
  const seen = new Set();

  const installDir =
    typeof source.DSH_INSTALL_DIR === 'string'
      ? source.DSH_INSTALL_DIR
      : '';
  addProtectionDir(dshDirs, seen, installDir);
  addAppProtectionDirs(dshDirs, seen, installDir);

  const profileDir =
    typeof source.DSH_PROFILE_DIR === 'string'
      ? source.DSH_PROFILE_DIR
      : '';
  const profileAdded = addProtectionDir(dshDirs, seen, profileDir);
  if (profileAdded === null) {
    const profileName =
      typeof source.DSH_PROFILE === 'string'
        ? source.DSH_PROFILE.trim()
        : '';
    if (
      /^[A-Za-z0-9._-]+$/.test(profileName) &&
      profileName !== '.' &&
      profileName !== '..'
    ) {
      addProtectionDir(
        dshDirs,
        seen,
        path.join(resolveDshHome({ env: source, homedir }), 'profiles', profileName),
      );
    }
  }

  const dshExecutable =
    typeof source.DSH_NODE_EXECUTABLE === 'string'
      ? source.DSH_NODE_EXECUTABLE
      : '';
  if (dshExecutable) {
    const addedBundle = addAppProtectionDirs(dshDirs, seen, dshExecutable);
    if (!addedBundle) addProtectionDir(dshDirs, seen, dshExecutable);
  }

  // NEVER add a plain `process.execPath`: a headless dsh launched by `node`
  // would then protect every Node development server. Only an .app bundle
  // derived from the running executable's path is a DSH app location.
  addAppProtectionDirs(dshDirs, seen, execPath);

  const currentPid =
    Number.isSafeInteger(pid) && pid > 0
      ? pid
      : Number.isSafeInteger(process.pid) && process.pid > 0
        ? process.pid
        : null;

  let resolvedUid;
  if (uid === undefined) {
    try {
      resolvedUid =
        typeof process.getuid === 'function' ? process.getuid() : null;
    } catch {
      resolvedUid = null;
    }
  } else {
    resolvedUid = Number.isSafeInteger(uid) && uid >= 0 ? uid : null;
  }

  const port = parseAdvertisedPort(advertisedUrl);
  return {
    currentPid,
    uid: resolvedUid,
    dshPorts: port === null ? [] : [port],
    dshDirs,
  };
}

/**
 * Read the optional `webApp` service from a Host context and combine its
 * advertised URL with the env/path facts. A missing, throwing, or malformed
 * URL simply yields no protected dashboard port; plugin load never fails.
 *
 * @param {object} ctx
 * @param {object} [options]
 * @returns {{currentPid:number|null,uid:number|null,dshPorts:number[],dshDirs:string[]}}
 */
export function runtimeProtectionForContext(ctx, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let advertisedUrl = opts.advertisedUrl;
  if (advertisedUrl === undefined) {
    try {
      const webApp =
        ctx && typeof ctx.get === 'function' ? ctx.get('webApp') : undefined;
      const getUrl =
        webApp && typeof webApp.getAdvertisedUrl === 'function'
          ? webApp.getAdvertisedUrl
          : null;
      if (getUrl !== null) advertisedUrl = getUrl.call(webApp);
    } catch {
      advertisedUrl = undefined;
    }
  }
  return buildRuntimeProtection({ ...opts, advertisedUrl });
}
