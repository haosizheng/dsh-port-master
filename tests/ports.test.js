import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import {
  applyPortOverride,
  choosePort,
  isPortFree,
} from '../src/ports.js';

// --- real loopback helpers -------------------------------------------------

function listenOn(host, port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

// Independent of isPortFree: can a plain node server still bind this address?
// Resolves true, false, or 'unsupported' when IPv6 is not available.
function canBind(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (error) => {
      resolve(error && error.code === 'EAFNOSUPPORT' ? 'unsupported' : false);
    });
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFreeLoopbackPort() {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const seed = await listenOn('127.0.0.1');
    const port = seed.address().port;
    await closeServer(seed);
    const v4 = await canBind('127.0.0.1', port);
    const v6 = await canBind('::1', port);
    if (v4 === true && (v6 === true || v6 === 'unsupported')) return port;
  }
  throw new Error('could not find a port free on both loopback addresses');
}

// --- isPortFree ------------------------------------------------------------

test('isPortFree rejects invalid port numbers without touching the network', async () => {
  for (const port of [0, -1, 65536, 3000.5, '3000', null, undefined, NaN, Infinity]) {
    assert.equal(await isPortFree(port), false, `port ${String(port)}`);
  }
});

test('isPortFree is false while a 127.0.0.1 listener holds the port', async () => {
  const server = await listenOn('127.0.0.1');
  try {
    assert.equal(await isPortFree(server.address().port), false);
  } finally {
    await closeServer(server);
  }
});

test('isPortFree checks the IPv6 loopback listener too when available', async (t) => {
  let server;
  try {
    server = await listenOn('::1');
  } catch (error) {
    if (
      error &&
      ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)
    ) {
      t.skip(`IPv6 loopback unavailable (${error.code})`);
      return;
    }
    throw error;
  }
  try {
    // Binding 127.0.0.1 on this port would succeed: only the ::1 probe can
    // prove that the port is not free.
    assert.equal(await isPortFree(server.address().port), false);
  } finally {
    await closeServer(server);
  }
});

test('isPortFree is true for an unused port and releases both probes immediately', async () => {
  const port = await findFreeLoopbackPort();

  assert.equal(await isPortFree(port), true);
  // A second probe only succeeds if the first probe closed its sockets.
  assert.equal(await isPortFree(port), true);

  // The port remains directly bindable after the probes.
  const server = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(probe));
  });
  try {
    assert.equal(server.address().port, port);
  } finally {
    await closeServer(server);
  }
});

// --- choosePort ------------------------------------------------------------

function recorder(free, calls) {
  return async (port) => {
    calls.push(port);
    return free.has(port);
  };
}

test('choosePort returns the original port when it is free', async () => {
  const calls = [];
  const port = await choosePort({
    originalPort: 3000,
    blockedPorts: [],
    isFree: recorder(new Set([3000, 3001]), calls),
  });
  assert.equal(port, 3000);
  assert.deepEqual(calls, [3000]);
});

test('choosePort searches upward when the original port is occupied', async () => {
  const calls = [];
  const port = await choosePort({
    originalPort: 3000,
    blockedPorts: [],
    isFree: recorder(new Set([3002, 3003]), calls),
  });
  assert.equal(port, 3002);
  assert.deepEqual(calls, [3000, 3001, 3002]);
});

test('choosePort skips blocked ports without probing them', async () => {
  const calls = [];
  const port = await choosePort({
    originalPort: 3000,
    blockedPorts: [3001, 3002],
    isFree: recorder(new Set([3003]), calls),
  });
  assert.equal(port, 3003);
  assert.deepEqual(calls, [3000, 3003]);
});

test('choosePort also skips a blocked original port and accepts a Set', async () => {
  const calls = [];
  const port = await choosePort({
    originalPort: 3000,
    blockedPorts: new Set([3000, 3001]),
    isFree: recorder(new Set([3002]), calls),
  });
  assert.equal(port, 3002);
  assert.deepEqual(calls, [3002]);
});

test('choosePort honours span as the maximum upward distance', async () => {
  const reaches = async (span, free, originalPort = 5000) => {
    const calls = [];
    const port = await choosePort({
      originalPort,
      blockedPorts: [],
      span,
      isFree: recorder(new Set(free), calls),
    });
    return { port, calls };
  };

  assert.deepEqual(await reaches(2, [5002]), {
    port: 5002,
    calls: [5000, 5001, 5002],
  });
  assert.deepEqual(await reaches(1, [5002]), {
    port: null,
    calls: [5000, 5001],
  });
  assert.deepEqual(await reaches(0, [5000]), { port: 5000, calls: [5000] });
  assert.deepEqual(await reaches(0, [5001]), { port: null, calls: [5000] });
});

test('choosePort defaults to a 20-port upward search span', async () => {
  const insideCalls = [];
  const inside = await choosePort({
    originalPort: 3000,
    blockedPorts: [],
    isFree: recorder(new Set([3020]), insideCalls),
  });
  assert.equal(inside, 3020);
  assert.equal(insideCalls.at(-1), 3020);

  const outsideCalls = [];
  const outside = await choosePort({
    originalPort: 3000,
    blockedPorts: [],
    isFree: recorder(new Set([3021]), outsideCalls),
  });
  assert.equal(outside, null);
  assert.equal(outsideCalls.length, 21);
  assert.equal(outsideCalls.at(-1), 3020);
});

test('choosePort never searches past port 65535', async () => {
  const calls = [];
  const result = await choosePort({
    originalPort: 65534,
    blockedPorts: [],
    isFree: recorder(new Set(), calls),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, [65534, 65535]);

  const topCalls = [];
  assert.equal(
    await choosePort({
      originalPort: 65535,
      blockedPorts: [],
      isFree: recorder(new Set(), topCalls),
    }),
    null,
  );
  assert.deepEqual(topCalls, [65535]);
});

test('choosePort skips a port whose probe throws instead of claiming it is free', async () => {
  const calls = [];
  const port = await choosePort({
    originalPort: 3000,
    blockedPorts: [],
    isFree: async (candidate) => {
      calls.push(candidate);
      if (candidate === 3001) throw new Error('probe failed');
      return candidate === 3002;
    },
  });
  assert.equal(port, 3002);
  assert.deepEqual(calls, [3000, 3001, 3002]);
});

test('choosePort returns null for an invalid original port', async () => {
  for (const originalPort of [0, -1, 65536, 3000.5, '3000', NaN]) {
    let probed = false;
    const result = await choosePort({
      originalPort,
      blockedPorts: [],
      isFree: async () => {
        probed = true;
        return true;
      },
    });
    assert.equal(result, null, `original ${String(originalPort)}`);
    assert.equal(probed, false);
  }
});

// --- applyPortOverride -----------------------------------------------------

function override(overrides = {}) {
  return applyPortOverride({
    argv: ['npm', 'run', 'dev'],
    framework: 'vite',
    originalPort: 5173,
    targetPort: 5174,
    ...overrides,
  });
}

function separatorCount(argv) {
  return argv.filter((token) => token === '--').length;
}

test('applyPortOverride returns the original argv unchanged when ports match', () => {
  for (const framework of ['vite', 'next', 'flask', 'http.server', 'uvicorn', null]) {
    const argv = ['npm', 'run', 'dev', '--', '--port', '5173'];
    const result = applyPortOverride({
      argv,
      framework,
      originalPort: 5173,
      targetPort: 5173,
    });
    assert.deepEqual(result, { argv, env: {}, strategy: 'unchanged' });
    assert.notEqual(result.argv, argv);
  }
});

test('applyPortOverride uses only env.PORT for unknown frameworks', () => {
  for (const framework of [null, undefined, 'astro', 'nuxt', 'django', 'fastapi', 'express', 'node']) {
    const argv = ['npm', 'run', 'dev'];
    const result = override({ argv, framework });
    assert.equal(result.strategy, 'env');
    assert.deepEqual(result.argv, argv);
    assert.notEqual(result.argv, argv);
    assert.deepEqual(result.env, { PORT: '5174' });
  }
});

test('applyPortOverride adds -- --port for Vite behind npm/pnpm/yarn/bun scripts', () => {
  const cases = [
    ['npm', 'run', 'dev'],
    ['pnpm', 'dev'],
    ['pnpm', 'run', 'dev'],
    ['yarn', 'run', 'dev'],
    ['bun', 'run', 'dev'],
    ['npm', 'start'],
  ];
  for (const argv of cases) {
    const result = override({ argv });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, [...argv, '--', '--port', '5174']);
    assert.deepEqual(result.env, {});
    assert.equal(separatorCount(result.argv), 1);
  }
});

test('applyPortOverride replaces existing Vite port flags without adding a second --', () => {
  const cases = [
    [['npm', 'run', 'dev', '--', '--port', '5173'], ['npm', 'run', 'dev', '--', '--port', '5174']],
    [['npm', 'run', 'dev', '--', '--port=5173'], ['npm', 'run', 'dev', '--', '--port=5174']],
    [
      ['npm', 'run', 'dev', '--', '--port', '5173', '--strictPort'],
      ['npm', 'run', 'dev', '--', '--port', '5174', '--strictPort'],
    ],
    [['pnpm', 'dev', '--port', '5173'], ['pnpm', 'dev', '--port', '5174']],
  ];
  for (const [argv, expected] of cases) {
    const result = override({ argv });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, expected);
    assert.equal(
      separatorCount(result.argv),
      separatorCount(argv),
      'must not add or remove the script separator',
    );
  }
});

test('applyPortOverride appends to an existing script argument tail without another --', () => {
  for (const argv of [
    ['npm', 'run', 'dev', '--', '--host', '127.0.0.1'],
    ['npm', 'run', 'dev', '--'],
  ]) {
    const result = override({ argv });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, [...argv, '--port', '5174']);
    assert.equal(separatorCount(result.argv), 1);
  }
});

test('applyPortOverride handles direct Vite commands, including a node-wrapped CLI', () => {
  const cases = [
    [['vite'], ['vite', '--port', '5174']],
    [['vite', '--port', '5173'], ['vite', '--port', '5174']],
    [['vite', '--port=5173'], ['vite', '--port=5174']],
    [['vite', '--host', '127.0.0.1'], ['vite', '--host', '127.0.0.1', '--port', '5174']],
    [
      ['node', '/Users/alice/projects/shop/node_modules/.bin/vite', '--port', '5173'],
      ['node', '/Users/alice/projects/shop/node_modules/.bin/vite', '--port', '5174'],
    ],
  ];
  for (const [argv, expected] of cases) {
    const result = override({ argv, framework: 'vite' });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, expected);
    assert.deepEqual(result.env, {});
  }
});

test('applyPortOverride appends or replaces Next dev port flags', () => {
  const cases = [
    [['next', 'dev'], ['next', 'dev', '--port', '5174']],
    [['next', 'dev', '-p', '3001'], ['next', 'dev', '-p', '5174']],
    [['next', 'dev', '--port', '3001'], ['next', 'dev', '--port', '5174']],
    [['next', 'dev', '--port=3001'], ['next', 'dev', '--port=5174']],
    [['next', 'dev', '--turbopack'], ['next', 'dev', '--turbopack', '--port', '5174']],
  ];
  for (const [argv, expected] of cases) {
    const result = override({ argv, framework: 'next' });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, expected);
  }
});

test('applyPortOverride uses the script separator for Next behind package managers', () => {
  for (const argv of [
    ['npm', 'run', 'dev'],
    ['pnpm', 'dev'],
    ['bun', 'run', 'dev'],
  ]) {
    const result = override({ argv, framework: 'next' });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, [...argv, '--', '--port', '5174']);
  }
  assert.deepEqual(
    override({
      argv: ['npm', 'run', 'dev', '--', '-p', '3001'],
      framework: 'next',
    }).argv,
    ['npm', 'run', 'dev', '--', '-p', '5174'],
  );
});

test('applyPortOverride handles flask run with an explicit port flag', () => {
  const cases = [
    [['flask', 'run'], ['flask', 'run', '--port', '5174']],
    [['flask', 'run', '--port', '5000'], ['flask', 'run', '--port', '5174']],
    [
      ['python', '-m', 'flask', 'run', '--port', '5000'],
      ['python', '-m', 'flask', 'run', '--port', '5174'],
    ],
    [['python3', '/Users/alice/shop/flask', 'run'], ['python3', '/Users/alice/shop/flask', 'run', '--port', '5174']],
  ];
  for (const [argv, expected] of cases) {
    const result = override({ argv, framework: 'flask' });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, expected);
  }
});

test('applyPortOverride replaces or appends python -m http.server positional ports', () => {
  const cases = [
    [
      ['python', '-m', 'http.server', '8000'],
      ['python', '-m', 'http.server', '8001'],
    ],
    [['python3', '-m', 'http.server'], ['python3', '-m', 'http.server', '8001']],
    [
      ['python3', '-m', 'http.server', '8000', '--bind', '127.0.0.1'],
      ['python3', '-m', 'http.server', '8001', '--bind', '127.0.0.1'],
    ],
    [
      ['python3', '-m', 'http.server', '--bind', '127.0.0.1', '8000'],
      ['python3', '-m', 'http.server', '--bind', '127.0.0.1', '8001'],
    ],
    [
      ['python3', '-m', 'http.server', '8000', '--directory', '/tmp'],
      ['python3', '-m', 'http.server', '8001', '--directory', '/tmp'],
    ],
  ];
  for (const [argv, expected] of cases) {
    const result = override({
      argv,
      framework: 'http.server',
      originalPort: 8000,
      targetPort: 8001,
    });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, expected);
  }
});

test('applyPortOverride does not mistake an http.server option value for its port', () => {
  const result = override({
    argv: ['python3', '-m', 'http.server', '--directory', '3000'],
    framework: 'http.server',
    originalPort: 8000,
    targetPort: 8001,
  });
  assert.equal(result.strategy, 'argv');
  assert.deepEqual(result.argv, [
    'python3',
    '-m',
    'http.server',
    '--directory',
    '3000',
    '8001',
  ]);
});

test('applyPortOverride appends or replaces uvicorn --port flags', () => {
  const cases = [
    [['uvicorn', 'app:app'], ['uvicorn', 'app:app', '--port', '5174']],
    [['uvicorn', 'app:app', '--port', '8000'], ['uvicorn', 'app:app', '--port', '5174']],
    [
      ['python', '-m', 'uvicorn', 'app:app', '--port=8000'],
      ['python', '-m', 'uvicorn', 'app:app', '--port=5174'],
    ],
    [['uvicorn', 'app:app', '--reload'], ['uvicorn', 'app:app', '--reload', '--port', '5174']],
  ];
  for (const [argv, expected] of cases) {
    const result = override({ argv, framework: 'uvicorn' });
    assert.equal(result.strategy, 'argv');
    assert.deepEqual(result.argv, expected);
  }
});

test('applyPortOverride falls back to env.PORT when a known framework launch shape is unrecognised', () => {
  for (const [argv, framework] of [
    [['node', 'server.js'], 'vite'],
    [['node', 'server.js'], 'next'],
    [['python', 'app.py'], 'http.server'],
    [['flask', '--app', 'app', 'run'], 'flask'],
    [['uvicorn'], 'vite'],
  ]) {
    const result = override({ argv, framework });
    assert.equal(result.strategy, 'env', `${framework}: ${argv.join(' ')}`);
    assert.deepEqual(result.argv, argv);
    assert.deepEqual(result.env, { PORT: '5174' });
  }
});

test('applyPortOverride never mutates its input arrays', () => {
  const argv = ['vite', '--port', '5173'];
  const result = override({ argv, framework: 'vite' });
  assert.notEqual(result.argv, argv);
  assert.deepEqual(argv, ['vite', '--port', '5173']);
  result.argv.push('mutated');
  assert.deepEqual(argv, ['vite', '--port', '5173']);
});

test('applyPortOverride rejects an invalid target port', () => {
  for (const targetPort of [0, 65536, 3000.5, '3001', NaN]) {
    assert.throws(
      () => override({ targetPort }),
      (error) => error instanceof RangeError,
      `target ${String(targetPort)}`,
    );
  }
});
