import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';

import { createRecipeStore, RecipeStoreError } from '../src/recipe-store.js';
import { recipeFromLaunch } from '../src/recipes.js';

function makeRecipe(id = 'recipe-1', lastUsedAt = 1000, overrides = {}) {
  return {
    version: 1,
    id,
    cwd: '/Users/alice/projects/shop',
    projectName: 'shop',
    argv: ['npm', 'run', 'dev'],
    port: 5173,
    framework: 'vite',
    source: 'external',
    createdAt: lastUsedAt,
    lastUsedAt,
    ...overrides,
  };
}

async function setup(t, { maxEntries } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'port-master-recipe-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'nested', 'storages', 'recipes.json');
  const options = { filePath };
  if (maxEntries !== undefined) options.maxEntries = maxEntries;
  return { root, filePath, store: createRecipeStore(options) };
}

async function writeRecipeFile(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  await writeFile(filePath, text, 'utf8');
}

function isStoreError(code) {
  return (error) => error instanceof RecipeStoreError && error.code === code;
}

test('load returns empty for a missing file and creates no directories', async (t) => {
  const { root, filePath, store } = await setup(t);

  assert.deepEqual(store.list(), []);
  assert.deepEqual(await store.load(), []);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(await readdir(root), []);
  await assert.rejects(stat(filePath), (error) => error.code === 'ENOENT');
});

test('upsert persists a recipe round-trip and creates parent directories', async (t) => {
  const { filePath, store } = await setup(t);
  const recipe = makeRecipe('alpha', 111);

  await store.load();
  await store.upsert(recipe);

  assert.deepEqual(store.list(), [recipe]);
  const disk = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.deepEqual(disk.recipes, [recipe]);
  assert.deepEqual(await readdir(path.dirname(filePath)), ['recipes.json']);

  const reopened = createRecipeStore({ filePath });
  assert.deepEqual(await reopened.load(), [recipe]);
  assert.deepEqual(reopened.list(), [recipe]);
});

test('an upsert on a fresh store reads the existing file instead of clobbering it', async (t) => {
  const { filePath, store } = await setup(t);
  await writeRecipeFile(filePath, {
    version: 1,
    recipes: [makeRecipe('old', 1000)],
  });

  await store.upsert(makeRecipe('new', 2000));
  assert.deepEqual(store.list().map((recipe) => recipe.id), ['new', 'old']);

  const reopened = createRecipeStore({ filePath });
  assert.deepEqual(
    (await reopened.load()).map((recipe) => recipe.id),
    ['new', 'old'],
  );
});

test('list sorts by lastUsedAt descending and keeps only the newest 8 by default', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  for (let index = 0; index < 10; index += 1) {
    await store.upsert(makeRecipe(`r${index}`, 1000 + index));
  }

  const expectedIds = ['r9', 'r8', 'r7', 'r6', 'r5', 'r4', 'r3', 'r2'];
  assert.deepEqual(store.list().map((recipe) => recipe.id), expectedIds);

  const disk = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(disk.recipes.length, 8);
  assert.deepEqual(disk.recipes.map((recipe) => recipe.id), expectedIds);

  const reopened = createRecipeStore({ filePath });
  assert.deepEqual(
    (await reopened.load()).map((recipe) => recipe.id),
    expectedIds,
  );
});

test('maxEntries caps the store to the newest lastUsedAt entries', async (t) => {
  const { store } = await setup(t, { maxEntries: 2 });
  await store.load();

  await store.upsert(makeRecipe('first', 100));
  await store.upsert(makeRecipe('newest', 300));
  await store.upsert(makeRecipe('middle', 200));
  assert.deepEqual(store.list().map((recipe) => recipe.id), ['newest', 'middle']);

  // An older recipe does not evict a newer one.
  await store.upsert(makeRecipe('ancient', 50));
  assert.deepEqual(store.list().map((recipe) => recipe.id), ['newest', 'middle']);
});

test('upserting the same id keeps one entry with its stored createdAt and latest lastUsedAt', async (t) => {
  const { store } = await setup(t);
  await store.load();

  await store.upsert(makeRecipe('same', 100, { createdAt: 100, port: 5173 }));
  await store.upsert(
    makeRecipe('same', 500, { createdAt: 500, port: 6000, framework: 'next' }),
  );

  let list = store.list();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], {
    ...makeRecipe('same', 500, {
      createdAt: 100,
      port: 6000,
      framework: 'next',
    }),
  });

  await store.upsert(makeRecipe('same', 300, { createdAt: 50, port: 7000 }));
  list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].port, 7000);
  assert.equal(list[0].createdAt, 100);
  assert.equal(list[0].lastUsedAt, 500);
});

test('a recipe with a legitimate empty-string argument still round-trips', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  const recipe = makeRecipe('empty-arg', 1000, {
    argv: ['node', 'server.js', '--title', ''],
  });

  await store.upsert(recipe);
  assert.deepEqual(store.list(), [recipe]);

  const reopened = createRecipeStore({ filePath });
  assert.deepEqual(await reopened.load(), [recipe]);
});

test('remove deletes one recipe, persists it, and reports a missing id', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  await store.upsert(makeRecipe('one', 1000));
  await store.upsert(makeRecipe('two', 2000));

  assert.equal(await store.remove('one'), true);
  assert.deepEqual(store.list().map((recipe) => recipe.id), ['two']);
  assert.equal(await store.remove('does-not-exist'), false);
  assert.deepEqual(store.list().map((recipe) => recipe.id), ['two']);

  const reopened = createRecipeStore({ filePath });
  assert.deepEqual((await reopened.load()).map((recipe) => recipe.id), ['two']);
});

test('upsert persists only the canonical recipe fields, never env or logs', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  const withExtras = {
    ...makeRecipe('clean', 1000),
    env: { SECRET: 'do-not-write' },
    logs: ['do-not-write-log'],
    pid: 4242,
  };

  await store.upsert(withExtras);

  assert.deepEqual(store.list(), [makeRecipe('clean', 1000)]);
  const raw = await readFile(filePath, 'utf8');
  assert.equal(raw.includes('do-not-write'), false);
  assert.equal(raw.includes('SECRET'), false);
  assert.equal(raw.includes('4242'), false);
});

test('corrupt JSON throws an explicit code and is never overwritten', async (t) => {
  const { filePath, store } = await setup(t);
  const original = '{"version":1,"recipes":[';
  await writeRecipeFile(filePath, original);

  await assert.rejects(store.load(), isStoreError('recipe-store-corrupt'));
  assert.equal(await readFile(filePath, 'utf8'), original);
  assert.deepEqual(store.list(), []);

  await assert.rejects(
    store.upsert(makeRecipe('should-not-write', 1000)),
    isStoreError('recipe-store-corrupt'),
  );
  assert.equal(await readFile(filePath, 'utf8'), original);
  await assert.rejects(
    store.remove('anything'),
    isStoreError('recipe-store-corrupt'),
  );
  assert.equal(await readFile(filePath, 'utf8'), original);
  assert.deepEqual(await readdir(path.dirname(filePath)), ['recipes.json']);

  // A successful reload after the file is repaired clears the corrupt state.
  await writeRecipeFile(filePath, {
    version: 1,
    recipes: [makeRecipe('repaired', 2000)],
  });
  assert.deepEqual((await store.load()).map((recipe) => recipe.id), ['repaired']);
  await store.upsert(makeRecipe('after', 3000));
  assert.deepEqual(store.list().map((recipe) => recipe.id), ['after', 'repaired']);
});

test('structurally invalid store files are corrupt as a whole and left unchanged', async (t) => {
  const invalidFiles = [
    JSON.stringify({ version: 2, recipes: [] }),
    JSON.stringify({ version: 1, recipes: {} }),
    JSON.stringify({ version: 1, recipes: [{ id: 'broken' }] }),
    JSON.stringify({ version: 1, recipes: [makeRecipe('ok', 1), { id: 'broken' }] }),
    JSON.stringify({ recipes: [makeRecipe('no-version', 1)] }),
    JSON.stringify(null),
  ];

  for (const original of invalidFiles) {
    const { filePath, store } = await setup(t);
    await writeRecipeFile(filePath, original);

    await assert.rejects(store.load(), isStoreError('recipe-store-corrupt'), original);
    assert.equal(await readFile(filePath, 'utf8'), original);
    await assert.rejects(
      store.upsert(makeRecipe('nope', 1)),
      isStoreError('recipe-store-corrupt'),
    );
    assert.equal(await readFile(filePath, 'utf8'), original);
  }
});

test('upsert rejects an invalid recipe without writing anything', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();

  const invalidRecipes = [
    null,
    { ...makeRecipe(), version: 2 },
    { ...makeRecipe(), id: '' },
    { ...makeRecipe(), cwd: '' },
    { ...makeRecipe(), argv: 'npm run dev' },
    { ...makeRecipe(), argv: ['npm', 42] },
    { ...makeRecipe(), port: 0 },
    { ...makeRecipe(), framework: 7 },
    { ...makeRecipe(), source: 'guessed' },
    { ...makeRecipe(), lastUsedAt: NaN },
  ];

  for (const recipe of invalidRecipes) {
    await assert.rejects(
      store.upsert(recipe),
      isStoreError('recipe-store-invalid'),
      JSON.stringify(recipe),
    );
  }
  await assert.rejects(stat(filePath), (error) => error.code === 'ENOENT');
  assert.deepEqual(store.list(), []);
});

test('concurrent upserts are serialized without lost updates', async (t) => {
  const { filePath, store } = await setup(t, { maxEntries: 100 });
  await store.load();

  const recipes = Array.from({ length: 16 }, (_, index) =>
    makeRecipe(`r${index}`, 1000 + index),
  );
  await Promise.all(recipes.map((recipe) => store.upsert(recipe)));

  const expectedIds = recipes
    .map((recipe) => recipe.id)
    .reverse();
  assert.deepEqual(store.list().map((recipe) => recipe.id), expectedIds);

  const disk = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(disk.recipes.length, 16);
  assert.deepEqual(disk.recipes.map((recipe) => recipe.id), expectedIds);

  const reopened = createRecipeStore({ filePath, maxEntries: 100 });
  assert.deepEqual(
    (await reopened.load()).map((recipe) => recipe.id),
    expectedIds,
  );
});

test('a queued load observes a write queued before it', async (t) => {
  const { store } = await setup(t);
  const recipe = makeRecipe('ordered', 1000);

  const [writeResult, loaded] = await Promise.all([store.upsert(recipe), store.load()]);
  assert.deepEqual(writeResult, recipe);
  assert.deepEqual(loaded, [recipe]);
});

test('a failed atomic rename cleans up its temp file and leaves prior state intact', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  await store.upsert(makeRecipe('kept', 500));

  const tempPaths = [];
  const failingIo = {
    ...fsPromises,
    rename: async (from) => {
      tempPaths.push(from);
      throw Object.assign(new Error('rename refused'), { code: 'EXDEV' });
    },
  };
  const failing = createRecipeStore({ filePath, io: failingIo });
  assert.deepEqual((await failing.load()).map((recipe) => recipe.id), ['kept']);

  await assert.rejects(
    failing.upsert(makeRecipe('cannot-write', 1000)),
    isStoreError('recipe-store-write-failed'),
  );
  assert.deepEqual(failing.list().map((recipe) => recipe.id), ['kept']);

  assert.equal(tempPaths.length, 1);
  assert.equal(path.dirname(tempPaths[0]), path.dirname(filePath));
  await assert.rejects(stat(tempPaths[0]), (error) => error.code === 'ENOENT');
  assert.deepEqual(await readdir(path.dirname(filePath)), ['recipes.json']);

  // The previous store contents are intact and a new store can use the file.
  const reopened = createRecipeStore({ filePath });
  assert.deepEqual((await reopened.load()).map((recipe) => recipe.id), ['kept']);
  await reopened.upsert(makeRecipe('retry', 2000));
  assert.deepEqual(reopened.list().map((recipe) => recipe.id), ['retry', 'kept']);
});

test('load reports an unreadable path with a coded error', async (t) => {
  const { filePath, store } = await setup(t);
  await mkdir(filePath, { recursive: true });

  await assert.rejects(store.load(), isStoreError('recipe-store-unreadable'));
  assert.deepEqual(store.list(), []);
});

test('upsert refuses sensitive argv even when recipeFromLaunch is bypassed', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();

  for (const argv of [
    ['vite', '--url=https://user:pass@host'],
    ['vite', '--header=Authorization: Bearer abc123'],
    ['vite', 'DATABASE_URL=postgres://user:pass@host/db'],
    ['vite', 'Bearer abc123'],
    ['vite', 'DATABASE_URL=postgres://user:pass@host/db?token=abc'],
  ]) {
    await assert.rejects(
      store.upsert(makeRecipe('secret', 1000, { argv })),
      isStoreError('recipe-store-sensitive-argv'),
      argv[1],
    );
  }

  await assert.rejects(stat(filePath), (error) => error.code === 'ENOENT');
  assert.deepEqual(store.list(), []);
});

test('a store file whose recipe argv carries a secret is corrupt and left unchanged', async (t) => {
  const { filePath, store } = await setup(t);
  const original = JSON.stringify({
    version: 1,
    recipes: [
      makeRecipe('secret', 1000, {
        argv: ['vite', '--url=https://user:pass@host'],
      }),
    ],
  });
  await writeRecipeFile(filePath, original);

  await assert.rejects(store.load(), isStoreError('recipe-store-corrupt'));
  assert.equal(await readFile(filePath, 'utf8'), original);
  await assert.rejects(
    store.upsert(makeRecipe('clean', 1000)),
    isStoreError('recipe-store-corrupt'),
  );
  assert.equal(await readFile(filePath, 'utf8'), original);
  assert.deepEqual(store.list(), []);
});

test('an oversized recipe is rejected before writing and the store remains usable', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  await store.upsert(makeRecipe('kept', 500));

  const hugeArgv = [
    'node',
    'server.js',
    ...Array.from({ length: 300 }, () => 'x'.repeat(16 * 1024)),
  ];
  const launched = recipeFromLaunch({
    cwd: '/Users/alice/projects/huge',
    projectName: 'huge',
    argv: hugeArgv,
    port: 5174,
    framework: null,
    source: 'managed',
    now: 1000,
  });
  assert.equal(launched.ok, true);

  await assert.rejects(
    store.upsert(launched.recipe),
    isStoreError('recipe-store-too-large'),
  );

  assert.deepEqual(store.list().map((recipe) => recipe.id), ['kept']);
  const disk = JSON.parse(await readFile(filePath, 'utf8'));
  assert.deepEqual(disk.recipes.map((recipe) => recipe.id), ['kept']);
  assert.deepEqual(await readdir(path.dirname(filePath)), ['recipes.json']);

  // The store was not poisoned: a later normal mutation still works.
  await store.upsert(makeRecipe('after', 2000));
  assert.deepEqual(store.list().map((recipe) => recipe.id), ['after', 'kept']);
  assert.deepEqual(await readdir(path.dirname(filePath)), ['recipes.json']);

  const reopened = createRecipeStore({ filePath });
  assert.deepEqual(
    (await reopened.load()).map((recipe) => recipe.id),
    ['after', 'kept'],
  );
});

test('the write size guard counts UTF-8 bytes, not string length', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();

  const huge = makeRecipe('multibyte', 1000, {
    argv: ['node', 'server.js', '界'.repeat(1_500_000)],
  });
  assert.ok(huge.argv[2].length < 4 * 1024 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') > 4 * 1024 * 1024);

  await assert.rejects(store.upsert(huge), isStoreError('recipe-store-too-large'));
  assert.deepEqual(store.list(), []);
  await assert.rejects(stat(filePath), (error) => error.code === 'ENOENT');
});

test('load checks file size before reading and treats an oversized file as corrupt', async (t) => {
  const { filePath } = await setup(t);
  await writeRecipeFile(filePath, 'x'.repeat(4 * 1024 * 1024 + 1));

  let readCalls = 0;
  const io = {
    ...fsPromises,
    readFile: async (...args) => {
      readCalls += 1;
      return fsPromises.readFile(...args);
    },
  };
  const store = createRecipeStore({ filePath, io });

  await assert.rejects(store.load(), isStoreError('recipe-store-corrupt'));
  assert.equal(readCalls, 0, 'an oversized file must be rejected before readFile');
  assert.equal((await readFile(filePath, 'utf8')).length, 4 * 1024 * 1024 + 1);
  assert.deepEqual(store.list(), []);
});

// --- recently closed history without a restart recipe -----------------------

function makeClosed(overrides = {}) {
  return {
    projectName: 'complex-app',
    url: 'http://localhost:5173',
    port: 5173,
    reason: 'ambiguous-command',
    lastUsedAt: 1000,
    ...overrides,
  };
}

test('recordClosed persists a non-restartable history entry beside recipes and survives reopening', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  const recipe = makeRecipe('alpha', 1000);
  await store.upsert(recipe);

  const closed = await store.recordClosed(makeClosed({ lastUsedAt: 2000 }));
  assert.match(closed.id, /^closed-[0-9a-f]{24}$/);
  assert.deepEqual(closed, {
    id: closed.id,
    projectName: 'complex-app',
    url: 'http://localhost:5173',
    port: 5173,
    reason: 'ambiguous-command',
    lastUsedAt: 2000,
  });
  assert.deepEqual(store.list(), [recipe], 'closed history must not become an executable recipe');
  assert.deepEqual(store.listClosed(), [closed]);

  const disk = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.deepEqual(disk.recipes, [recipe]);
  assert.deepEqual(disk.closed, [closed]);

  const reopened = createRecipeStore({ filePath });
  assert.deepEqual(await reopened.load(), [recipe]);
  assert.deepEqual(reopened.listClosed(), [closed]);
});

test('closed history keeps only whitelisted display fields and never secret argv or commands', async (t) => {
  const { filePath, store } = await setup(t);
  const saved = await store.recordClosed({
    ...makeClosed({ reason: 'sensitive-argv' }),
    argv: ['node', 'server.js', '--api-key', 'SECRET-VALUE'],
    command: 'node server.js --api-key SECRET-VALUE',
    cwd: '/Users/alice/private-project',
    env: { API_KEY: 'SECRET-VALUE' },
  });

  assert.deepEqual(Object.keys(saved).sort(), [
    'id',
    'lastUsedAt',
    'port',
    'projectName',
    'reason',
    'url',
  ]);
  const raw = await readFile(filePath, 'utf8');
  assert.equal(raw.includes('SECRET-VALUE'), false);
  assert.equal(raw.includes('/Users/alice/private-project'), false);
  assert.equal(raw.includes('"argv"'), false);
  assert.deepEqual(store.list(), []);
});

test('recipes and closed history share one recency cap and can each be removed by id', async (t) => {
  const { filePath, store } = await setup(t, { maxEntries: 2 });
  const older = makeRecipe('older', 100);
  const newest = makeRecipe('newest', 400);
  await store.upsert(older);
  const closed = await store.recordClosed(makeClosed({ lastUsedAt: 300 }));
  assert.deepEqual(store.listClosed().map((entry) => entry.id), [closed.id]);
  assert.deepEqual(store.list().map((entry) => entry.id), ['older']);
  // A newer recipe and an older closed entry compete for the same two slots:
  // the older recipe is evicted rather than letting recipes bypass history.
  await store.upsert(newest);
  assert.deepEqual(store.list().map((entry) => entry.id), ['newest']);
  assert.deepEqual(store.listClosed().map((entry) => entry.id), [closed.id]);

  const middleClosed = await store.recordClosed(makeClosed({ lastUsedAt: 350, projectName: 'middle' }));
  assert.deepEqual(store.list().map((entry) => entry.id), ['newest']);
  assert.deepEqual(store.listClosed().map((entry) => entry.id), [middleClosed.id]);

  assert.equal(await store.remove(middleClosed.id), true);
  assert.equal(await store.remove(middleClosed.id), false);
  assert.deepEqual(store.listClosed(), []);
  assert.deepEqual(store.list().map((entry) => entry.id), ['newest']);

  const reopened = createRecipeStore({ filePath, maxEntries: 2 });
  assert.deepEqual((await reopened.load()).map((entry) => entry.id), ['newest']);
  assert.deepEqual(reopened.listClosed(), []);
});

test('invalid or damaged closed history is rejected without rewriting the store', async (t) => {
  const { filePath, store } = await setup(t);
  await store.load();
  for (const bad of [
    null,
    makeClosed({ projectName: '' }),
    makeClosed({ url: 'not a url' }),
    makeClosed({ port: 0 }),
    makeClosed({ reason: 'made-up-reason' }),
    makeClosed({ lastUsedAt: NaN }),
  ]) {
    await assert.rejects(store.recordClosed(bad), isStoreError('recipe-store-invalid'));
  }
  await assert.rejects(stat(filePath), (error) => error.code === 'ENOENT');

  const original = JSON.stringify({
    version: 1,
    recipes: [],
    closed: [{ ...makeClosed(), id: 'closed-bad', reason: 'made-up-reason' }],
  });
  await writeRecipeFile(filePath, original);
  await assert.rejects(store.load(), isStoreError('recipe-store-corrupt'));
  assert.equal(await readFile(filePath, 'utf8'), original);
  assert.deepEqual(store.listClosed(), []);
});


test('recordClosed with the same explicit id updates that history row in place', async (t) => {
  const { store } = await setup(t);
  const id = 'closed-0000000000000000000000aa';
  const first = await store.recordClosed(makeClosed({ id, lastUsedAt: 100 }));
  const second = await store.recordClosed(
    makeClosed({ id, projectName: 'renamed', lastUsedAt: 250 }),
  );
  assert.equal(first.id, id);
  assert.deepEqual(second, {
    id,
    projectName: 'renamed',
    url: 'http://localhost:5173',
    port: 5173,
    reason: 'ambiguous-command',
    lastUsedAt: 250,
  });
  assert.deepEqual(store.listClosed(), [second]);
});

test('closed history accepts truthful recipe-save fallback reasons and rejects unknown reasons', async (t) => {
  const { store } = await setup(t);
  for (const reason of [
    'recipe-store-save-failed',
    'recipe-store-not-retained',
    'recipe-store-unavailable',
  ]) {
    const saved = await store.recordClosed(makeClosed({ reason }));
    assert.equal(saved.reason, reason);
  }
  await assert.rejects(
    store.recordClosed(makeClosed({ reason: 'made-up-reason' })),
    isStoreError('recipe-store-invalid'),
  );
});

test('saving or forgetting a restartable recipe clears only its matching display-only history', async (t) => {
  const { store } = await setup(t);
  const sameService = await store.recordClosed(
    makeClosed({ projectName: 'shop', port: 5173, url: 'http://localhost:5173' }),
  );
  const otherPort = await store.recordClosed(
    makeClosed({ projectName: 'shop', port: 8080, url: 'http://localhost:8080' }),
  );

  await store.upsert(makeRecipe('shop-recipe', 2000));
  assert.deepEqual(store.listClosed().map((entry) => entry.id), [otherPort.id]);
  assert.equal(store.listClosed().some((entry) => entry.id === sameService.id), false);

  const hiddenAgain = await store.recordClosed(
    makeClosed({ projectName: 'shop', port: 5173, url: 'http://localhost:5173' }),
  );
  assert.equal(await store.remove('shop-recipe'), true);
  assert.deepEqual(store.listClosed().map((entry) => entry.id), [otherPort.id]);
  assert.equal(store.listClosed().some((entry) => entry.id === hiddenAgain.id), false);
});
