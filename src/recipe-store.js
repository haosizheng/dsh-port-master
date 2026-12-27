// Durable local recipe store.
//
// One JSON file is the whole state. Every mutation re-reads the file, writes a
// uniquely named temp file in the same directory, and atomically renames it
// over the store. Operations on one store instance run through a promise
// queue. Re-reading before each mutation also picks up writes made through
// another store instance before this call (and detects a file that became
// corrupt after the last load). A file that cannot be parsed/validated is
// reported as a coded error and is never overwritten. Cross-instance
// concurrent read-modify-write races are outside the contract; use one store
// instance per controller.
//
// File format: { "version": 1, "recipes": [Recipe, ...], "closed": [Closed, ...] }.
// `closed` is optional on read and omitted when empty, so recipe-only files
// written by earlier versions remain valid. A Closed entry is history for a
// service that was stopped but had no restartable recipe: it keeps only safe
// display fields and is never executable. No DSH profile files are touched:
// only `filePath` is written.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isSensitiveArgv } from './recipes.js';

const STORE_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 8;
const MAX_STORED_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CLOSED_NAME_LENGTH = 512;
const MAX_CLOSED_URL_LENGTH = 2048;
const CLOSED_REASONS = new Set([
  'sensitive-argv',
  'ambiguous-command',
  'cwd-missing',
  'recipe-store-save-failed',
  'recipe-store-not-retained',
  'recipe-store-unavailable',
]);
const CLOSED_ID_RE = /^closed-[0-9a-f]{24}$/;

/**
 * Coded store error. Codes:
 * - `recipe-store-corrupt`: file is not valid JSON or not a valid store shape;
 *   it is left byte-for-byte unchanged.
 * - `recipe-store-unreadable`: file exists but could not be read.
 * - `recipe-store-write-failed`: the atomic write failed; no temp file remains
 *   and the previous store contents are still in place.
 * - `recipe-store-invalid`: caller supplied a recipe that is not valid.
 * - `recipe-store-sensitive-argv`: an upsert was handed argv that looks like it
 *   carries a secret; nothing was written.
 * - `recipe-store-too-large`: the serialized store would exceed the size
 *   bound; nothing was written and the cached list is unchanged.
 */
export class RecipeStoreError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'RecipeStoreError';
    this.code = code;
  }
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

// Returns the canonical ten-field recipe (drops env/logs/any extra field), or
// null when a required field is missing or has the wrong type.
function sanitizeRecipe(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.version !== 1) return null;
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  if (typeof value.cwd !== 'string' || value.cwd.length === 0) return null;
  if (typeof value.projectName !== 'string') return null;
  if (!Array.isArray(value.argv) || value.argv.length === 0) return null;
  if (value.argv.some((item) => typeof item !== 'string' || item.includes('\0'))) {
    return null;
  }
  // Empty arguments after argv[0] are legitimate; only the executable itself
  // may not be empty.
  if (value.argv[0].length === 0) return null;
  if (!isValidPort(value.port)) return null;
  if (
    !(
      value.framework === null ||
      (typeof value.framework === 'string' && value.framework.length > 0)
    )
  ) {
    return null;
  }
  if (value.source !== 'managed' && value.source !== 'external') return null;
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) {
    return null;
  }
  if (typeof value.lastUsedAt !== 'number' || !Number.isFinite(value.lastUsedAt)) {
    return null;
  }

  return {
    version: 1,
    id: value.id,
    cwd: value.cwd,
    projectName: value.projectName,
    argv: value.argv.slice(),
    port: value.port,
    framework: value.framework,
    source: value.source,
    createdAt: value.createdAt,
    lastUsedAt: value.lastUsedAt,
  };
}

// Returns the canonical six-field closed-history entry, or null when a field
// is missing or invalid. Extra fields (argv, command, cwd, env, ...) are
// deliberately dropped and never stored.
function sanitizeClosed(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.id !== 'string' || !CLOSED_ID_RE.test(value.id)) return null;
  if (
    typeof value.projectName !== 'string' ||
    value.projectName.trim().length === 0 ||
    value.projectName.length > MAX_CLOSED_NAME_LENGTH ||
    value.projectName.includes('\0')
  ) {
    return null;
  }
  if (
    typeof value.url !== 'string' ||
    value.url.length === 0 ||
    value.url.length > MAX_CLOSED_URL_LENGTH ||
    value.url.includes('\0')
  ) {
    return null;
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(value.url);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
  if (!isValidPort(value.port)) return null;
  if (!CLOSED_REASONS.has(value.reason)) return null;
  if (typeof value.lastUsedAt !== 'number' || !Number.isFinite(value.lastUsedAt)) {
    return null;
  }
  return {
    id: value.id,
    projectName: value.projectName,
    url: value.url,
    port: value.port,
    reason: value.reason,
    lastUsedAt: value.lastUsedAt,
  };
}

function cloneRecipe(recipe) {
  return { ...recipe, argv: recipe.argv.slice() };
}

function cloneClosed(entry) {
  return { ...entry };
}

function cloneList(recipes) {
  return recipes.map(cloneRecipe);
}

function historyLabelForRecipe(recipe) {
  const name = typeof recipe.projectName === 'string' ? recipe.projectName.trim() : '';
  if (name) return name;
  if (typeof recipe.cwd === 'string' && recipe.cwd.length > 0) {
    const base = path.basename(recipe.cwd);
    if (base && base !== '.' && base !== '/') return base;
  }
  return '';
}

function closedMatchesService(entry, recipe) {
  return (
    entry.port === recipe.port &&
    entry.projectName.trim() === historyLabelForRecipe(recipe)
  );
}

function compareRecipes(a, b) {
  if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
  const aCreated = typeof a.createdAt === 'number' ? a.createdAt : a.lastUsedAt;
  const bCreated = typeof b.createdAt === 'number' ? b.createdAt : b.lastUsedAt;
  if (bCreated !== aCreated) return bCreated - aCreated;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

// Recipes and closed-history entries share one recency cap, newest first.
function cappedState(recipes, closed, maxEntries) {
  const tagged = [
    ...recipes.map((entry) => ({ kind: 'recipe', entry })),
    ...closed.map((entry) => ({ kind: 'closed', entry })),
  ];
  tagged.sort((a, b) => compareRecipes(a.entry, b.entry));
  const kept = tagged.slice(0, maxEntries);
  return {
    recipes: kept.filter((item) => item.kind === 'recipe').map((item) => item.entry),
    closed: kept.filter((item) => item.kind === 'closed').map((item) => item.entry),
  };
}

function corruptError() {
  return new RecipeStoreError(
    'recipe-store-corrupt',
    'The saved recipe file is not valid, so it was left unchanged.',
  );
}

/**
 * Create a recipe store backed by `filePath`.
 *
 * `load()` is async and fills the in-memory list; `list()` is a synchronous
 * defensive copy of that list (call `load()` first). `upsert()` and `remove()`
 * are async, serialized through one queue, and safe to call without a prior
 * `load()` (they read the existing file first).
 *
 * @param {{filePath:string, maxEntries?:number,
 *   io?:{readFile:Function, writeFile:Function, rename:Function,
 *     mkdir:Function, unlink:Function, stat:Function}}} options
 *   `io` is an optional injection hook for deterministic failure tests; the
 *   default is the real node:fs/promises implementation.
 * @returns {{load:()=>Promise<object[]>, list:()=>object[],
 *   listClosed:()=>object[], upsert:(recipe:object)=>Promise<object>,
 *   recordClosed:(entry:object)=>Promise<object>,
 *   remove:(id:string)=>Promise<boolean>}}
 */
export function createRecipeStore({
  filePath,
  maxEntries = DEFAULT_MAX_ENTRIES,
  io = { readFile, writeFile, rename, mkdir, unlink, stat },
} = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('createRecipeStore requires a non-empty filePath');
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 0) {
    throw new TypeError('maxEntries must be a non-negative integer');
  }
  const resolvedPath = path.resolve(filePath);
  const directory = path.dirname(resolvedPath);

  let cache = { recipes: [], closed: [] };
  let queue = Promise.resolve();
  let tempSequence = 0;
  let tempNonce = randomBytes(4).toString('hex');

  function enqueue(task) {
    const run = queue.then(task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function parseStoreText(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw corruptError();
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.version !== STORE_VERSION ||
      !Array.isArray(parsed.recipes)
    ) {
      throw corruptError();
    }

    if (parsed.closed !== undefined && !Array.isArray(parsed.closed)) {
      throw corruptError();
    }

    const recipes = [];
    const ids = new Set();
    for (const raw of parsed.recipes) {
      const recipe = sanitizeRecipe(raw);
      if (!recipe || ids.has(recipe.id)) throw corruptError();
      // A stored recipe must satisfy the same "no likely secrets" invariant
      // as recipes built through recipeFromLaunch. Treat a file that violates
      // it as corrupt so it is never rewritten from this state.
      if (isSensitiveArgv(recipe.argv)) throw corruptError();
      ids.add(recipe.id);
      recipes.push(recipe);
    }
    const closed = [];
    for (const raw of parsed.closed ?? []) {
      const entry = sanitizeClosed(raw);
      if (!entry || ids.has(entry.id)) throw corruptError();
      ids.add(entry.id);
      closed.push(entry);
    }
    return cappedState(recipes, closed, maxEntries);
  }

  async function readStateFromDisk() {
    let fileSize;
    try {
      fileSize = (await io.stat(resolvedPath)).size;
    } catch (error) {
      if (error && error.code === 'ENOENT') return { recipes: [], closed: [] };
      throw new RecipeStoreError(
        'recipe-store-unreadable',
        'The saved recipe file could not be read.',
        { cause: error },
      );
    }
    // Check the size before reading so a huge file is never loaded into
    // memory. The post-read check below still guards against a file growing
    // between the stat and the read.
    if (typeof fileSize === 'number' && fileSize > MAX_STORED_FILE_BYTES) {
      throw corruptError();
    }

    let text;
    try {
      text = await io.readFile(resolvedPath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return { recipes: [], closed: [] };
      throw new RecipeStoreError(
        'recipe-store-unreadable',
        'The saved recipe file could not be read.',
        { cause: error },
      );
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_STORED_FILE_BYTES) {
      throw corruptError();
    }
    return parseStoreText(text);
  }

  async function writeState(state) {
    const body = { version: STORE_VERSION, recipes: state.recipes };
    if (state.closed.length > 0) body.closed = state.closed;
    const envelope = `${JSON.stringify(body, null, 2)}\n`;
    // Never write a state that readStateFromDisk would then reject as
    // corrupt. Compute the serialized UTF-8 byte length before touching disk
    // or changing the cache.
    if (Buffer.byteLength(envelope, 'utf8') > MAX_STORED_FILE_BYTES) {
      throw new RecipeStoreError(
        'recipe-store-too-large',
        'The recipe file would be too large to save, so nothing was changed.',
      );
    }
    let tempPath = null;
    try {
      await io.mkdir(directory, { recursive: true });
      tempSequence += 1;
      tempPath = path.join(
        directory,
        `.${path.basename(resolvedPath)}.${process.pid}.${tempSequence}.${tempNonce}.tmp`,
      );
      await io.writeFile(tempPath, envelope, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await io.rename(tempPath, resolvedPath);
      tempPath = null;
    } catch (error) {
      if (tempPath !== null) {
        try {
          await io.unlink(tempPath);
        } catch {
          // Best-effort cleanup; the original error is the actionable one.
        }
      }
      throw new RecipeStoreError(
        'recipe-store-write-failed',
        'The recipe file could not be saved.',
        { cause: error },
      );
    }
  }

  function load() {
    return enqueue(async () => {
      try {
        cache = await readStateFromDisk();
      } catch (error) {
        cache = { recipes: [], closed: [] };
        throw error;
      }
      return cloneList(cache.recipes);
    });
  }

  function list() {
    return cloneList(cache.recipes);
  }

  function listClosed() {
    return cache.closed.map(cloneClosed);
  }

  function upsert(recipe) {
    return enqueue(async () => {
      const normalized = sanitizeRecipe(recipe);
      if (!normalized) {
        throw new RecipeStoreError(
          'recipe-store-invalid',
          'The recipe is missing required fields or has an invalid field.',
        );
      }
      if (isSensitiveArgv(normalized.argv)) {
        throw new RecipeStoreError(
          'recipe-store-sensitive-argv',
          'The recipe argv may contain a secret, so it was not saved.',
        );
      }

      const current = await readStateFromDisk();
      const index = current.recipes.findIndex((entry) => entry.id === normalized.id);
      let merged = normalized;
      let nextRecipes;
      if (index === -1) {
        nextRecipes = [...current.recipes, normalized];
      } else {
        const existing = current.recipes[index];
        // Upsert keeps the row's original creation time and the most recent
        // use time, so re-saving a launch record never ages the recipe.
        merged = {
          ...normalized,
          createdAt: existing.createdAt,
          lastUsedAt: Math.max(existing.lastUsedAt, normalized.lastUsedAt),
        };
        nextRecipes = current.recipes.slice();
        nextRecipes[index] = merged;
      }
      // A recipe is authoritative if a history id ever collides with it, and
      // a display-only row for the same service must not outlive the recipe.
      const nextClosed = current.closed.filter(
        (entry) =>
          entry.id !== normalized.id &&
          !closedMatchesService(entry, merged),
      );
      const next = cappedState(nextRecipes, nextClosed, maxEntries);

      await writeState(next);
      cache = next;
      return cloneRecipe(merged);
    });
  }

  function recordClosed(entry) {
    return enqueue(async () => {
      const source =
        entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      const normalized = sanitizeClosed({
        id:
          typeof source.id === 'string'
            ? source.id
            : `closed-${randomBytes(12).toString('hex')}`,
        projectName: source.projectName,
        url: source.url,
        port: source.port,
        reason: source.reason,
        lastUsedAt: source.lastUsedAt,
      });
      if (!normalized) {
        throw new RecipeStoreError(
          'recipe-store-invalid',
          'The recent history entry is missing required fields or has an invalid field.',
        );
      }

      const current = await readStateFromDisk();
      if (current.recipes.some((recipe) => recipe.id === normalized.id)) {
        throw new RecipeStoreError(
          'recipe-store-invalid',
          'The recent history entry id conflicts with a saved start method.',
        );
      }
      const index = current.closed.findIndex((item) => item.id === normalized.id);
      let merged = normalized;
      let nextClosed;
      if (index === -1) {
        nextClosed = [...current.closed, normalized];
      } else {
        const existing = current.closed[index];
        merged = {
          ...normalized,
          lastUsedAt: Math.max(existing.lastUsedAt, normalized.lastUsedAt),
        };
        nextClosed = current.closed.slice();
        nextClosed[index] = merged;
      }
      const next = cappedState(current.recipes, nextClosed, maxEntries);

      await writeState(next);
      cache = next;
      return cloneClosed(merged);
    });
  }

  function remove(id) {
    return enqueue(async () => {
      const current = await readStateFromDisk();
      const removingRecipe = current.recipes.find((entry) => entry.id === id);
      const next = {
        recipes: current.recipes.filter((entry) => entry.id !== id),
        closed: current.closed.filter(
          (entry) =>
            entry.id !== id &&
            !(removingRecipe && closedMatchesService(entry, removingRecipe)),
        ),
      };
      if (
        next.recipes.length === current.recipes.length &&
        next.closed.length === current.closed.length
      ) {
        cache = current;
        return false;
      }
      await writeState(next);
      cache = next;
      return true;
    });
  }

  return { load, list, listClosed, upsert, recordClosed, remove };
}
