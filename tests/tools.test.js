import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECK_PORT_TOOL_NAME,
  PROMPT_SECTION,
  SCAN_TOOL_NAME,
  createToolDefinitions,
} from '../src/tools.js';

const SNAPSHOT = {
  scannedAt: 1_700_000_005_000,
  services: [
    {
      targetId: 'target-secret-1',
      projectName: 'shop',
      url: 'http://localhost:5173',
      ports: [5173, 5174],
      memoryMb: 128,
      startedAt: 1_700_000_000_000,
      framework: 'vite',
      source: 'external',
      detail: {
        cwd: '/Users/alice/private/shop',
        command: 'npm run dev --token super-secret',
      },
      rootPid: 111,
      pids: [111, 222],
      argv: ['node', 'server.js'],
    },
  ],
  recent: [
    {
      recipeId: 'recipe-secret-1',
      projectName: 'shop-api',
      url: 'http://localhost:3000',
      port: 3000,
      lastUsedAt: 1_700_000_001_000,
      canRestart: false,
      reason: 'sensitive-argv',
    },
  ],
  starting: [
    {
      recipeId: 'recipe-secret-2',
      pid: 9876,
      projectName: 'shop-api',
      startedAt: 1_700_000_004_000,
      logTail: 'SUPER SECRET LOG',
    },
  ],
  ignoredCount: 7,
  warnings: [
    {
      code: 'recipe-store-corrupt',
      message: '/Users/alice/.dsh secret raw warning',
    },
  ],
};

function createFakeController({
  snapshot = SNAPSHOT,
  snapshotError,
  checkPortResult,
  checkPortError,
} = {}) {
  const calls = [];
  return {
    calls,
    async getSnapshot() {
      calls.push(['getSnapshot']);
      if (snapshotError) throw snapshotError;
      return snapshot;
    },
    async checkPort(port) {
      calls.push(['checkPort', port]);
      if (checkPortError) throw checkPortError;
      return checkPortResult;
    },
  };
}

function toolByName(definitions, name) {
  const found = definitions.find((definition) => definition.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

function forbiddenModelData(text) {
  return [
    'target-secret-1',
    'recipe-secret-1',
    'recipe-secret-2',
    '/Users/alice',
    'super-secret',
    'SUPER SECRET',
    'raw warning',
    'rootPid',
    '"pids"',
    '"argv"',
    '"detail"',
    '"warnings"',
    '"logTail"',
    '"lastUsedAt"',
    '"recipeId"',
    '"ignoredCount"',
  ].filter((marker) => text.includes(marker));
}

test('definitions expose only the two read-only tools with exact input schemas', () => {
  const definitions = createToolDefinitions(createFakeController());
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    [SCAN_TOOL_NAME, CHECK_PORT_TOOL_NAME],
  );
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    ['port_master_scan', 'port_master_check_port'],
  );

  const scan = toolByName(definitions, SCAN_TOOL_NAME);
  const check = toolByName(definitions, CHECK_PORT_TOOL_NAME);

  assert.deepEqual(scan.parameters, {
    type: 'object',
    properties: {},
    additionalProperties: false,
  });

  assert.equal(check.parameters.type, 'object');
  assert.equal(check.parameters.additionalProperties, false);
  assert.deepEqual(Object.keys(check.parameters.properties), ['port']);
  assert.deepEqual(check.parameters.required, ['port']);
  const portSchema = check.parameters.properties.port;
  assert.equal(portSchema.type, 'integer');
  assert.match(portSchema.description, /1.*65535/);
  // DSH's enforced JSON Schema subset has no minimum/maximum keywords. The
  // range is stated on the parameter and enforced by execute() below.
  assert.equal('minimum' in portSchema, false);
  assert.equal('maximum' in portSchema, false);

  for (const definition of definitions) {
    assert.equal(typeof definition.description, 'string');
    assert.match(definition.description, /read-only/i);
    assert.equal(typeof definition.execute, 'function');
    assert.equal(typeof definition.output, 'object');
    assert.equal(definition.output.schema.type, 'object');
    assert.equal(typeof definition.output.render, 'function');
    assert.equal(definition.isConcurrencySafe({}), true);
  }
  assert.notEqual(scan.description, check.description);
  assert.ok(scan.description.length < 500);
  assert.ok(check.description.length < 500);
});

test('both output renderers return a pretty-printed JSON text block', () => {
  const definitions = createToolDefinitions(createFakeController());
  for (const definition of definitions) {
    const value = { sample: ['value'], count: 2 };
    assert.deepEqual(definition.output.render({}, value), [
      { type: 'text', text: JSON.stringify(value, null, 2) },
    ]);
  }
});

test('port_master_scan projects a lean, model-safe snapshot', async () => {
  const controller = createFakeController();
  const [scan] = createToolDefinitions(controller);
  const value = await scan.execute({}, { signal: new AbortController().signal });

  assert.deepEqual(value, {
    scannedAt: 1_700_000_005_000,
    services: [
      {
        projectName: 'shop',
        url: 'http://localhost:5173',
        ports: [5173, 5174],
        memoryMb: 128,
        startedAt: 1_700_000_000_000,
        framework: 'vite',
        source: 'external',
      },
    ],
    recent: [
      {
        projectName: 'shop-api',
        url: 'http://localhost:3000',
        port: 3000,
        canRestart: false,
        reason: 'sensitive-argv',
      },
    ],
    starting: [
      {
        projectName: 'shop-api',
        startedAt: 1_700_000_004_000,
      },
    ],
  });

  assert.deepEqual(controller.calls, [['getSnapshot']]);
  const serialized = JSON.stringify(value);
  assert.deepEqual(forbiddenModelData(serialized), []);
  assert.deepEqual(scan.output.render({}, value), [
    { type: 'text', text: JSON.stringify(value, null, 2) },
  ]);
});

test('port_master_scan normalizes optional/null snapshot fields without leaking extras', async () => {
  const controller = createFakeController({
    snapshot: {
      scannedAt: null,
      services: [
        {
          projectName: 'one',
          url: 'http://localhost:4000',
          ports: [4000, 4000, 0, '4001'],
          memoryMb: -4.6,
          startedAt: null,
          framework: '',
          source: 'unexpected-source',
          targetId: 'drop-me',
          secret: 'drop-me-too',
        },
      ],
      recent: [
        {
          projectName: 'recent',
          url: 'http://localhost:4001',
          port: 4001,
          canRestart: true,
          reason: null,
          recipeId: 'drop-me',
        },
      ],
      starting: [
        { projectName: 'booting', startedAt: null, pid: 42, logTail: 'drop-me' },
      ],
      warnings: [{ code: 'secret', message: 'drop-me' }],
    },
  });
  const [scan] = createToolDefinitions(controller);
  const value = await scan.execute({}, {});

  assert.deepEqual(value, {
    scannedAt: null,
    services: [
      {
        projectName: 'one',
        url: 'http://localhost:4000',
        ports: [4000],
        memoryMb: 0,
        startedAt: null,
        framework: null,
        source: 'external',
      },
    ],
    recent: [
      {
        projectName: 'recent',
        url: 'http://localhost:4001',
        port: 4001,
        canRestart: true,
        reason: null,
      },
    ],
    starting: [{ projectName: 'booting', startedAt: null }],
  });
  assert.doesNotMatch(JSON.stringify(value), /drop-me/);
});

test('port_master_scan rejects malformed snapshots instead of presenting an empty clean list', async () => {
  const controller = createFakeController({
    snapshot: { scannedAt: 123, services: 'not-an-array' },
  });
  const [scan] = createToolDefinitions(controller);
  await assert.rejects(
    () => scan.execute({}, {}),
    (error) => {
      assert.equal(error.name, 'Error');
      assert.match(error.message, /unreadable scan result|could not scan/i);
      assert.doesNotMatch(error.message, /not-an-array/);
      return true;
    },
  );
});

test('scan errors become safe Errors and never masquerade as an empty snapshot', async () => {
  const definitions = createToolDefinitions(
    createFakeController({
      snapshotError: Object.assign(
        new Error('boom at /Users/alice/private/file: secret-token'),
        { code: 'scan-failed' },
      ),
    }),
  );
  const scan = toolByName(definitions, SCAN_TOOL_NAME);
  await assert.rejects(
    () => scan.execute({}, {}),
    (error) => {
      assert.equal(error.name, 'Error');
      assert.equal(error.message, 'Port Master could not scan local services.');
      assert.doesNotMatch(error.message, /alice|secret-token|boom/);
      return true;
    },
  );

  const unsupported = toolByName(
    createToolDefinitions(
      createFakeController({
        snapshotError: Object.assign(new Error('raw secret path'), {
          name: 'ControllerError',
          code: 'SCAN_UNSUPPORTED_PLATFORM',
        }),
      }),
    ),
    SCAN_TOOL_NAME,
  );
  await assert.rejects(
    () => unsupported.execute({}, {}),
    (error) => {
      assert.match(error.message, /unavailable/i);
      assert.match(error.message, /macOS \(darwin\) only/);
      assert.doesNotMatch(error.message, /raw secret path/);
      return true;
    },
  );
});

test('port_master_check_port adds a plain-language next step for every result kind', async () => {
  const candidate = {
    port: 3000,
    inUse: true,
    kind: 'candidate',
    service: { projectName: 'shop', url: 'http://localhost:3000', actionable: true },
  };
  const candidateController = createFakeController({ checkPortResult: candidate });
  const checkCandidate = toolByName(
    createToolDefinitions(candidateController),
    CHECK_PORT_TOOL_NAME,
  );
  const candidateValue = await checkCandidate.execute({ port: 3000 }, {});
  assert.deepEqual(candidateController.calls, [['checkPort', 3000]]);
  assert.deepEqual(candidateValue.service, candidate.service);
  assert.equal(candidateValue.port, 3000);
  assert.equal(candidateValue.inUse, true);
  assert.equal(candidateValue.kind, 'candidate');
  assert.equal(typeof candidateValue.next, 'string');
  assert.match(candidateValue.next, /shop/);
  assert.match(candidateValue.next, /3000/);
  assert.match(candidateValue.next, /in use/i);
  assert.match(candidateValue.next, /端口管家/);
  assert.match(candidateValue.next, /do not stop/i);
  assert.match(candidateValue.next, /silently (switch|increment|change)/i);
  assert.deepEqual(
    Object.keys(candidateValue).sort(),
    ['inUse', 'kind', 'next', 'port', 'service'],
  );

  const protectedResult = {
    port: 5432,
    inUse: true,
    kind: 'protected',
    reason: 'This port belongs to a database service and is protected.',
  };
  const checkProtected = toolByName(
    createToolDefinitions(
      createFakeController({ checkPortResult: protectedResult }),
    ),
    CHECK_PORT_TOOL_NAME,
  );
  const protectedValue = await checkProtected.execute({ port: 5432 }, {});
  assert.deepEqual(protectedValue, {
    ...protectedResult,
    next: protectedValue.next,
  });
  assert.match(protectedValue.next, /protected/i);
  assert.match(protectedValue.next, /decide/i);
  assert.match(protectedValue.next, /do not/i);
  assert.equal('service' in protectedValue, false);

  const otherResult = {
    port: 8080,
    inUse: true,
    kind: 'other',
    reason: 'This port is in use by another local process.',
  };
  const checkOther = toolByName(
    createToolDefinitions(
      createFakeController({ checkPortResult: otherResult }),
    ),
    CHECK_PORT_TOOL_NAME,
  );
  const otherValue = await checkOther.execute({ port: 8080 }, {});
  assert.deepEqual(otherValue, { ...otherResult, next: otherValue.next });
  assert.match(otherValue.next, /another local process/i);
  assert.match(otherValue.next, /decide/i);

  const freeResult = {
    port: 5173,
    inUse: false,
    kind: 'free',
    reason: 'No local TCP listener is using this port.',
  };
  const checkFree = toolByName(
    createToolDefinitions(
      createFakeController({ checkPortResult: freeResult }),
    ),
    CHECK_PORT_TOOL_NAME,
  );
  const freeValue = await checkFree.execute({ port: 5173 }, {});
  assert.deepEqual(freeValue, { ...freeResult, next: freeValue.next });
  assert.match(freeValue.next, /free/i);
  assert.match(freeValue.next, /start/i);
});

test('port_master_check_port accepts only one integer port from 1 through 65535', async () => {
  const controller = createFakeController({
    checkPortResult: {
      port: 3000,
      inUse: false,
      kind: 'free',
      reason: 'No local TCP listener is using this port.',
    },
  });
  const check = toolByName(
    createToolDefinitions(controller),
    CHECK_PORT_TOOL_NAME,
  );

  for (const bad of [
    undefined,
    {},
    { port: 0 },
    { port: -1 },
    { port: 65536 },
    { port: 1.5 },
    { port: '3000' },
    { port: null },
    { port: Number.NaN },
    { port: Number.POSITIVE_INFINITY },
  ]) {
    await assert.rejects(
      () => check.execute(bad, {}),
      /integer between 1 and 65535|only.*port|requires a port/i,
    );
  }
  for (const extra of [
    { port: 3000, force: true },
    { port: 3000, targetId: 't-1' },
  ]) {
    await assert.rejects(() => check.execute(extra, {}), /only|accepts/i);
  }
  assert.deepEqual(controller.calls, []);

  await check.execute({ port: 1 }, {});
  await check.execute({ port: 65535 }, {});
  assert.deepEqual(controller.calls, [
    ['checkPort', 1],
    ['checkPort', 65535],
  ]);
});

test('check-port errors are safe and unexpected fields from the controller are not passed through', async () => {
  const errorController = createFakeController({
    checkPortError: Object.assign(
      new Error('secret stack /Users/alice/private: super-secret'),
      { code: 'SCAN_PS_FAILED' },
    ),
  });
  const failing = toolByName(
    createToolDefinitions(errorController),
    CHECK_PORT_TOOL_NAME,
  );
  await assert.rejects(
    () => failing.execute({ port: 3000 }, {}),
    (error) => {
      assert.equal(error.name, 'Error');
      assert.equal(error.message, 'Port Master could not read the local process table.');
      assert.doesNotMatch(error.message, /alice|secret|stack/);
      return true;
    },
  );

  const unknownFailure = toolByName(
    createToolDefinitions(
      createFakeController({ checkPortError: new Error('boom /secret') }),
    ),
    CHECK_PORT_TOOL_NAME,
  );
  await assert.rejects(
    () => unknownFailure.execute({ port: 3000 }, {}),
    (error) => {
      assert.equal(error.message, 'Port Master could not check that port.');
      assert.doesNotMatch(error.message, /boom|secret/);
      return true;
    },
  );

  const extraFields = toolByName(
    createToolDefinitions(
      createFakeController({
        checkPortResult: {
          port: 3000,
          inUse: true,
          kind: 'other',
          reason: 'This port is in use by another local process.',
          targetId: 'must-not-leak',
          argv: ['node', 'secret.js'],
          pids: [42],
        },
      }),
    ),
    CHECK_PORT_TOOL_NAME,
  );
  const value = await extraFields.execute({ port: 3000 }, {});
  assert.equal('targetId' in value, false);
  assert.equal('argv' in value, false);
  assert.equal('pids' in value, false);
  assert.doesNotMatch(JSON.stringify(value), /must-not-leak|secret\.js/);
});

test('the system prompt section is short, bilingual, and makes no enforcement claim', () => {
  assert.equal(PROMPT_SECTION.name, 'port-master');
  assert.equal(PROMPT_SECTION.order, 900);
  const text = PROMPT_SECTION.text;
  assert.equal(typeof text, 'string');
  assert.ok(text.length > 80 && text.length < 1200);
  assert.match(text, /port_master_check_port/);
  assert.match(text, /Before starting/i);
  assert.match(text, /端口管家/);
  assert.match(text, /not silently|Never silently|不要无提示/);
  assert.match(text, /启动[^。]*前/);
  assert.doesNotMatch(
    text,
    /\b(enforce|enforces|enforced|intercept|intercepts|blocks?|prevents?)\b/i,
  );
});
