import test from 'node:test';
import assert from 'node:assert/strict';

import {
  inferRecipeFromService,
  isSensitiveArgv,
  recipeFromLaunch,
  redactArgv,
} from '../src/recipes.js';

const NOW = 1_700_000_000_000;
const CWD = '/Users/alice/projects/shop';
const REDACTED = '***';

const GITHUB_TOKEN = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const OPENAI_TOKEN = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWx';
const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const HIGH_ENTROPY = 'Q2hhbGxlbmdlU2VjcmV0VmFsdWUxMjM0NTY3ODkw';
const LONG_HEX = '0123456789abcdef'.repeat(4);

// Independent, hand-written recipe construction (never derived from the code
// under test) so exact-field assertions are meaningful.
function launch(overrides = {}) {
  return {
    cwd: CWD,
    projectName: 'shop',
    argv: ['npm', 'run', 'dev'],
    port: 5173,
    framework: 'vite',
    source: 'managed',
    now: NOW,
    ...overrides,
  };
}

function makeService(overrides = {}) {
  return {
    targetId: 'target-1',
    rootPid: 4242,
    pids: [4242, 4243],
    cwd: CWD,
    projectName: 'shop',
    framework: 'vite',
    ports: [5173],
    primaryPort: 5173,
    host: '127.0.0.1',
    url: 'http://127.0.0.1:5173/',
    memoryKb: 51200,
    startedAt: NOW - 5000,
    command: 'npm run dev',
    executable: 'npm',
    confidence: 'high',
    ...overrides,
  };
}

function makeProcess(command, overrides = {}) {
  return {
    pid: 4242,
    ppid: 1,
    pgid: 4242,
    uid: 501,
    startedAt: NOW - 6000,
    rssKb: 9000,
    command,
    executable: 'npm',
    ...overrides,
  };
}

function infer(command, serviceOverrides = {}, processOverrides = {}) {
  return inferRecipeFromService(
    makeService({ command, ...serviceOverrides }),
    makeProcess(command, processOverrides),
    { now: NOW },
  );
}

// --- isSensitiveArgv -------------------------------------------------------

test('isSensitiveArgv accepts ordinary development argv', () => {
  assert.equal(isSensitiveArgv(['vite', '--port', '3000']), false);
  assert.equal(isSensitiveArgv(['npm', 'run', 'dev']), false);
  assert.equal(
    isSensitiveArgv([
      'python3',
      '-m',
      'http.server',
      '8000',
      '--bind',
      '127.0.0.1',
    ]),
    false,
  );
  assert.equal(isSensitiveArgv(['node', 'server.js', '--color', '#ff00aa']), false);
  assert.equal(isSensitiveArgv([]), false);
});

test('isSensitiveArgv recognises secret-ish flags with separated values', () => {
  const cases = [
    ['--token', 'abc123'],
    ['--password', 'hunter2'],
    ['--passwd', 'hunter2'],
    ['--api-key', 'abc123'],
    ['--api_key', 'abc123'],
    ['--client-secret', 'abc123'],
    ['--auth', 'abc123'],
    ['--cookie', 'abc123'],
    ['--accessToken', 'abc123'],
  ];
  for (const flag of cases) {
    assert.equal(
      isSensitiveArgv(['node', 'server.js', ...flag]),
      true,
      `expected ${flag[0]} to be sensitive`,
    );
  }
});

test('isSensitiveArgv recognises secret-ish flags with inline values', () => {
  for (const token of [
    '--token=abc123',
    '--password=hunter2',
    '--passwd=hunter2',
    '--api-key=abc123',
    '--api_key=abc123',
    '--client-secret=abc123',
    '--auth=abc123',
    '--cookie=abc123',
    '--accessToken=abc123',
  ]) {
    assert.equal(
      isSensitiveArgv(['vite', token]),
      true,
      `expected ${token} to be sensitive`,
    );
  }
  assert.equal(isSensitiveArgv(['API_KEY=abc123', 'node', 'server.js']), true);
});

test('isSensitiveArgv needs a value for a secret-ish flag name', () => {
  assert.equal(isSensitiveArgv(['vite', '--token']), false);
  assert.equal(isSensitiveArgv(['vite', '--cookie']), false);
  assert.equal(isSensitiveArgv(['vite', '--token=']), false);
  assert.equal(isSensitiveArgv(['vite', '--auth=']), false);
});

test('isSensitiveArgv does not flag lookalike flag names', () => {
  assert.equal(isSensitiveArgv(['vite', '--tokenizer', 'fast']), false);
  assert.equal(isSensitiveArgv(['vite', '--author', 'alice']), false);
  assert.equal(isSensitiveArgv(['vite', '--secretary=1']), false);
  assert.equal(isSensitiveArgv(['vite', '--port', '3000']), false);
  assert.equal(isSensitiveArgv(['vite', '--host', '127.0.0.1']), false);
});

test('isSensitiveArgv detects obvious token-like values and credential URLs', () => {
  for (const token of [
    GITHUB_TOKEN,
    OPENAI_TOKEN,
    JWT,
    HIGH_ENTROPY,
    LONG_HEX,
    'xoxb-1234567890-abcdefghijklmnopqrstuv',
    'AKIAIOSFODNN7EXAMPLE',
    'AIzaSyB1234567890abcdefghijklmnopqrstuv',
  ]) {
    assert.equal(
      isSensitiveArgv(['node', 'server.js', token]),
      true,
      `expected token-like value ${token.slice(0, 14)}... to be sensitive`,
    );
  }

  assert.equal(
    isSensitiveArgv([
      'curl',
      'https://user:s3cret@example.test/api',
    ]),
    true,
  );
  assert.equal(
    isSensitiveArgv(['curl', 'https://api.example.test/x?token=abc123']),
    true,
  );
});

test('isSensitiveArgv does not flag long ordinary paths or flags', () => {
  assert.equal(
    isSensitiveArgv([
      'node',
      '/Users/alice/projects/a-really-long-project-name/node_modules/.bin/server.js',
    ]),
    false,
  );
  assert.equal(
    isSensitiveArgv(['node', '--experimental-flag-with-a-long-name']),
    false,
  );
  assert.equal(isSensitiveArgv(['vite', '--host', '127.0.0.1']), false);
});

// --- redactArgv ------------------------------------------------------------

test('redactArgv masks the value after a secret-ish flag and keeps other args', () => {
  const argv = ['node', 'server.js', '--token', 'abc123', '--port', '3000'];
  const snapshot = [...argv];
  assert.deepEqual(redactArgv(argv), [
    'node',
    'server.js',
    '--token',
    REDACTED,
    '--port',
    '3000',
  ]);
  assert.deepEqual(argv, snapshot, 'input argv must not be mutated');
});

test('redactArgv masks inline flag values and env-style assignments', () => {
  assert.deepEqual(
    redactArgv(['vite', '--api-key=abc123', '--port=3000']),
    ['vite', '--api-key=***', '--port=3000'],
  );
  assert.deepEqual(redactArgv(['API_KEY=abc123', 'node', 'server.js']), [
    'API_KEY=***',
    'node',
    'server.js',
  ]);
});

test('redactArgv masks high-entropy and token-like positional values', () => {
  assert.deepEqual(
    redactArgv(['node', 'server.js', GITHUB_TOKEN, HIGH_ENTROPY, '--port', '3000']),
    ['node', 'server.js', REDACTED, REDACTED, '--port', '3000'],
  );
  assert.deepEqual(redactArgv(['vite', '--value', OPENAI_TOKEN]), [
    'vite',
    '--value',
    REDACTED,
  ]);
});

test('redactArgv masks credential URLs and sensitive query values', () => {
  assert.deepEqual(
    redactArgv(['curl', 'https://user:s3cret@example.test/api?token=abc123&x=1']),
    ['curl', 'https://***@example.test/api?token=***&x=1'],
  );
  assert.deepEqual(
    redactArgv(['curl', 'https://api.example.test/x?mode=dev&api_key=abc123']),
    ['curl', 'https://api.example.test/x?mode=dev&api_key=***'],
  );
});

test('isSensitiveArgv and redactArgv handle bearer and authorization header values', () => {
  assert.equal(isSensitiveArgv(['curl', '-H', 'Authorization: Bearer abc123']), true);
  assert.equal(isSensitiveArgv(['curl', '-H', 'Authorization:', 'Bearer', 'abc123']), true);

  assert.deepEqual(
    redactArgv(['curl', '-H', 'Authorization: Bearer abc123']),
    ['curl', '-H', 'Authorization: ***'],
  );
  assert.deepEqual(
    redactArgv(['curl', '-H', 'Authorization:', 'Bearer', 'abc123']),
    ['curl', '-H', 'Authorization:', 'Bearer', '***'],
  );
  assert.deepEqual(
    redactArgv(['curl', '-H', 'Authorization: Bearer', 'abc123']),
    ['curl', '-H', 'Authorization: ***', '***'],
  );
});

test('isSensitiveArgv and redactArgv handle credentials embedded in values and assignments', () => {
  const cases = [
    ['--url=https://user:pass@host', '--url=***'],
    ['--header=Authorization: Bearer abc123', '--header=***'],
    ['DATABASE_URL=postgres://user:pass@host/db', 'DATABASE_URL=***'],
    ['Bearer abc123', '***'],
    ['DATABASE_URL=postgres://user:pass@host/db?token=abc', 'DATABASE_URL=***'],
    ['--url=https://api.example.test/x?api_key=abc123', '--url=***'],
  ];

  for (const [token, masked] of cases) {
    assert.equal(
      isSensitiveArgv(['node', 'server.js', token]),
      true,
      `expected sensitive: ${token}`,
    );
    assert.deepEqual(
      redactArgv(['node', 'server.js', token]),
      ['node', 'server.js', masked],
      `expected masked output for: ${token}`,
    );
  }

  // URLs and assignments without credential material are not flagged.
  for (const token of [
    '--url=https://example.test/docs',
    '--url=https://example.test/docs?mode=dev',
    'DATABASE_URL=postgres://example.test/shop',
  ]) {
    assert.equal(isSensitiveArgv(['node', 'server.js', token]), false, token);
    assert.deepEqual(redactArgv(['node', 'server.js', token]), [
      'node',
      'server.js',
      token,
    ]);
  }
});

test('redactArgv masks a plain value after a header token with an empty value slot', () => {
  assert.deepEqual(redactArgv(['curl', '-H', 'Authorization:', 'abc123']), [
    'curl',
    '-H',
    'Authorization:',
    '***',
  ]);
  assert.deepEqual(redactArgv(['curl', '-H', 'Cookie:', 'session=abc123']), [
    'curl',
    '-H',
    'Cookie:',
    '***',
  ]);
  // A following Bearer word keeps the existing bearer-chain handling.
  assert.deepEqual(
    redactArgv(['curl', '-H', 'Authorization:', 'Bearer', 'abc123']),
    ['curl', '-H', 'Authorization:', 'Bearer', '***'],
  );
});

test('redactArgv mirrors detection when a flag token carries a sensitive query', () => {
  const argv = ['probe', '--endpoint?token=abc=1'];
  assert.equal(isSensitiveArgv(argv), true);
  assert.deepEqual(redactArgv(argv), ['probe', '***']);
});

test('redactArgv leaves ordinary argv untouched and returns a new array', () => {
  const argv = ['vite', '--host', '127.0.0.1', '--port', '3000'];
  const result = redactArgv(argv);
  assert.deepEqual(result, argv);
  assert.notEqual(result, argv);
  assert.deepEqual(redactArgv(['vite', '--author', 'alice']), [
    'vite',
    '--author',
    'alice',
  ]);
});

// --- recipeFromLaunch ------------------------------------------------------

test('recipeFromLaunch returns the exact version 1 recipe shape', () => {
  const result = recipeFromLaunch(launch());
  assert.equal(result.ok, true);

  const recipe = result.recipe;
  assert.deepEqual(Object.keys(recipe).sort(), [
    'argv',
    'createdAt',
    'cwd',
    'framework',
    'id',
    'lastUsedAt',
    'port',
    'projectName',
    'source',
    'version',
  ]);
  assert.equal(recipe.version, 1);
  assert.match(recipe.id, /^[0-9a-f]{24}$/);
  assert.equal(recipe.cwd, CWD);
  assert.equal(recipe.projectName, 'shop');
  assert.deepEqual(recipe.argv, ['npm', 'run', 'dev']);
  assert.equal(recipe.port, 5173);
  assert.equal(recipe.framework, 'vite');
  assert.equal(recipe.source, 'managed');
  assert.equal(recipe.createdAt, NOW);
  assert.equal(recipe.lastUsedAt, NOW);
  assert.equal('env' in recipe, false);
  assert.equal('logs' in recipe, false);
});

test('recipe IDs are deterministic from normalized cwd plus argv only', () => {
  const first = recipeFromLaunch(launch());
  const again = recipeFromLaunch(launch());

  const trailingSlash = recipeFromLaunch(
    launch({ cwd: `${CWD}/`, projectName: 'other-name' }),
  );
  const dotDot = recipeFromLaunch(
    launch({ cwd: '/Users/alice/projects/x/../shop' }),
  );
  const otherPort = recipeFromLaunch(launch({ port: 6000, framework: null }));

  for (const result of [again, trailingSlash, dotDot, otherPort]) {
    assert.equal(result.ok, true);
  }
  assert.equal(first.recipe.id, again.recipe.id);
  assert.equal(first.recipe.id, trailingSlash.recipe.id);
  assert.equal(trailingSlash.recipe.cwd, CWD);
  assert.equal(first.recipe.id, dotDot.recipe.id);
  assert.equal(dotDot.recipe.cwd, CWD);
  assert.equal(first.recipe.id, otherPort.recipe.id);

  const otherArgv = recipeFromLaunch(launch({ argv: ['npm', 'run', 'start'] }));
  const otherCwd = recipeFromLaunch(launch({ cwd: '/Users/alice/projects/other' }));
  assert.notEqual(first.recipe.id, otherArgv.recipe.id);
  assert.notEqual(first.recipe.id, otherCwd.recipe.id);
});

test('recipeFromLaunch derives a missing project name and stores argv defensively', () => {
  const argv = ['pnpm', 'dev'];
  const result = recipeFromLaunch(
    launch({ argv, projectName: undefined, framework: undefined }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.recipe.projectName, 'shop');
  assert.equal(result.recipe.framework, null);
  assert.deepEqual(result.recipe.argv, ['pnpm', 'dev']);

  argv.push('--port', '9999');
  assert.deepEqual(result.recipe.argv, ['pnpm', 'dev']);
});

test('recipeFromLaunch ignores non-recipe inputs such as env and logs', () => {
  const result = recipeFromLaunch(
    launch({ env: { SECRET: 'leak' }, logs: ['stdout'], pid: 123 }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.recipe).sort(), [
    'argv',
    'createdAt',
    'cwd',
    'framework',
    'id',
    'lastUsedAt',
    'port',
    'projectName',
    'source',
    'version',
  ]);
});

test('recipeFromLaunch refuses sensitive argv', () => {
  const result = recipeFromLaunch(
    launch({ argv: ['vite', '--token', 'abc123'] }),
  );
  assert.deepEqual(result, { ok: false, reason: 'sensitive-argv' });

  const tokenLike = recipeFromLaunch(
    launch({ argv: ['node', 'server.js', GITHUB_TOKEN] }),
  );
  assert.deepEqual(tokenLike, { ok: false, reason: 'sensitive-argv' });
});

test('recipeFromLaunch refuses secret-bearing flag values and env assignments', () => {
  for (const argv of [
    ['vite', '--url=https://user:pass@host'],
    ['vite', '--header=Authorization: Bearer abc123'],
    ['vite', 'DATABASE_URL=postgres://user:pass@host/db'],
    ['vite', 'Bearer abc123'],
    ['vite', 'DATABASE_URL=postgres://user:pass@host/db?token=abc'],
  ]) {
    assert.deepEqual(
      recipeFromLaunch(launch({ argv })),
      { ok: false, reason: 'sensitive-argv' },
      argv[1],
    );
  }
});

test('recipeFromLaunch rejects unusable inputs with coded reasons', () => {
  assert.deepEqual(recipeFromLaunch(launch({ cwd: '' })), {
    ok: false,
    reason: 'cwd-missing',
  });
  assert.deepEqual(recipeFromLaunch(launch({ cwd: 'relative/shop' })), {
    ok: false,
    reason: 'cwd-missing',
  });

  for (const overrides of [
    { argv: [] },
    { argv: 'npm run dev' },
    { argv: ['npm', 42] },
    { port: 0 },
    { port: 65536 },
    { port: 3000.5 },
    { port: '3000' },
    { source: 'guessed' },
    { now: NaN },
    { now: 'now' },
  ]) {
    assert.deepEqual(recipeFromLaunch(launch(overrides)), {
      ok: false,
      reason: 'invalid-input',
    });
  }
});

test('recipeFromLaunch preserves legitimate empty-string arguments after argv[0]', () => {
  const result = recipeFromLaunch(
    launch({ argv: ['node', 'server.js', '--title', ''] }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.recipe.argv, ['node', 'server.js', '--title', '']);
  assert.deepEqual(recipeFromLaunch(launch({ argv: [''] })), {
    ok: false,
    reason: 'invalid-input',
  });
});

// --- inferRecipeFromService: success shapes --------------------------------

test('inferRecipeFromService reconstructs a plain npm run dev launch', () => {
  const result = infer('npm run dev');
  assert.equal(result.ok, true);

  const recipe = result.recipe;
  assert.deepEqual(recipe.argv, ['npm', 'run', 'dev']);
  assert.equal(recipe.version, 1);
  assert.equal(recipe.cwd, CWD);
  assert.equal(recipe.projectName, 'shop');
  assert.equal(recipe.port, 5173);
  assert.equal(recipe.framework, 'vite');
  assert.equal(recipe.source, 'external');
  assert.equal(recipe.createdAt, NOW);
  assert.equal(recipe.lastUsedAt, NOW);

  const expectedId = recipeFromLaunch(
    launch({ source: 'external', argv: ['npm', 'run', 'dev'] }),
  ).recipe.id;
  assert.equal(recipe.id, expectedId);
});

test('inferRecipeFromService refuses ambiguous ps whitespace instead of trimming or collapsing it', () => {
  for (const command of [
    'npm run dev   ',
    ' npm run dev',
    'npm  run dev',
    'vite --host  --port 5173',
    'next  dev',
    'node  server.js',
    'python -m http.server  8000',
  ]) {
    assert.deepEqual(
      infer(command),
      { ok: false, reason: 'ambiguous-command' },
      JSON.stringify(command),
    );
  }

  // Exact single-space forms are still reconstructible. In particular the
  // no-value --host form is only valid when there is exactly one space before
  // the next flag.
  assert.equal(infer('npm run dev').ok, true);
  assert.equal(infer('vite --host --port 5173').ok, true);
});

test('inferRecipeFromService treats embedded credentials as sensitive-argv', () => {
  for (const command of [
    'vite --url=https://user:pass@host',
    'vite DATABASE_URL=postgres://user:pass@host/db',
    'vite --url=https://api.example.test/x?api_key=abc123',
  ]) {
    assert.deepEqual(
      infer(command, { framework: 'vite' }),
      { ok: false, reason: 'sensitive-argv' },
      command,
    );
  }
});

test('inferRecipeFromService reconstructs package-manager script shorthand and run forms', () => {
  for (const command of [
    'npm run dev',
    'npm run-script dev',
    'npm start',
    'pnpm dev',
    'pnpm run dev',
    'yarn dev',
    'yarn run dev',
    'bun dev',
    'bun run dev',
  ]) {
    const result = infer(command);
    assert.equal(result.ok, true, `expected ${command} to be inferable`);
    assert.deepEqual(result.recipe.argv, command.split(' '));
    assert.equal(result.recipe.source, 'external');
  }
});

test('inferRecipeFromService keeps an explicit port-flag tail for scripts', () => {
  for (const command of [
    'npm run dev -- --port 3000',
    'pnpm dev --port=3000',
    'bun run dev -- --port 3000 --strictPort',
    'npm run dev --host 127.0.0.1 --port 5173 --strictPort',
  ]) {
    const result = infer(command);
    assert.equal(result.ok, true, `expected ${command} to be inferable`);
    assert.deepEqual(result.recipe.argv, command.split(' '));
  }
});

test('inferRecipeFromService reconstructs direct Vite commands', () => {
  for (const command of [
    'vite',
    'vite --port 3000',
    'vite --port=3000',
    'vite --host 127.0.0.1 --port 5173 --strictPort',
    'node /Users/alice/projects/shop/node_modules/.bin/vite --port 5173',
  ]) {
    const result = infer(command);
    assert.equal(result.ok, true, `expected ${command} to be inferable`);
    assert.deepEqual(result.recipe.argv, command.split(' '));
    assert.equal(result.recipe.framework, 'vite');
  }
});

test('inferRecipeFromService reconstructs direct Next dev commands', () => {
  for (const command of [
    'next dev',
    'next dev -p 3001',
    'next dev --port 3001',
    'next dev --port=3001',
    'next dev --hostname 0.0.0.0 --turbopack',
    'node /Users/alice/projects/shop/node_modules/.bin/next dev --port 3001',
  ]) {
    const result = infer(command, { framework: 'next', port: 3001, ports: [3001], primaryPort: 3001 });
    assert.equal(result.ok, true, `expected ${command} to be inferable`);
    assert.deepEqual(result.recipe.argv, command.split(' '));
    assert.equal(result.recipe.framework, 'next');
    assert.equal(result.recipe.port, 3001);
  }
});

test('inferRecipeFromService reconstructs a simple node script with no extra args', () => {
  for (const command of ['node server.js', 'node src/server.mjs', '/usr/local/bin/node server.js']) {
    const result = infer(command, { framework: null });
    assert.equal(result.ok, true, `expected ${command} to be inferable`);
    assert.deepEqual(result.recipe.argv, command.split(' '));
    assert.equal(result.recipe.framework, null);
  }
});

test('inferRecipeFromService reconstructs python -m http.server commands', () => {
  const withPort = infer('python -m http.server 8000', {
    framework: 'http.server',
    port: 8000,
    ports: [8000],
    primaryPort: 8000,
  });
  assert.equal(withPort.ok, true);
  assert.deepEqual(withPort.recipe.argv, ['python', '-m', 'http.server', '8000']);
  assert.equal(withPort.recipe.port, 8000);

  const implicitPort = infer('python3 -m http.server', {
    framework: 'http.server',
  });
  assert.equal(implicitPort.ok, true);
  assert.deepEqual(implicitPort.recipe.argv, ['python3', '-m', 'http.server']);

  const withBind = infer('python3.11 -m http.server 8080 --bind 127.0.0.1', {
    framework: 'http.server',
    port: 8080,
    ports: [8080],
    primaryPort: 8080,
  });
  assert.equal(withBind.ok, true);
  assert.deepEqual(withBind.recipe.argv, [
    'python3.11',
    '-m',
    'http.server',
    '8080',
    '--bind',
    '127.0.0.1',
  ]);
});

test('inferRecipeFromService reconstructs flask run commands', () => {
  for (const command of [
    'flask run',
    'flask run --port 5001',
    'python -m flask run --port 5001',
  ]) {
    const result = infer(command, { framework: 'flask', port: 5001 });
    assert.equal(result.ok, true, `expected ${command} to be inferable`);
    assert.deepEqual(result.recipe.argv, command.split(' '));
    assert.equal(result.recipe.framework, 'flask');
  }
});

// --- inferRecipeFromService: conservative refusals -------------------------

test('inferRecipeFromService refuses shell wrappers', () => {
  for (const command of [
    'sh -c "vite --port 3000"',
    'bash -lc "npm run dev"',
    'zsh -c npm run dev',
    '/bin/sh -c next dev',
  ]) {
    assert.deepEqual(
      infer(command, { framework: null }),
      { ok: false, reason: 'ambiguous-command' },
      command,
    );
  }
});

test('inferRecipeFromService refuses arbitrary extra args and unknown launch shapes', () => {
  for (const [command, framework] of [
    ['npm run dev -- --inspect', 'vite'],
    ['vite --inspect', 'vite'],
    ['vite --port', 'vite'],
    ['next dev --mystery', 'next'],
    ['node server.js --inspect', 'node'],
    ['node --watch server.js', 'node'],
    ['python -m http.server 8000 extra', 'http.server'],
    ['python -m http.server 0', 'http.server'],
    ['python app.py', 'flask'],
    ['flask run --mystery', 'flask'],
    ['npx vite', 'vite'],
    ['tsx watch server.ts', 'vite'],
    ['nodemon server.js', 'node'],
    ['env FOO=bar npm run dev', 'vite'],
    ['uvicorn app:app --port 8000', 'uvicorn'],
  ]) {
    assert.deepEqual(
      infer(command, { framework }),
      { ok: false, reason: 'ambiguous-command' },
      command,
    );
  }
});

test('inferRecipeFromService refuses lossy quoting and shell metacharacters', () => {
  for (const command of [
    'node "server.js"',
    "node 'server.js'",
    'node server.js; rm -rf /tmp/x',
    'node server.js && echo done',
    'node server.js | tee out.log',
    'node server.js > out.log',
    'node server.js $(echo evil)',
    'node server.js `echo evil`',
    'node server.js\\ with\\ space',
    'node "my server.js"',
    'node server.js\necho evil',
  ]) {
    assert.deepEqual(
      infer(command, { framework: null }),
      { ok: false, reason: 'ambiguous-command' },
      JSON.stringify(command),
    );
  }
});

test('inferRecipeFromService refuses empty or unusable process commands', () => {
  for (const command of ['', '   ', null, 42, undefined]) {
    assert.deepEqual(
      infer(command, { framework: null }),
      { ok: false, reason: 'ambiguous-command' },
    );
  }

  assert.deepEqual(
    inferRecipeFromService(makeService(), undefined, { now: NOW }),
    { ok: false, reason: 'ambiguous-command' },
  );
  assert.deepEqual(
    inferRecipeFromService(undefined, makeProcess('npm run dev'), { now: NOW }),
    { ok: false, reason: 'ambiguous-command' },
  );
});

test('inferRecipeFromService reports sensitive argv before shape limits', () => {
  for (const command of [
    'vite --token abc123',
    'npm run dev -- --api-key=abc123',
    `node server.js ${GITHUB_TOKEN}`,
    'sh -c "vite --token abc123"',
  ]) {
    assert.deepEqual(
      infer(command, { framework: 'vite' }),
      { ok: false, reason: 'sensitive-argv' },
      command,
    );
  }
});

test('inferRecipeFromService requires a usable service cwd', () => {
  assert.deepEqual(
    infer('npm run dev', { cwd: '' }),
    { ok: false, reason: 'cwd-missing' },
  );
  assert.deepEqual(
    infer('npm run dev', { cwd: 'relative/shop' }),
    { ok: false, reason: 'cwd-missing' },
  );
});

test('inferRecipeFromService uses service metadata without mutating inputs', () => {
  const service = makeService({
    command: 'pnpm dev',
    framework: null,
    projectName: 'renamed-shop',
    primaryPort: 4321,
    ports: [4321, 4322],
  });
  const rootProcess = makeProcess('pnpm dev', { command: 'pnpm dev' });
  const serviceBefore = structuredClone(service);
  const processBefore = structuredClone(rootProcess);

  const result = inferRecipeFromService(service, rootProcess, { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.recipe.projectName, 'renamed-shop');
  assert.equal(result.recipe.port, 4321);
  assert.equal(result.recipe.framework, null);
  assert.deepEqual(result.recipe.argv, ['pnpm', 'dev']);
  assert.deepEqual(service, serviceBefore);
  assert.deepEqual(rootProcess, processBefore);
});

test('inferRecipeFromService works with a named process record that only has pid/command', () => {
  const result = inferRecipeFromService(
    makeService({ framework: null, command: 'node server.js' }),
    { pid: 4242, command: 'node server.js' },
    { now: NOW },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.recipe.argv, ['node', 'server.js']);
});

test('inferRecipeFromService saves the launch root cwd rather than a listener subdirectory cwd', () => {
  const MONO = '/Users/me/projects/mono';
  const WEB = '/Users/me/projects/mono/web';
  const service = makeService({
    cwd: WEB,
    launchCwd: MONO,
    command: 'npm run dev',
    primaryPort: 5173,
    ports: [5173],
  });
  const serviceBefore = structuredClone(service);

  const result = inferRecipeFromService(
    service,
    makeProcess('npm run dev'),
    { now: NOW },
  );

  assert.equal(result.ok, true);
  assert.equal(result.recipe.cwd, MONO);
  assert.deepEqual(result.recipe.argv, ['npm', 'run', 'dev']);
  assert.equal(result.recipe.port, 5173);
  assert.deepEqual(service, serviceBefore);
});

test('inferRecipeFromService ignores an unusable launchCwd and keeps the service cwd', () => {
  const service = makeService({
    cwd: CWD,
    launchCwd: 'relative/not-absolute',
    command: 'npm run dev',
  });
  const result = inferRecipeFromService(
    service,
    makeProcess('npm run dev'),
    { now: NOW },
  );

  assert.equal(result.ok, true);
  assert.equal(result.recipe.cwd, CWD);
});
