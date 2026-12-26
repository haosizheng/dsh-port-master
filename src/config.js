// Safe, dependency-free normalization for the Host row's raw config.
//
// The public patch passes no config, so every field has a usable default.
// Out-of-range numbers are clamped, malformed values fall back to the default,
// and bad list entries are ignored. `normalizeConfig` never touches the
// profile or the filesystem; it only returns a normalized copy plus plain,
// field-scoped warnings for the Host to log.

import path from 'node:path';

export const CONFIG_DEFAULTS = Object.freeze({
  stopGraceMs: 4000,
  startTimeoutMs: 20000,
  recentLimit: 8,
  portSearchSpan: 20,
  protectedPorts: [],
  protectedProcesses: [],
  protectedCwds: [],
});

// Bounded waits and lists keep a malformed row from disabling cancellation or
// keeping an unbounded amount of config alive. A recent limit of zero would
// make every saved recipe unreachable from the page, so the minimum is one.
export const CONFIG_LIMITS = Object.freeze({
  stopGraceMs: Object.freeze({ min: 100, max: 30000 }),
  startTimeoutMs: Object.freeze({ min: 1000, max: 120000 }),
  recentLimit: Object.freeze({ min: 1, max: 50 }),
  portSearchSpan: Object.freeze({ min: 0, max: 100 }),
});

const NUMERIC_FIELDS = [
  'stopGraceMs',
  'startTimeoutMs',
  'recentLimit',
  'portSearchSpan',
];

const MAX_LIST_ENTRIES = 256;
const MAX_PROCESS_ENTRY_LENGTH = 256;
const MAX_PATH_LENGTH = 4096;
const MAX_WARNINGS = 64;

function addWarning(warnings, code, field, message) {
  if (warnings.length >= MAX_WARNINGS) return;
  warnings.push({ code, field, message });
}

function clampNumberField(value, field, warnings) {
  const fallback = CONFIG_DEFAULTS[field];
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value)
  ) {
    addWarning(
      warnings,
      'config-invalid',
      field,
      `${field} must be an integer; using the default ${fallback}.`,
    );
    return fallback;
  }
  const { min, max } = CONFIG_LIMITS[field];
  if (value < min || value > max) {
    const clamped = Math.min(max, Math.max(min, value));
    addWarning(
      warnings,
      'config-clamped',
      field,
      `${field} must be between ${min} and ${max}; using ${clamped}.`,
    );
    return clamped;
  }
  return value;
}

function normalizeProtectedPorts(value, warnings) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedPorts',
      'protectedPorts must be an array of TCP ports; ignoring it.',
    );
    return [];
  }
  const result = [];
  const seen = new Set();
  let dropped = 0;
  let overflow = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (result.length >= MAX_LIST_ENTRIES) {
      overflow = value.length - index;
      break;
    }
    let entry = value[index];
    if (typeof entry === 'string') {
      entry = entry.trim();
      if (/^\d+$/.test(entry)) entry = Number(entry);
    }
    if (
      typeof entry === 'number' &&
      Number.isSafeInteger(entry) &&
      entry >= 1 &&
      entry <= 65535
    ) {
      if (!seen.has(entry)) {
        seen.add(entry);
        result.push(entry);
      }
    } else {
      dropped += 1;
    }
  }
  if (dropped > 0) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedPorts',
      `Ignored ${dropped} invalid protectedPorts entr${dropped === 1 ? 'y' : 'ies'}.`,
    );
  }
  if (overflow > 0) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedPorts',
      `protectedPorts is limited to ${MAX_LIST_ENTRIES} entries; ignored ${overflow} extra entries.`,
    );
  }
  return result;
}

function normalizeProtectedProcesses(value, warnings) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedProcesses',
      'protectedProcesses must be an array of names or process ids; ignoring it.',
    );
    return [];
  }
  const result = [];
  const seen = new Set();
  let dropped = 0;
  let overflow = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (result.length >= MAX_LIST_ENTRIES) {
      overflow = value.length - index;
      break;
    }
    const raw = value[index];
    let entry;
    if (typeof raw === 'number') {
      if (Number.isSafeInteger(raw) && raw > 0) entry = raw;
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (
        trimmed.length > 0 &&
        trimmed.length <= MAX_PROCESS_ENTRY_LENGTH &&
        !trimmed.includes('\0')
      ) {
        entry = trimmed;
      }
    }
    if (entry === undefined) {
      dropped += 1;
      continue;
    }
    const key = `${typeof entry}:${entry}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(entry);
    }
  }
  if (dropped > 0) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedProcesses',
      `Ignored ${dropped} invalid protectedProcesses entr${dropped === 1 ? 'y' : 'ies'}.`,
    );
  }
  if (overflow > 0) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedProcesses',
      `protectedProcesses is limited to ${MAX_LIST_ENTRIES} entries; ignored ${overflow} extra entries.`,
    );
  }
  return result;
}

function stripTrailingSeparator(value) {
  if (value.length > 1 && (value.endsWith('/') || value.endsWith(path.sep))) {
    return value.slice(0, -1);
  }
  return value;
}

function normalizeAbsolutePath(value) {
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

function normalizeProtectedCwds(value, warnings) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedCwds',
      'protectedCwds must be an array of absolute directories; ignoring it.',
    );
    return [];
  }
  const result = [];
  const seen = new Set();
  let dropped = 0;
  let overflow = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (result.length >= MAX_LIST_ENTRIES) {
      overflow = value.length - index;
      break;
    }
    const trimmed = typeof value[index] === 'string' ? value[index].trim() : '';
    const normalized = normalizeAbsolutePath(trimmed);
    if (normalized === null) {
      dropped += 1;
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  if (dropped > 0) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedCwds',
      `Ignored ${dropped} invalid protectedCwds entr${dropped === 1 ? 'y' : 'ies'}.`,
    );
  }
  if (overflow > 0) {
    addWarning(
      warnings,
      'config-invalid',
      'protectedCwds',
      `protectedCwds is limited to ${MAX_LIST_ENTRIES} entries; ignored ${overflow} extra entries.`,
    );
  }
  return result;
}

function normalizeOverride(value, field, warnings) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    addWarning(
      warnings,
      'config-invalid',
      field,
      `${field} must be an absolute path; ignoring it.`,
    );
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    addWarning(
      warnings,
      'config-invalid',
      field,
      `${field} must be an absolute path; ignoring it.`,
    );
    return undefined;
  }
  const normalized = normalizeAbsolutePath(trimmed);
  if (normalized === null) {
    addWarning(
      warnings,
      'config-invalid',
      field,
      `${field} must be an absolute path; ignoring it.`,
    );
    return undefined;
  }
  return normalized;
}

/**
 * Normalize one raw DSH Host row config.
 *
 * @param {unknown} [raw]
 * @returns {{config: object, warnings: Array<{code:string,field:string,message:string}>}}
 */
export function normalizeConfig(raw = {}) {
  const warnings = [];
  let input = raw;
  if (input === undefined) input = {};
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input)
  ) {
    if (raw !== undefined) {
      addWarning(
        warnings,
        'config-invalid',
        'config',
        'The Host config must be an object; using defaults.',
      );
    }
    input = {};
  }

  const config = {};
  for (const field of NUMERIC_FIELDS) {
    config[field] = clampNumberField(input[field], field, warnings);
  }
  config.protectedPorts = normalizeProtectedPorts(
    input.protectedPorts,
    warnings,
  );
  config.protectedProcesses = normalizeProtectedProcesses(
    input.protectedProcesses,
    warnings,
  );
  config.protectedCwds = normalizeProtectedCwds(
    input.protectedCwds,
    warnings,
  );

  // These two fields are hidden test/dev overrides, never part of the public
  // patch. Only absolute paths are accepted; an invalid override is ignored.
  const dataDir = normalizeOverride(input.dataDir, 'dataDir', warnings);
  const recipesPath = normalizeOverride(
    input.recipesPath,
    'recipesPath',
    warnings,
  );
  if (dataDir !== undefined) config.dataDir = dataDir;
  if (recipesPath !== undefined) config.recipesPath = recipesPath;

  return { config, warnings };
}
