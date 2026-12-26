import test from 'node:test';
import assert from 'node:assert/strict';

import {
  API_PREFIX,
  API_ROUTES,
  MAX_BODY_BYTES,
  createHttpHandler,
  createWebRoute,
} from '../src/http.js';

const EMPTY_SNAPSHOT = {
  scannedAt: 1234,
  services: [],
  recent: [],
  starting: [],
  ignoredCount: 0,
  warnings: [],
};

const STOP_SUCCESS = {
  ok: true,
  restartSaved: true,
  recipeId: 'recipe-2',
  snapshot: EMPTY_SNAPSHOT,
};
const RESTART_SUCCESS = {
  ok: true,
  service: { projectName: 'shop' },
  snapshot: EMPTY_SNAPSHOT,
  requestedPort: 3000,
  actualPort: 3001,
  recipeSaved: true,
};
const FORGET_SUCCESS = { ok: true, snapshot: EMPTY_SNAPSHOT };
const CANCEL_SUCCESS = { ok: true, snapshot: EMPTY_SNAPSHOT };

function successFor(method) {
  switch (method) {
    case 'stopService':
      return STOP_SUCCESS;
    case 'restartRecipe':
      return RESTART_SUCCESS;
    case 'forgetRecipe':
      return FORGET_SUCCESS;
    case 'cancelStart':
      return CANCEL_SUCCESS;
    default:
      throw new Error(`no success fixture for ${method}`);
  }
}

const MUTATION_METHODS = [
  'stopService',
  'restartRecipe',
  'forgetRecipe',
  'cancelStart',
];

function makeController({
  snapshot = EMPTY_SNAPSHOT,
  snapshotError,
  results = {},
  errors = {},
} = {}) {
  const calls = [];
  const controller = {
    async getSnapshot() {
      calls.push(['getSnapshot']);
      if (snapshotError) throw snapshotError;
      return snapshot;
    },
  };
  for (const method of MUTATION_METHODS) {
    controller[method] = async (input) => {
      calls.push([method, input]);
      if (errors[method]) throw errors[method];
      if (Object.hasOwn(results, method)) return results[method];
      return successFor(method);
    };
  }
  return { controller, calls };
}

function makeRequest({
  method = 'GET',
  path = API_ROUTES.snapshot,
  headers = {},
  body,
  chunks,
  readError,
} = {}) {
  let parts;
  if (chunks !== undefined) {
    parts = chunks.map((chunk) =>
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
    );
  } else if (body !== undefined) {
    parts = [Buffer.isBuffer(body) ? body : Buffer.from(String(body))];
  } else {
    parts = [];
  }
  const req = {
    method,
    url: path,
    headers: { ...headers },
    async *[Symbol.asyncIterator]() {
      if (readError) throw readError;
      for (const part of parts) yield part;
    },
  };
  return req;
}

function makeResponse() {
  return {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    chunks: [],
    _headers: {},
    setHeader(name, value) {
      this._headers[String(name).toLowerCase()] = value;
      return this;
    },
    getHeader(name) {
      return this._headers[String(name).toLowerCase()];
    },
    writeHead(status, headers) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(headers ?? {})) {
        this.setHeader(name, value);
      }
      return this;
    },
    end(chunk) {
      if (this.writableEnded) throw new Error('response ended twice');
      if (chunk !== undefined) {
        this.chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
        );
      }
      this.writableEnded = true;
      this.headersSent = true;
      return this;
    },
    get headers() {
      return this._headers;
    },
    get body() {
      return Buffer.concat(this.chunks).toString('utf8');
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

async function invoke(handler, options = {}) {
  const req = makeRequest(options);
  const res = makeResponse();
  await handler(req, res, {});
  return {
    req,
    res,
    status: res.statusCode,
    headers: res.headers,
    body: res.body,
    json: res.body ? JSON.parse(res.body) : undefined,
  };
}

async function postJson(handler, route, payload) {
  return invoke(handler, {
    method: 'POST',
    path: route,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function assertJsonNoStore(result) {
  assert.match(String(result.headers['content-type']), /^application\/json/);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['x-content-type-options'], 'nosniff');
}

function assertSafeError(json, code, message) {
  assert.deepEqual(json, { ok: false, code, message });
  assert.deepEqual(Object.keys(json).sort(), ['code', 'message', 'ok']);
}

test('route constants and registration expose one authenticated prefix', () => {
  assert.equal(API_PREFIX, '/dsh-port-master/api');
  assert.deepEqual(API_ROUTES, {
    snapshot: '/dsh-port-master/api/snapshot',
    stop: '/dsh-port-master/api/stop',
    restart: '/dsh-port-master/api/restart',
    forget: '/dsh-port-master/api/forget',
    cancelStart: '/dsh-port-master/api/cancel-start',
  });
  assert.equal(MAX_BODY_BYTES, 64 * 1024);

  const { controller } = makeController();
  const route = createWebRoute(controller);
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, API_PREFIX);
  assert.equal(route.auth, 'required');
  assert.notEqual(route.auth, 'anonymous');
  assert.equal(typeof route.handler, 'function');

  const handler = createHttpHandler(controller);
  assert.equal(typeof handler, 'function');
});

test('GET snapshot returns the controller snapshot as JSON with no-store headers', async () => {
  const snapshot = {
    scannedAt: 999,
    services: [
      {
        targetId: 'target-1',
        projectName: 'shop',
        url: 'http://localhost:5173',
      },
    ],
    recent: [],
    starting: [],
    ignoredCount: 0,
    warnings: [],
  };
  const { controller, calls } = makeController({ snapshot });
  const handler = createHttpHandler(controller);

  const result = await invoke(handler);
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { ok: true, snapshot });
  assertJsonNoStore(result);
  assert.deepEqual(calls, [['getSnapshot']]);

  const withQuery = await invoke(handler, {
    path: `${API_ROUTES.snapshot}?refresh=1`,
  });
  assert.equal(withQuery.status, 200);
  assert.deepEqual(withQuery.json, { ok: true, snapshot });
  assert.deepEqual(calls, [['getSnapshot'], ['getSnapshot']]);
});

test('GET snapshot maps scan failures to safe 500 JSON, not an empty snapshot', async () => {
  const cases = [
    {
      error: Object.assign(new Error('boom /Users/alice/private secret'), {
        name: 'ControllerError',
        code: 'SCAN_LSOF_FAILED',
      }),
      code: 'SCAN_LSOF_FAILED',
      message: 'Port Master could not list local TCP listeners.',
    },
    {
      error: Object.assign(new Error('raw lsof stderr /secret'), {
        name: 'ControllerError',
        code: 'SCAN_PS_FAILED',
      }),
      code: 'SCAN_PS_FAILED',
      message: 'Port Master could not read the local process table.',
    },
    {
      error: Object.assign(new Error('raw cwd path /secret'), {
        name: 'ControllerError',
        code: 'SCAN_CWD_FAILED',
      }),
      code: 'SCAN_CWD_FAILED',
      message: 'Port Master could not read process working directories.',
    },
    {
      error: Object.assign(new Error('only macOS secret'), {
        name: 'ControllerError',
        code: 'SCAN_UNSUPPORTED_PLATFORM',
      }),
      code: 'SCAN_UNSUPPORTED_PLATFORM',
      message: 'Port Master is unavailable: it supports macOS (darwin) only.',
    },
    {
      error: Object.assign(new Error('raw scanner error /secret'), {
        name: 'ControllerError',
        code: 'scan-failed',
      }),
      code: 'scan-failed',
      message: 'Port Master could not scan local services.',
    },
    {
      error: new Error('unexpected boom at /Users/alice/private.js:12'),
      code: 'scan-failed',
      message: 'Port Master could not scan local services.',
    },
  ];

  for (const entry of cases) {
    const { controller } = makeController({ snapshotError: entry.error });
    const handler = createHttpHandler(controller);
    const result = await invoke(handler);
    assert.equal(result.status, 500, entry.code);
    assertSafeError(result.json, entry.code, entry.message);
    assertJsonNoStore(result);
    assert.doesNotMatch(result.body, /alice|secret|boom|private|\.js:\d+/i);
  }
});

test('POST mutations dispatch the matching controller method with validated fields', async () => {
  const { controller, calls } = makeController();
  const handler = createHttpHandler(controller);

  const stop = await postJson(handler, API_ROUTES.stop, {
    targetId: 'target-1',
  });
  assert.equal(stop.status, 200);
  assert.deepEqual(stop.json, STOP_SUCCESS);
  assertJsonNoStore(stop);

  const forced = await postJson(handler, API_ROUTES.stop, {
    targetId: 'target-1',
    force: true,
  });
  assert.equal(forced.status, 200);
  assert.deepEqual(forced.json, STOP_SUCCESS);

  const explicitFalse = await postJson(handler, API_ROUTES.stop, {
    targetId: 'target-1',
    force: false,
  });
  assert.equal(explicitFalse.status, 200);

  const restart = await postJson(handler, API_ROUTES.restart, {
    recipeId: 'recipe-1',
  });
  assert.equal(restart.status, 200);
  assert.deepEqual(restart.json, RESTART_SUCCESS);
  assertJsonNoStore(restart);

  const forget = await postJson(handler, API_ROUTES.forget, {
    recipeId: 'recipe-1',
  });
  assert.equal(forget.status, 200);
  assert.deepEqual(forget.json, FORGET_SUCCESS);
  assertJsonNoStore(forget);

  const cancel = await postJson(handler, API_ROUTES.cancelStart, {
    recipeId: 'recipe-1',
  });
  assert.equal(cancel.status, 200);
  assert.deepEqual(cancel.json, CANCEL_SUCCESS);
  assertJsonNoStore(cancel);

  assert.deepEqual(calls, [
    ['stopService', { targetId: 'target-1', force: false }],
    ['stopService', { targetId: 'target-1', force: true }],
    ['stopService', { targetId: 'target-1', force: false }],
    ['restartRecipe', { recipeId: 'recipe-1' }],
    ['forgetRecipe', { recipeId: 'recipe-1' }],
    ['cancelStart', { recipeId: 'recipe-1' }],
  ]);
});

test('POST validation rejects bad fields before the controller is called', async () => {
  const cases = [
    { route: API_ROUTES.stop, payload: {} },
    { route: API_ROUTES.stop, payload: { targetId: '' } },
    { route: API_ROUTES.stop, payload: { targetId: '   ' } },
    { route: API_ROUTES.stop, payload: { targetId: 7 } },
    { route: API_ROUTES.stop, payload: { targetId: 'target-1', force: 'true' } },
    { route: API_ROUTES.stop, payload: { targetId: 'target-1', force: 1 } },
    { route: API_ROUTES.stop, payload: { targetId: 'target-1', force: null } },
    {
      route: API_ROUTES.stop,
      payload: { targetId: 'target-1', privateField: 'secret-value' },
    },
    { route: API_ROUTES.stop, payload: { targetId: 'x'.repeat(1000) } },
    { route: API_ROUTES.restart, payload: {} },
    { route: API_ROUTES.restart, payload: { recipeId: '' } },
    { route: API_ROUTES.restart, payload: { recipeId: 42 } },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1', force: true },
    },
    { route: API_ROUTES.forget, payload: { recipeId: '   ' } },
    { route: API_ROUTES.forget, payload: { recipeId: null } },
    {
      route: API_ROUTES.forget,
      payload: { recipeId: 'recipe-1', targetId: 'target-1' },
    },
    { route: API_ROUTES.cancelStart, payload: {} },
    { route: API_ROUTES.cancelStart, payload: { recipeId: { id: 'r' } } },
    {
      route: API_ROUTES.cancelStart,
      payload: { recipeId: 'recipe-1', extra: 'secret-value' },
    },
  ];

  for (const [index, entry] of cases.entries()) {
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const result = await postJson(handler, entry.route, entry.payload);
    assert.equal(result.status, 400, `case ${index}: ${JSON.stringify(entry.payload)}`);
    assert.equal(result.json.ok, false, `case ${index}`);
    assert.equal(result.json.code, 'invalid-request', `case ${index}`);
    assert.equal(typeof result.json.message, 'string', `case ${index}`);
    assert.ok(result.json.message.length > 0, `case ${index}`);
    assertJsonNoStore(result);
    assert.deepEqual(calls, [], `case ${index}`);
    assert.doesNotMatch(result.body, /secret-value/, `case ${index}`);
  }
});

test('POST bodies accept exactly 64 KiB and reject 64 KiB plus one byte', async () => {
  const base = JSON.stringify({ targetId: 'target-1' });
  const exact = base + ' '.repeat(MAX_BODY_BYTES - Buffer.byteLength(base));
  assert.equal(Buffer.byteLength(exact), MAX_BODY_BYTES);

  {
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const result = await invoke(handler, {
      method: 'POST',
      path: API_ROUTES.stop,
      headers: { 'content-type': 'application/json' },
      body: exact,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, STOP_SUCCESS);
    assert.deepEqual(calls, [['stopService', { targetId: 'target-1', force: false }]]);
    assertJsonNoStore(result);
  }

  {
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const result = await invoke(handler, {
      method: 'POST',
      path: API_ROUTES.stop,
      headers: { 'content-type': 'application/json' },
      body: `${exact} `,
    });
    assert.equal(result.status, 413);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, 'body-too-large');
    assert.deepEqual(calls, []);
    assertJsonNoStore(result);
    assert.doesNotMatch(result.body, /target-1|secret|\.js:\d+/);
  }

  {
    // Multiple chunks count cumulatively toward the same byte limit.
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const half = Math.ceil((MAX_BODY_BYTES + 1) / 2);
    const oversized = 'x'.repeat(MAX_BODY_BYTES + 1);
    assert.equal(oversized.length, MAX_BODY_BYTES + 1);
    const result = await invoke(handler, {
      method: 'POST',
      path: API_ROUTES.stop,
      headers: { 'content-type': 'application/json' },
      chunks: [oversized.slice(0, half), oversized.slice(half)],
    });
    assert.equal(result.status, 413);
    assert.equal(result.json.code, 'body-too-large');
    assert.deepEqual(calls, []);
  }

  {
    // A declared oversized Content-Length is refused before any body is read.
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const result = await invoke(handler, {
      method: 'POST',
      path: API_ROUTES.stop,
      headers: {
        'content-type': 'application/json',
        'content-length': String(MAX_BODY_BYTES + 1),
      },
      readError: new Error('the oversized body must not be consumed'),
    });
    assert.equal(result.status, 413);
    assert.equal(result.json.code, 'body-too-large');
    assert.deepEqual(calls, []);
  }
});

test('malformed or non-object JSON bodies return 400 without calling the controller', async () => {
  const cases = [
    { body: '', code: 'invalid-json' },
    { body: '{', code: 'invalid-json' },
    { body: 'null', code: 'invalid-request' },
    { body: '[]', code: 'invalid-request' },
    { body: '"text"', code: 'invalid-request' },
    { body: '42', code: 'invalid-request' },
  ];
  for (const entry of cases) {
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const result = await invoke(handler, {
      method: 'POST',
      path: API_ROUTES.stop,
      headers: { 'content-type': 'application/json' },
      body: entry.body,
    });
    assert.equal(result.status, 400, JSON.stringify(entry.body));
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, entry.code);
    assert.equal(typeof result.json.message, 'string');
    assert.deepEqual(calls, []);
    assertJsonNoStore(result);
  }
});

test('wrong methods on known paths return 405 with Allow and never call the controller', async () => {
  const known = [
    { route: API_ROUTES.snapshot, allowed: 'GET', wrong: 'POST' },
    { route: API_ROUTES.snapshot, allowed: 'GET', wrong: 'DELETE' },
    { route: API_ROUTES.stop, allowed: 'POST', wrong: 'GET' },
    { route: API_ROUTES.restart, allowed: 'POST', wrong: 'GET' },
    { route: API_ROUTES.forget, allowed: 'POST', wrong: 'GET' },
    { route: API_ROUTES.cancelStart, allowed: 'POST', wrong: 'GET' },
  ];
  for (const entry of known) {
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const result = await invoke(handler, {
      method: entry.wrong,
      path: entry.route,
      headers: { 'content-type': 'application/json' },
      body: entry.wrong === 'POST' ? '{}' : undefined,
    });
    assert.equal(result.status, 405, `${entry.wrong} ${entry.route}`);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, 'method-not-allowed');
    assert.equal(result.headers.allow, entry.allowed);
    assert.deepEqual(calls, []);
    assertJsonNoStore(result);
  }
});

test('unknown paths inside or outside the prefix return JSON 404 without reading the body', async () => {
  const paths = [
    API_PREFIX,
    `${API_PREFIX}/`,
    `${API_PREFIX}/unknown`,
    `${API_PREFIX}/snapshot/`,
    '/dsh-port-master/apisnapshot',
    '/other',
  ];
  for (const requestPath of paths) {
    const { controller, calls } = makeController();
    const handler = createHttpHandler(controller);
    const result = await invoke(handler, { method: 'GET', path: requestPath });
    assert.equal(result.status, 404, requestPath);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, 'not-found');
    assert.equal(typeof result.json.message, 'string');
    assert.deepEqual(calls, []);
    assertJsonNoStore(result);
  }

  const { controller, calls } = makeController();
  const handler = createHttpHandler(controller);
  const result = await invoke(handler, {
    method: 'POST',
    path: `${API_PREFIX}/unknown`,
    headers: { 'content-type': 'application/json' },
    readError: new Error('an unknown route must not read the body'),
  });
  assert.equal(result.status, 404);
  assert.equal(result.json.code, 'not-found');
  assert.deepEqual(calls, []);
});

test('controller result codes map consistently to HTTP statuses without losing fields', async () => {
  const cases = [
    {
      route: API_ROUTES.stop,
      payload: { targetId: 'target-1' },
      call: 'stopService',
      result: {
        ok: false,
        code: 'stale',
        message: 'This service is no longer running as observed. Refresh and try again.',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 409,
    },
    {
      route: API_ROUTES.stop,
      payload: { targetId: 'target-1' },
      call: 'stopService',
      result: {
        ok: false,
        code: 'still-running',
        message: 'The service did not stop within the grace period.',
        canForce: true,
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 409,
    },
    {
      route: API_ROUTES.stop,
      payload: { targetId: 'target-1' },
      call: 'stopService',
      result: {
        ok: false,
        code: 'invalid-target',
        message: 'A service target id is required.',
      },
      status: 400,
    },
    {
      route: API_ROUTES.stop,
      payload: { targetId: 'target-1' },
      call: 'stopService',
      result: {
        ok: false,
        code: 'stop-failed',
        message: 'Port Master could not stop the service.',
      },
      status: 500,
    },
    {
      route: API_ROUTES.stop,
      payload: { targetId: 'target-1' },
      call: 'stopService',
      result: {
        ok: false,
        code: 'stop-unconfirmed',
        message: 'The stop could not be verified with a fresh scan.',
      },
      status: 500,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'already-running',
        message: 'This service is already running under Port Master.',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 409,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'still-running',
        message: 'The service is still running after the stop request.',
        stillRunning: true,
      },
      status: 409,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'startup-timeout',
        message: 'The service is still starting, but no listening port has been detected yet.',
        stillRunning: true,
        logTail: 'the last line',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 409,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'recipe-unavailable',
        message: 'The saved launch recipe cannot be used.',
      },
      status: 409,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'no-port-available',
        message: 'No free port was found for this service.',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 409,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'recipe-not-found',
        message: 'That saved recipe was not found.',
      },
      status: 404,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'invalid-recipe-id',
        message: 'A recipe id is required.',
      },
      status: 400,
    },
    {
      route: API_ROUTES.restart,
      payload: { recipeId: 'recipe-1' },
      call: 'restartRecipe',
      result: {
        ok: false,
        code: 'launch-failed',
        message: 'The service exited before it was ready.',
        logTail: 'the last line',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 500,
    },
    {
      route: API_ROUTES.forget,
      payload: { recipeId: 'recipe-1' },
      call: 'forgetRecipe',
      result: {
        ok: false,
        code: 'recipe-not-found',
        message: 'That saved recipe was not found.',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 404,
    },
    {
      route: API_ROUTES.forget,
      payload: { recipeId: 'recipe-1' },
      call: 'forgetRecipe',
      result: {
        ok: false,
        code: 'recipe-store-unavailable',
        message: 'Recipe storage is not available.',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 500,
    },
    {
      route: API_ROUTES.cancelStart,
      payload: { recipeId: 'recipe-1' },
      call: 'cancelStart',
      result: {
        ok: false,
        code: 'not-running',
        message: 'This saved service is not running under Port Master.',
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 409,
    },
    {
      route: API_ROUTES.cancelStart,
      payload: { recipeId: 'recipe-1' },
      call: 'cancelStart',
      result: {
        ok: false,
        code: 'still-running',
        message: 'The service is still running after the stop request.',
        stillRunning: true,
        snapshot: EMPTY_SNAPSHOT,
      },
      status: 409,
    },
    {
      route: API_ROUTES.cancelStart,
      payload: { recipeId: 'recipe-1' },
      call: 'cancelStart',
      result: {
        ok: false,
        code: 'stop-unconfirmed',
        message: 'The stop could not be verified with a fresh scan.',
      },
      status: 500,
    },
  ];

  for (const entry of cases) {
    const { controller, calls } = makeController({
      results: { [entry.call]: entry.result },
    });
    const handler = createHttpHandler(controller);
    const response = await postJson(handler, entry.route, entry.payload);
    assert.equal(
      response.status,
      entry.status,
      `${entry.route} ${entry.result.code}`,
    );
    assert.deepEqual(response.json, entry.result);
    assertJsonNoStore(response);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], entry.call);
  }
});

test('thrown controller failures become safe 500 JSON errors without stack or raw messages', async () => {
  const stopError = new Error('boom /Users/alice/private secret stack');
  stopError.stack = 'Error: boom /Users/alice/private secret stack\n    at secret.js:1:1';
  {
    const { controller } = makeController({
      errors: { stopService: stopError },
    });
    const handler = createHttpHandler(controller);
    const result = await postJson(handler, API_ROUTES.stop, {
      targetId: 'target-1',
    });
    assert.equal(result.status, 500);
    assertSafeError(
      result.json,
      'internal-error',
      'Port Master could not complete the request.',
    );
    assertJsonNoStore(result);
    assert.doesNotMatch(result.body, /alice|private|secret|stack|boom|\.js:/);
  }

  {
    const restartError = Object.assign(
      new Error('raw scanner stderr /Users/alice/private'),
      { name: 'ControllerError', code: 'SCAN_PS_FAILED' },
    );
    const { controller } = makeController({
      errors: { restartRecipe: restartError },
    });
    const handler = createHttpHandler(controller);
    const result = await postJson(handler, API_ROUTES.restart, {
      recipeId: 'recipe-1',
    });
    assert.equal(result.status, 500);
    assertSafeError(
      result.json,
      'SCAN_PS_FAILED',
      'Port Master could not read the local process table.',
    );
    assert.doesNotMatch(result.body, /alice|private|stderr/);
  }
});
