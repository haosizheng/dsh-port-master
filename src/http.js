// Node HTTP bridge for the authenticated Port Master page. The page may read
// snapshots and perform explicit user mutations; no model tool can reach these
// routes. Auth is the DSH web server's default (`required`), never anonymous.
//
// Every response is JSON with Cache-Control: no-store. Request bodies are
// bounded to 64 KiB, fields are validated before any controller call, and
// thrown controller errors are replaced by fixed safe messages (no stack,
// cause, stderr, or filesystem paths).

import { Buffer } from 'node:buffer';

export const API_PREFIX = '/dsh-port-master/api';

export const API_ROUTES = Object.freeze({
  snapshot: `${API_PREFIX}/snapshot`,
  stop: `${API_PREFIX}/stop`,
  restart: `${API_PREFIX}/restart`,
  forget: `${API_PREFIX}/forget`,
  cancelStart: `${API_PREFIX}/cancel-start`,
});

export const MAX_BODY_BYTES = 64 * 1024;

const MAX_ID_LENGTH = 512;

const METHOD_BY_PATH = new Map([
  [API_ROUTES.snapshot, 'GET'],
  [API_ROUTES.stop, 'POST'],
  [API_ROUTES.restart, 'POST'],
  [API_ROUTES.forget, 'POST'],
  [API_ROUTES.cancelStart, 'POST'],
]);

// Coded controller failures that mean "the current state conflicts with this
// request". Other coded failures (launch/stop/storage/scan) are honest 500s.
const CONFLICT_CODES = new Set([
  'stale',
  'still-running',
  'already-running',
  'not-running',
  'recipe-unavailable',
  'no-port-available',
  'startup-timeout',
]);

const BAD_REQUEST_CODES = new Set(['invalid-target', 'invalid-recipe-id']);

const SAFE_THROWN_MESSAGES = new Map([
  [
    'SCAN_UNSUPPORTED_PLATFORM',
    'Port Master is unavailable: it supports macOS (darwin) only.',
  ],
  ['SCAN_LSOF_FAILED', 'Port Master could not list local TCP listeners.'],
  ['SCAN_PS_FAILED', 'Port Master could not read the local process table.'],
  [
    'SCAN_CWD_FAILED',
    'Port Master could not read process working directories.',
  ],
  ['scan-failed', 'Port Master could not scan local services.'],
]);

const SNAPSHOT_FALLBACK = {
  code: 'scan-failed',
  message: 'Port Master could not scan local services.',
};

const MUTATION_FALLBACK = {
  code: 'internal-error',
  message: 'Port Master could not complete the request.',
};

class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.code = code;
  }
}

function requestError(status, code, message) {
  return new RequestError(status, code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sendJson(res, status, payload) {
  if (!res || res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // The response is already on the wire; nothing else can be added.
    }
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function errorBody(code, message) {
  return { ok: false, code, message };
}

function publicThrownError(error, fallback) {
  const code =
    error && typeof error === 'object' && typeof error.code === 'string'
      ? error.code
      : null;
  const safe = code === null ? undefined : SAFE_THROWN_MESSAGES.get(code);
  if (safe !== undefined) return { code, message: safe };
  return { code: fallback.code, message: fallback.message };
}

function declaredContentLength(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const raw = headers['content-length'];
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

async function readJsonBody(req) {
  const headers =
    req && req.headers && typeof req.headers === 'object' ? req.headers : {};
  const declared = declaredContentLength(headers);
  if (declared !== null && declared > MAX_BODY_BYTES) {
    throw requestError(
      413,
      'body-too-large',
      `The request body is larger than ${MAX_BODY_BYTES} bytes.`,
    );
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw requestError(
        413,
        'body-too-large',
        `The request body is larger than ${MAX_BODY_BYTES} bytes.`,
      );
    }
    chunks.push(buffer);
  }

  if (total === 0) {
    throw requestError(
      400,
      'invalid-json',
      'The request body must be a JSON object.',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw requestError(
      400,
      'invalid-json',
      'The request body is not valid JSON.',
    );
  }
  if (!isPlainObject(parsed)) {
    throw requestError(
      400,
      'invalid-request',
      'The request body must be a JSON object.',
    );
  }
  return parsed;
}

function rejectUnsupportedFields(body, allowed) {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw requestError(
        400,
        'invalid-request',
        'The request contains a field this endpoint does not accept.',
      );
    }
  }
}

function requireId(body, field) {
  const value = body[field];
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > MAX_ID_LENGTH
  ) {
    throw requestError(
      400,
      'invalid-request',
      `The "${field}" field must be a non-empty string.`,
    );
  }
  return value;
}

function validatePostBody(pathname, body) {
  if (pathname === API_ROUTES.stop) {
    rejectUnsupportedFields(body, new Set(['targetId', 'force']));
    const targetId = requireId(body, 'targetId');
    if (Object.hasOwn(body, 'force') && typeof body.force !== 'boolean') {
      throw requestError(
        400,
        'invalid-request',
        'The "force" field must be a boolean when provided.',
      );
    }
    return {
      method: 'stopService',
      input: { targetId, force: body.force === true },
    };
  }

  rejectUnsupportedFields(body, new Set(['recipeId']));
  const recipeId = requireId(body, 'recipeId');
  if (pathname === API_ROUTES.restart) {
    return { method: 'restartRecipe', input: { recipeId } };
  }
  if (pathname === API_ROUTES.forget) {
    return { method: 'forgetRecipe', input: { recipeId } };
  }
  if (pathname === API_ROUTES.cancelStart) {
    return { method: 'cancelStart', input: { recipeId } };
  }
  throw requestError(404, 'not-found', 'That Port Master endpoint does not exist.');
}

function sendControllerResult(res, result) {
  if (!isPlainObject(result) || typeof result.ok !== 'boolean') {
    sendJson(
      res,
      500,
      errorBody(MUTATION_FALLBACK.code, 'Port Master returned an unreadable result.'),
    );
    return;
  }
  if (result.ok === true) {
    sendJson(res, 200, result);
    return;
  }
  if (
    typeof result.code !== 'string' ||
    typeof result.message !== 'string' ||
    result.message.length === 0
  ) {
    sendJson(
      res,
      500,
      errorBody(MUTATION_FALLBACK.code, 'Port Master returned an unreadable result.'),
    );
    return;
  }
  let status = 500;
  if (BAD_REQUEST_CODES.has(result.code)) status = 400;
  else if (result.code === 'recipe-not-found') status = 404;
  else if (CONFLICT_CODES.has(result.code)) status = 409;
  sendJson(res, status, result);
}

/**
 * Create the Node request handler for the API prefix. It can be tested with
 * plain mock req/res objects; the web server passes the original req.url.
 *
 * @param {object} controller
 * @returns {(req:object,res:object,peer?:object)=>Promise<void>}
 */
export function createHttpHandler(controller) {
  return async function handlePortMasterRequest(req, res) {
    try {
      const method = String(req?.method ?? '').toUpperCase();
      let pathname;
      try {
        pathname = new URL(
          typeof req?.url === 'string' ? req.url : '/',
          'http://localhost',
        ).pathname;
      } catch {
        throw requestError(400, 'invalid-request', 'The request URL is not valid.');
      }

      const allowedMethod = METHOD_BY_PATH.get(pathname);
      if (allowedMethod === undefined) {
        sendJson(
          res,
          404,
          errorBody('not-found', 'That Port Master endpoint does not exist.'),
        );
        return;
      }
      if (method !== allowedMethod) {
        res.setHeader('Allow', allowedMethod);
        sendJson(
          res,
          405,
          errorBody(
            'method-not-allowed',
            `This endpoint accepts only ${allowedMethod} requests.`,
          ),
        );
        return;
      }

      if (pathname === API_ROUTES.snapshot) {
        let snapshot;
        try {
          snapshot = await controller.getSnapshot();
        } catch (error) {
          const info = publicThrownError(error, SNAPSHOT_FALLBACK);
          sendJson(res, 500, errorBody(info.code, info.message));
          return;
        }
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      const body = await readJsonBody(req);
      const request = validatePostBody(pathname, body);
      let result;
      try {
        result = await controller[request.method](request.input);
      } catch (error) {
        const info = publicThrownError(error, MUTATION_FALLBACK);
        sendJson(res, 500, errorBody(info.code, info.message));
        return;
      }
      sendControllerResult(res, result);
    } catch (error) {
      if (error instanceof RequestError) {
        sendJson(res, error.status, errorBody(error.code, error.message));
        return;
      }
      // Never serialize an unexpected error, its message, or its stack.
      sendJson(
        res,
        500,
        errorBody('internal-error', 'Port Master could not complete the request.'),
      );
    }
  };
}

/**
 * The route object registered with ctx.webServer. Auth stays the web server's
 * default `required`; this page is for the same authenticated DSH origin.
 */
export function createWebRoute(controller) {
  return {
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler: createHttpHandler(controller),
  };
}
