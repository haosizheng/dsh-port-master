import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readProjectInfo, detectCommandFramework } from '../src/project.js';

const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const fixture = (name) => path.join(fixturesDir, name);

function manifestReader(manifest) {
  const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
  return async (filePath) => {
    assert.equal(path.basename(filePath), 'package.json');
    return text;
  };
}

test('readProjectInfo reads package name and framework from fixture directories', async () => {
  assert.deepEqual(await readProjectInfo(fixture('project-vite')), {
    name: 'vite-demo',
    framework: 'vite',
  });
  assert.deepEqual(await readProjectInfo(fixture('project-next-scoped')), {
    name: '@acme/web-console',
    framework: 'next',
  });
  assert.deepEqual(await readProjectInfo(fixture('project-flask-no-name')), {
    name: 'project-flask-no-name',
    framework: 'flask',
  });
});

test('readProjectInfo never throws for missing or malformed package.json', async () => {
  assert.deepEqual(await readProjectInfo(fixture('project-malformed')), {
    name: 'project-malformed',
    framework: null,
  });
  assert.deepEqual(await readProjectInfo(fixture('project-no-manifest')), {
    name: 'project-no-manifest',
    framework: null,
  });
  assert.deepEqual(
    await readProjectInfo(fixture('project-no-manifest') + path.sep),
    { name: 'project-no-manifest', framework: null },
  );
});

test('readProjectInfo reads only package.json through the injected reader and survives read errors', async () => {
  const cwd = path.join('/tmp', 'port-master-fixture', 'my-app');
  const calls = [];
  const result = await readProjectInfo(cwd, {
    readFile: async (filePath) => {
      calls.push(filePath);
      const error = new Error('EACCES: permission denied');
      error.code = 'EACCES';
      throw error;
    },
  });

  assert.deepEqual(result, { name: 'my-app', framework: null });
  assert.deepEqual(calls, [path.join(cwd, 'package.json')]);
});

test('readProjectInfo detects every supported framework from dependencies or devDependencies', async () => {
  const cases = [
    ['next', { dependencies: { next: '^14.2.0' } }],
    ['vite', { devDependencies: { vite: '^5.4.0' } }],
    ['astro', { dependencies: { astro: '^4.0.0' } }],
    ['nuxt', { devDependencies: { nuxt: '^3.12.0' } }],
    ['flask', { dependencies: { flask: '>=3.0' } }],
    ['fastapi', { dependencies: { fastapi: '>=0.110' } }],
    ['django', { devDependencies: { django: '>=4.2' } }],
  ];

  for (const [framework, manifest] of cases) {
    assert.deepEqual(
      await readProjectInfo('/tmp/demo-app', { readFile: manifestReader(manifest) }),
      { name: 'demo-app', framework },
      framework,
    );
  }
});

test('readProjectInfo uses a deterministic framework priority and ignores non-runtime dependency sections', async () => {
  const priorityCases = [
    [
      'next',
      { dependencies: { django: '4', vite: '5' }, devDependencies: { next: '14' } },
    ],
    ['vite', { dependencies: { django: '4', vite: '5' } }],
    ['flask', { dependencies: { django: '4', flask: '3' } }],
  ];
  for (const [framework, manifest] of priorityCases) {
    assert.deepEqual(
      await readProjectInfo('/tmp/demo-app', { readFile: manifestReader(manifest) }),
      { name: 'demo-app', framework },
      framework,
    );
  }

  const ignored = [
    { dependencies: { react: '^18' }, devDependencies: { typescript: '^5' } },
    { peerDependencies: { vite: '^5' }, optionalDependencies: { next: '^14' } },
    { dependencies: ['vite'], devDependencies: 'nuxt' },
    { dependencies: { vite: '' }, devDependencies: { astro: 4 } },
    { dependencies: null, devDependencies: [] },
  ];
  for (const manifest of ignored) {
    assert.deepEqual(
      await readProjectInfo('/tmp/demo-app', { readFile: manifestReader(manifest) }),
      { name: 'demo-app', framework: null },
      JSON.stringify(manifest),
    );
  }
});

test('readProjectInfo falls back on unusable names and non-object manifests', async () => {
  const cases = [
    [{ name: '   ', dependencies: { nuxt: '^3' } }, { name: 'demo-app', framework: 'nuxt' }],
    [{ name: 42 }, { name: 'demo-app', framework: null }],
    [{ name: '  padded-name  ' }, { name: 'padded-name', framework: null }],
    [{ name: '', devDependencies: { astro: '^4' } }, { name: 'demo-app', framework: 'astro' }],
    ['null', { name: 'demo-app', framework: null }],
    ['[]', { name: 'demo-app', framework: null }],
    ['"text"', { name: 'demo-app', framework: null }],
    ['123', { name: 'demo-app', framework: null }],
    ['{bad json', { name: 'demo-app', framework: null }],
  ];

  for (const [manifest, expected] of cases) {
    assert.deepEqual(
      await readProjectInfo('/tmp/demo-app', { readFile: manifestReader(manifest) }),
      expected,
      JSON.stringify(manifest),
    );
  }
});

test('detectCommandFramework recognises JavaScript framework commands', () => {
  const cases = [
    ['vite', 'vite'],
    ['vite --host 127.0.0.1 --port 5173', 'vite'],
    ['/Users/dev/app/node_modules/.bin/vite --host', 'vite'],
    ['node /Users/dev/app/node_modules/vite/bin/vite.js --host', 'vite'],
    ['npx vite --port 3000', 'vite'],
    ['npx --yes vite', 'vite'],
    ['npm exec -- vite --port 3000', 'vite'],
    ['pnpm exec vite', 'vite'],
    ['pnpm dlx vite', 'vite'],
    ['yarn dlx vite', 'vite'],
    ['bunx vite', 'vite'],
    ['env NODE_ENV=development node /Users/dev/app/node_modules/vite/bin/vite.js', 'vite'],
    ['/usr/bin/env PORT=3000 vite', 'vite'],
    ['node --inspect /Users/dev/app/node_modules/vite/bin/vite.js', 'vite'],
    ['node --require dotenv/config /Users/dev/app/node_modules/vite/bin/vite.js', 'vite'],
    ['next dev', 'next'],
    ['next dev -p 3001', 'next'],
    ['npx next dev --turbopack', 'next'],
    ['node /Users/dev/app/node_modules/next/dist/bin/next dev', 'next'],
    ['/Users/dev/app/node_modules/.bin/next dev', 'next'],
    ['astro dev --host', 'astro'],
    ['node /Users/dev/app/node_modules/astro/astro.js dev', 'astro'],
    ['nuxt dev', 'nuxt'],
    ['nuxi dev --port 3001', 'nuxt'],
    ['node /Users/dev/app/node_modules/nuxt/bin/nuxt.mjs dev', 'nuxt'],
  ];

  for (const [commandLine, expected] of cases) {
    assert.equal(detectCommandFramework(commandLine), expected, commandLine);
  }
});

test('detectCommandFramework recognises Python framework commands', () => {
  const cases = [
    ['flask run', 'flask'],
    ['flask run --debug --port 5000', 'flask'],
    ['flask --app app run', 'flask'],
    ['python3 -m flask run --port 5001', 'flask'],
    ['/Users/dev/app/.venv/bin/python3 -u -m flask run', 'flask'],
    ['python3 /Users/dev/app/.venv/bin/flask run', 'flask'],
    ['uvicorn app:app --reload', 'uvicorn'],
    ['/Users/dev/app/.venv/bin/uvicorn app:app --host 127.0.0.1', 'uvicorn'],
    ['python3 -m uvicorn app:app --host 127.0.0.1', 'uvicorn'],
    ['python manage.py runserver 8000', 'django'],
    ['python3 /Users/dev/app/manage.py runserver 0.0.0.0:8000', 'django'],
    ['/Users/dev/app/.venv/bin/python3 manage.py runserver', 'django'],
    ['python3 -m http.server 8000', 'http.server'],
    ['python3 -m http.server', 'http.server'],
    ['/opt/homebrew/bin/python3.12 -m http.server --bind 127.0.0.1', 'http.server'],
    ['env FLASK_APP=app python3 -m flask run', 'flask'],
  ];

  for (const [commandLine, expected] of cases) {
    assert.equal(detectCommandFramework(commandLine), expected, commandLine);
  }
});

test('detectCommandFramework does not guess from arguments, package scripts, or unrelated processes', () => {
  const cases = [
    'npm run dev -- --port 3000',
    'pnpm dev',
    'yarn dev',
    'npm run vite',
    'node /Users/dev/vite-demo/server.js',
    'node server.js vite',
    'node /Users/dev/app/node_modules/vitest/vitest.mjs',
    'python3 app.py --theme astro',
    'python3 -m pip install flask',
    'python3 -m pip install uvicorn',
    'next build',
    'next start',
    'flask --version',
    'flask shell',
    'python3 manage.py migrate',
    'npx create-vite@latest my-app',
    'echo vite',
    'sh -c vite --host',
    'ruby -run -e httpd . -p 8000',
    '',
    '   ',
    null,
    undefined,
  ];

  for (const commandLine of cases) {
    assert.equal(detectCommandFramework(commandLine), null, String(commandLine));
  }
});
