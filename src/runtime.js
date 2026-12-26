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

function resolveHomeBase(homedir) {
  // An explicitly supplied homedir is authoritative, including an empty or
  // malformed value (the caller knows the Host has no usable home). Only an
  // omitted value consults os.homedir().
  const value = homedir === undefined ? defaultHomedir() : homedir;
  return normalizeAbsolute(typeof value === 'string' ? value.trim() : '');
}

function homeFromProfileContext(profileContext) {
  if (!profileContext || typeof profileContext !== 'object') return null;
  return normalizeAbsolute(
    typeof profileContext.home === 'string'
      ? profileContext.home.trim()
      : '',
  );
}

function unavailableHomeError() {
  return new Error(
    'Port Master cannot resolve an absolute DSH home directory; refusing to use a relative recipe path.',
  );
}

/**
 * Read the launcher-owned profile context from an optional Host service. A
 * missing or throwing optional service must never stop the Host row loading.
 *
 * @param {object} ctx
 * @returns {object|undefined}
 */
export function readProfileContext(ctx) {
  try {
    const value =
      ctx && typeof ctx.get === 'function'
        ? ctx.get('profileContext')
        : undefined;
    return value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the absolute DSH home for recipe data. Prefer the launcher-owned
 * profileContext.home, then an absolute $DSH_HOME, then an absolute homedir
 * plus `/.dsh`. If none exists, fail closed instead of returning a path
 * relative to the Host cwd (which could be a user project).
 *
 * @param {{env?:object, homedir?:string, profileContext?:object}} [options]
 * @returns {string}
 */
export function resolveDshHome({ env = process.env, homedir, profileContext } = {}) {
  const source = env && typeof env === 'object' ? env : {};
  const contextHome = homeFromProfileContext(profileContext);
  if (contextHome !== null && contextHome !== path.parse(contextHome).root) {
    return contextHome;
  }
  const configured = normalizeAbsolute(
    typeof source.DSH_HOME === 'string' ? source.DSH_HOME.trim() : '',
  );
  if (configured !== null && configured !== path.parse(configured).root) {
    return configured;
  }
  const home = resolveHomeBase(homedir);
  if (home !== null) return path.join(home, '.dsh');
  throw unavailableHomeError();
}

/**
 * The single recipe-store file path. `recipesPath` (test/dev override) wins
 * over `dataDir`, which replaces `<DSH home>/storages/port-master` and holds
 * one `recipes.json`. Invalid overrides fall back to the DSH-home path; when
 * no absolute home exists this throws instead of returning a relative path.
 *
 * @param {{env?:object, homedir?:string, dataDir?:string, recipesPath?:string,
 *   profileContext?:object}} [options]
 * @returns {string}
 */
export function resolveRecipeStorePath({
  env = process.env,
  homedir,
  dataDir,
  recipesPath,
  profileContext,
} = {}) {
  const explicitFile = normalizeAbsolute(recipesPath);
  if (explicitFile !== null) return explicitFile;
  const explicitDir = normalizeAbsolute(dataDir);
  if (explicitDir !== null) return path.join(explicitDir, 'recipes.json');
  return path.join(
    resolveDshHome({ env, homedir, profileContext }),
    ...RECIPE_STORAGE_PATH,
  );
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
 * @param {object} [options.profileContext] launcher-owned profile facts:
 *   `dir`, `installAnchor`, `home`, `name`.
 * @returns {{currentPid:number|null,uid:number|null,dshPorts:number[],dshDirs:string[]}}
 */
export function buildRuntimeProtection({
  env = process.env,
  homedir,
  execPath = process.execPath,
  pid = process.pid,
  uid,
  advertisedUrl,
  profileContext,
} = {}) {
  const source = env && typeof env === 'object' ? env : {};
  const context =
    profileContext &&
    typeof profileContext === 'object' &&
    !Array.isArray(profileContext)
      ? profileContext
      : null;
  const dshDirs = [];
  const seen = new Set();

  // The live Host reads install/profile facts from profileContext first. The
  // DSH_* variables are produced for shell-tool executions and may be absent
  // from the Host environment, so env is only the fallback when no context
  // fact exists. installAnchor is the DSH app package's package.json.
  let installFromContext = false;
  if (context !== null) {
    const anchor = normalizeAbsolute(
      typeof context.installAnchor === 'string'
        ? context.installAnchor.trim()
        : '',
    );
    if (anchor !== null) {
      const installAdded =
        addProtectionDir(dshDirs, seen, path.dirname(anchor)) !== null;
      const bundleAdded = addAppProtectionDirs(dshDirs, seen, anchor);
      installFromContext = installAdded || bundleAdded;
    }
  }
  if (!installFromContext) {
    const installDir =
      typeof source.DSH_INSTALL_DIR === 'string'
        ? source.DSH_INSTALL_DIR
        : '';
    addProtectionDir(dshDirs, seen, installDir);
    addAppProtectionDirs(dshDirs, seen, installDir);
  }

  let profileAdded = false;
  if (context !== null) {
    const profileDir = normalizeAbsolute(
      typeof context.dir === 'string' ? context.dir.trim() : '',
    );
    if (
      profileDir !== null &&
      addProtectionDir(dshDirs, seen, profileDir) !== null
    ) {
      profileAdded = true;
    }
  }
  if (!profileAdded) {
    const profileDir =
      typeof source.DSH_PROFILE_DIR === 'string'
        ? source.DSH_PROFILE_DIR
        : '';
    profileAdded = addProtectionDir(dshDirs, seen, profileDir) !== null;
  }
  if (!profileAdded) {
    const rawName =
      context !== null &&
      typeof context.name === 'string' &&
      context.name.trim().length > 0
        ? context.name
        : typeof source.DSH_PROFILE === 'string'
          ? source.DSH_PROFILE
          : '';
    const profileName = rawName.trim();
    if (
      /^[A-Za-z0-9._-]+$/.test(profileName) &&
      profileName !== '.' &&
      profileName !== '..'
    ) {
      try {
        addProtectionDir(
          dshDirs,
          seen,
          path.join(
            resolveDshHome({
              env: source,
              homedir,
              profileContext: context ?? undefined,
            }),
            'profiles',
            profileName,
          ),
        );
      } catch {
        // No absolute home means there is no safe profile path to protect.
        // The recipe-path resolver fails closed separately when it needs one.
      }
    }
  }

  const dshExecutable =
    typeof source.DSH_NODE_EXECUTABLE === 'string'
      ? source.DSH_NODE_EXECUTABLE
      : '';
  // Only a .app bundle derived from the executable is a DSH app location.
  // Never add the executable itself: a plain node path would protect every
  // Node development service. Shell-only env is a fallback, not the Host
  // source of truth, so skip it when profileContext supplied the install.
  if (!installFromContext && dshExecutable) {
    addAppProtectionDirs(dshDirs, seen, dshExecutable);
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
 * Read the optional `profileContext` and `webApp` services from a Host
 * context and combine their facts with the env/path fallbacks. A missing,
 * throwing, or malformed optional service simply yields fewer protected
 * facts; plugin load never fails.
 *
 * @param {object} ctx
 * @param {object} [options]
 * @returns {{currentPid:number|null,uid:number|null,dshPorts:number[],dshDirs:string[]}}
 */
export function runtimeProtectionForContext(ctx, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let profileContext = opts.profileContext;
  if (profileContext === undefined) {
    profileContext = readProfileContext(ctx);
  }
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
  return buildRuntimeProtection({ ...opts, profileContext, advertisedUrl });
}
