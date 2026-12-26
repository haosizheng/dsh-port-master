import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as host from '../index.js';
import { buildServiceSnapshot } from '../src/classify.js';
import {
  CONFIG_DEFAULTS,
  CONFIG_LIMITS,
  normalizeConfig,
} from '../src/config.js';
import {
  RECIPE_STORAGE_PATH,
  buildRuntimeProtection,
  readProfileContext,
  resolveDshHome,
  resolveRecipeStorePath,
  runtimeProtectionForContext,
} from '../src/runtime.js';

function hasWarning(warnings, field) {
  return warnings.some(
    (warning) =>
      warning &&
      typeof warning === 'object' &&
      typeof warning.code === 'string' &&
      typeof warning.message === 'string' &&
      warning.field === field,
  );
}

function createFakeContext({ webAppUrl = 'http://127.0.0.1:49238' } = {}) {
  const state = {
    tools: [],
    sections: [],
    routes: [],
    effects: [],
    warnings: [],
    disposedLabels: [],
  };

  function remove(list, item) {
    const index = list.indexOf(item);
    if (index >= 0) list.splice(index, 1);
  }

  const ctx = {
    logger: {
      warn(message) {
        state.warnings.push(String(message));
      },
    },
    tools: {
      register(tool) {
        state.tools.push(tool);
        return () => remove(state.tools, tool);
      },
    },
    systemPrompt: {
      section(section) {
        state.sections.push(section);
        return () => remove(state.sections, section);
      },
    },
    webServer: {
      register(route) {
        state.routes.push(route);
        return () => remove(state.routes, route);
      },
    },
    get(service) {
      if (service === 'webApp') {
        return { getAdvertisedUrl: () => webAppUrl };
      }
      return undefined;
    },
    effect(execute, label) {
      const dispose = execute();
      const entry = { label, dispose };
      state.effects.push(entry);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const index = state.effects.indexOf(entry);
        if (index >= 0) state.effects.splice(index, 1);
        state.disposedLabels.push(label);
        if (typeof dispose === 'function') dispose();
      };
    },
  };

  async function disposeAll() {
    // Cordis disposes a context's effects; unload ordering is not part of
    // this fake's contract, so the test just proves every disposer runs.
    for (const entry of state.effects.slice().reverse()) {
      const index = state.effects.indexOf(entry);
      if (index >= 0) state.effects.splice(index, 1);
      state.disposedLabels.push(entry.label);
      if (typeof entry.dispose === 'function') await entry.dispose();
    }
  }

  return { ctx, state, disposeAll };
}

async function makeDataDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'port-master-host-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('normalizeConfig returns the documented defaults with no warnings', () => {
  assert.deepEqual(CONFIG_DEFAULTS, {
    stopGraceMs: 4000,
    startTimeoutMs: 20000,
    recentLimit: 8,
    portSearchSpan: 20,
    protectedPorts: [],
    protectedProcesses: [],
    protectedCwds: [],
  });

  const { config, warnings } = normalizeConfig({});
  assert.deepEqual(config, CONFIG_DEFAULTS);
  assert.deepEqual(warnings, []);
});

test('normalizeConfig converts numeric-string protected ports and drops invalid entries', () => {
  const { config, warnings } = normalizeConfig({
    protectedPorts: [
      '3000',
      3001,
      ' 3002 ',
      '3000',
      '03001',
      0,
      65536,
      'abc',
      '',
      null,
      '3.5',
      Number.NaN,
      -1,
    ],
  });

  assert.deepEqual(config.protectedPorts, [3000, 3001, 3002]);
  assert.ok(hasWarning(warnings, 'protectedPorts'));
});

test('normalizeConfig sanitizes protected process names and absolute directories', () => {
  const { config, warnings } = normalizeConfig({
    protectedProcesses: [
      '  vite  ',
      4321,
      'vite',
      0,
      -2,
      '',
      null,
      'x'.repeat(300),
    ],
    protectedCwds: [
      '/Users/alice/proj/',
      'relative/path',
      '/tmp/../private/tmp',
      '/Users/alice/proj',
      '/Users/alice/with\0nul',
    ],
  });

  assert.deepEqual(config.protectedProcesses, ['vite', 4321]);
  assert.deepEqual(config.protectedCwds, [
    '/Users/alice/proj',
    '/private/tmp',
  ]);
  assert.ok(hasWarning(warnings, 'protectedProcesses'));
  assert.ok(hasWarning(warnings, 'protectedCwds'));
});

test('normalizeConfig clamps out-of-range limits and warns by field', () => {
  const { config, warnings } = normalizeConfig({
    stopGraceMs: 1,
    startTimeoutMs: 9_999_999,
    recentLimit: 0,
    portSearchSpan: -3,
  });

  assert.equal(config.stopGraceMs, CONFIG_LIMITS.stopGraceMs.min);
  assert.equal(config.startTimeoutMs, CONFIG_LIMITS.startTimeoutMs.max);
  assert.equal(config.recentLimit, CONFIG_LIMITS.recentLimit.min);
  assert.equal(config.portSearchSpan, CONFIG_LIMITS.portSearchSpan.min);
  assert.ok(hasWarning(warnings, 'stopGraceMs'));
  assert.ok(hasWarning(warnings, 'startTimeoutMs'));
  assert.ok(hasWarning(warnings, 'recentLimit'));
  assert.ok(hasWarning(warnings, 'portSearchSpan'));
});

test('normalizeConfig replaces invalid shapes with safe defaults without throwing', () => {
  const { config, warnings } = normalizeConfig({
    stopGraceMs: '4000',
    startTimeoutMs: null,
    recentLimit: 8.5,
    portSearchSpan: Number.POSITIVE_INFINITY,
    protectedPorts: '3000',
    protectedProcesses: { vite: true },
    protectedCwds: 42,
  });

  assert.equal(config.stopGraceMs, CONFIG_DEFAULTS.stopGraceMs);
  assert.equal(config.startTimeoutMs, CONFIG_DEFAULTS.startTimeoutMs);
  assert.equal(config.recentLimit, CONFIG_DEFAULTS.recentLimit);
  assert.equal(config.portSearchSpan, CONFIG_DEFAULTS.portSearchSpan);
  assert.deepEqual(config.protectedPorts, []);
  assert.deepEqual(config.protectedProcesses, []);
  assert.deepEqual(config.protectedCwds, []);
  for (const field of [
    'stopGraceMs',
    'startTimeoutMs',
    'recentLimit',
    'portSearchSpan',
    'protectedPorts',
    'protectedProcesses',
    'protectedCwds',
  ]) {
    assert.ok(hasWarning(warnings, field), `expected a warning for ${field}`);
  }

  for (const raw of [null, [], 'nope', 42]) {
    const result = normalizeConfig(raw);
    assert.deepEqual(result.config, CONFIG_DEFAULTS);
    assert.ok(result.warnings.length > 0);
    assert.doesNotThrow(() => JSON.stringify(result.warnings));
  }
});

test('normalizeConfig keeps valid data overrides, normalizes them, and drops unsafe ones', () => {
  const good = normalizeConfig({
    dataDir: '/tmp/port-master-data/',
    recipesPath: '/tmp/port-master-recipes.json',
    unknownField: 'ignored',
  });
  assert.equal(good.config.dataDir, '/tmp/port-master-data');
  assert.equal(good.config.recipesPath, '/tmp/port-master-recipes.json');
  assert.equal('unknownField' in good.config, false);
  assert.deepEqual(good.warnings, []);

  const bad = normalizeConfig({
    dataDir: 'relative/data',
    recipesPath: 42,
  });
  assert.equal('dataDir' in bad.config, false);
  assert.equal('recipesPath' in bad.config, false);
  assert.ok(hasWarning(bad.warnings, 'dataDir'));
  assert.ok(hasWarning(bad.warnings, 'recipesPath'));
});

test('resolveDshHome and resolveRecipeStorePath honor DSH_HOME and safe fallbacks', () => {
  assert.equal(
    resolveDshHome({
      env: { DSH_HOME: '/tmp/port-master-dsh-home/' },
      homedir: '/Users/alice',
    }),
    '/tmp/port-master-dsh-home',
  );
  assert.equal(
    resolveDshHome({ env: {}, homedir: '/Users/alice' }),
    path.join('/Users/alice', '.dsh'),
  );
  assert.equal(
    resolveDshHome({
      env: { DSH_HOME: 'relative-home' },
      homedir: '/Users/alice',
    }),
    path.join('/Users/alice', '.dsh'),
  );
  assert.equal(
    resolveDshHome({ env: { DSH_HOME: '/tmp/with\0nul' }, homedir: '/Users/alice' }),
    path.join('/Users/alice', '.dsh'),
  );

  assert.deepEqual(RECIPE_STORAGE_PATH, [
    'storages',
    'port-master',
    'recipes.json',
  ]);

  assert.equal(
    resolveRecipeStorePath({
      env: { DSH_HOME: '/tmp/port-master-dsh-home' },
      homedir: '/Users/alice',
    }),
    '/tmp/port-master-dsh-home/storages/port-master/recipes.json',
  );
  assert.equal(
    resolveRecipeStorePath({ env: {}, homedir: '/Users/alice' }),
    '/Users/alice/.dsh/storages/port-master/recipes.json',
  );
  assert.equal(
    resolveRecipeStorePath({
      env: {},
      homedir: '/Users/alice',
      dataDir: '/tmp/port-master-data',
    }),
    '/tmp/port-master-data/recipes.json',
  );
  assert.equal(
    resolveRecipeStorePath({
      env: {},
      homedir: '/Users/alice',
      dataDir: '/tmp/port-master-data',
      recipesPath: '/tmp/custom/recipes.json',
    }),
    '/tmp/custom/recipes.json',
  );
  assert.equal(
    resolveRecipeStorePath({
      env: {},
      homedir: '/Users/alice',
      dataDir: 'relative',
      recipesPath: 'relative.json',
    }),
    '/Users/alice/.dsh/storages/port-master/recipes.json',
  );
});

test('recipe data resolution prefers profileContext.home and fails closed without an absolute home', () => {
  const profileContext = { home: '/Users/alice/profile-home' };

  assert.equal(
    resolveDshHome({
      env: { DSH_HOME: '/tmp/env-home' },
      homedir: '/Users/alice',
      profileContext,
    }),
    '/Users/alice/profile-home',
  );
  assert.equal(
    resolveRecipeStorePath({ env: {}, homedir: '', profileContext }),
    '/Users/alice/profile-home/storages/port-master/recipes.json',
  );
  assert.equal(
    resolveRecipeStorePath({
      env: {},
      homedir: '/Users/alice',
      dataDir: '/tmp/port-master-data',
      profileContext,
    }),
    '/tmp/port-master-data/recipes.json',
  );

  assert.throws(
    () => resolveDshHome({ env: {}, homedir: '' }),
    /absolute DSH home/i,
  );
  assert.throws(
    () =>
      resolveDshHome({
        env: { DSH_HOME: 'relative-home' },
        homedir: 'relative-home',
      }),
    /absolute DSH home/i,
  );
  assert.throws(
    () =>
      resolveRecipeStorePath({
        env: {},
        homedir: '',
        profileContext: { home: 'relative-home' },
      }),
    /absolute DSH home/i,
  );
  assert.throws(
    () =>
      resolveRecipeStorePath({
        env: {},
        homedir: '',
        dataDir: 'relative-data',
        recipesPath: 'relative-recipes.json',
      }),
    /absolute DSH home/i,
  );
});

test('runtimeProtectionForContext derives DSH dirs, identity, and advertised port', () => {
  const appBundle = '/Applications/DeepSeek Harness.app';
  const resources = '/Applications/DeepSeek Harness.app/Contents/Resources';
  const installDir =
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh';
  const profileDir = '/Users/alice/.dsh/profiles/desktop';
  const env = {
    DSH_HOME: '/Users/alice/.dsh',
    DSH_INSTALL_DIR: installDir,
    DSH_PROFILE_DIR: profileDir,
    DSH_NODE_EXECUTABLE:
      '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  };
  const ctx = {
    get(service) {
      if (service === 'webApp') {
        return { getAdvertisedUrl: () => 'http://127.0.0.1:49238/' };
      }
      assert.equal(service, 'profileContext');
      return undefined;
    },
  };

  const runtime = runtimeProtectionForContext(ctx, {
    env,
    homedir: '/Users/alice',
    execPath: '/usr/local/bin/node',
    pid: 4242,
    uid: 501,
  });

  assert.equal(runtime.currentPid, 4242);
  assert.equal(runtime.uid, 501);
  assert.deepEqual(runtime.dshPorts, [49238]);
  assert.deepEqual(
    [...runtime.dshDirs].sort(),
    [...new Set([installDir, profileDir, appBundle, resources])].sort(),
  );
  assert.ok(!runtime.dshDirs.includes('/usr/local/bin'));
  assert.ok(!runtime.dshDirs.includes('/usr/local/bin/node'));
});

test('runtime protection uses profileContext facts when Host env has no DSH_* variables', () => {
  const appBundle = '/Applications/DeepSeek Harness.app';
  const resources = '/Applications/DeepSeek Harness.app/Contents/Resources';
  const installDir =
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh';
  const profileDir = '/Users/alice/.dsh/profiles/desktop';
  const home = '/Users/alice/.dsh';
  const profileContext = {
    name: 'desktop',
    dir: profileDir,
    patchPath: `${profileDir}/cordis.patch.yml`,
    installAnchor: `${installDir}/package.json`,
    cwd: '/',
    home,
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  };
  const ctx = {
    get(service) {
      if (service === 'profileContext') return profileContext;
      if (service === 'webApp') {
        return { getAdvertisedUrl: () => 'http://127.0.0.1:49238' };
      }
      return undefined;
    },
  };
  const options = {
    env: {},
    homedir: '/Users/alice',
    execPath: '/usr/local/bin/node',
    pid: 4243,
    uid: 501,
  };
  const expectedDirs = [installDir, profileDir, appBundle, resources].sort();

  const runtime = runtimeProtectionForContext(ctx, options);
  assert.equal(runtime.currentPid, 4243);
  assert.equal(runtime.uid, 501);
  assert.deepEqual(runtime.dshPorts, [49238]);
  assert.deepEqual([...runtime.dshDirs].sort(), expectedDirs);
  assert.equal(runtime.dshDirs.includes(installDir), true);
  assert.equal(runtime.dshDirs.includes(`${installDir}/package.json`), false);
  assert.equal(runtime.dshDirs.includes('/usr/local/bin/node'), false);
  assert.equal(runtime.dshDirs.includes('/usr/local/bin'), false);
  assert.equal(runtime.dshDirs.includes(home), false);
  assert.equal(
    resolveRecipeStorePath({
      env: {},
      homedir: '',
      profileContext: readProfileContext(ctx),
    }),
    '/Users/alice/.dsh/storages/port-master/recipes.json',
  );
  assert.equal(
    readProfileContext({
      get() {
        throw new Error('optional service lookup must not escape');
      },
    }),
    undefined,
  );

  // Facts from the live profile win over potentially stale shell-oriented env.
  const withStaleEnv = runtimeProtectionForContext(ctx, {
    ...options,
    env: {
      DSH_INSTALL_DIR: '/tmp/stale-install',
      DSH_PROFILE_DIR: '/tmp/stale-profile',
      DSH_PROFILE: 'stale',
      DSH_NODE_EXECUTABLE: '/usr/local/bin/node',
    },
  });
  assert.deepEqual([...withStaleEnv.dshDirs].sort(), expectedDirs);

  // DSH_NODE_EXECUTABLE is shell-tool data. Even when it is a plain Node
  // executable, it must never become a protected directory.
  const plainNode = buildRuntimeProtection({
    env: { DSH_NODE_EXECUTABLE: '/usr/local/bin/node' },
    homedir: '/Users/alice',
    execPath: '/usr/local/bin/node',
    pid: 4244,
    uid: 501,
  });
  assert.deepEqual(plainNode.dshDirs, []);
});

test('profileContext-derived protection keeps an ordinary Node dev service actionable', () => {
  const START = 1_700_000_000_000;
  const bundle = '/Applications/DeepSeek Harness.app';
  const installDir = `${bundle}/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`;
  const profileDir = '/Users/alice/.dsh/profiles/desktop';
  const profileContext = {
    name: 'desktop',
    dir: profileDir,
    installAnchor: `${installDir}/package.json`,
    home: '/Users/alice/.dsh',
  };
  const ctx = {
    get(service) {
      if (service === 'profileContext') return profileContext;
      if (service === 'webApp') {
        return { getAdvertisedUrl: () => 'http://127.0.0.1:49238' };
      }
      return undefined;
    },
  };
  const runtime = runtimeProtectionForContext(ctx, {
    env: { DSH_NODE_EXECUTABLE: '/usr/local/bin/node' },
    homedir: '/Users/alice',
    execPath: '/usr/local/bin/node',
    pid: 900,
    uid: 501,
  });
  assert.ok(!runtime.dshDirs.includes('/usr/local/bin/node'));
  assert.ok(!runtime.dshDirs.includes('/usr/local/bin'));

  const project = '/Users/alice/projects/web-app';
  const processes = [
    {
      pid: 900,
      ppid: 1,
      pgid: 900,
      uid: 501,
      startedAt: START + 900,
      rssKb: 800,
      command: `${bundle}/Contents/MacOS/DeepSeek Harness`,
      executable: `${bundle}/Contents/MacOS/DeepSeek Harness`,
    },
    {
      pid: 950,
      ppid: 900,
      pgid: 950,
      uid: 501,
      startedAt: START + 950,
      rssKb: 100,
      command: 'zsh -c npm run dev',
      executable: '/bin/zsh',
    },
    {
      pid: 960,
      ppid: 950,
      pgid: 960,
      uid: 501,
      startedAt: START + 960,
      rssKb: 100,
      command: 'npm run dev',
      executable: '/usr/local/bin/npm',
    },
    {
      pid: 970,
      ppid: 960,
      pgid: 970,
      uid: 501,
      startedAt: START + 970,
      rssKb: 100,
      command: 'sh -c vite',
      executable: '/bin/sh',
    },
    {
      pid: 980,
      ppid: 970,
      pgid: 980,
      uid: 501,
      startedAt: START + 980,
      rssKb: 300,
      command: `node ${project}/node_modules/vite/bin/vite.js`,
      executable: '/usr/local/bin/node',
    },
  ];
  const result = buildServiceSnapshot({
    listeners: [
      {
        pid: 980,
        command: 'node',
        user: 'alice',
        host: '127.0.0.1',
        port: 5173,
      },
    ],
    processes,
    cwds: new Map([
      [960, project],
      [970, project],
      [980, project],
    ]),
    projectInfos: new Map([
      [project, { name: 'web-app', framework: 'vite' }],
    ]),
    runtime,
    config: {},
    now: START + 10_000_000,
  });

  assert.deepEqual(result.ignored, []);
  assert.deepEqual(
    result.services.map((service) => service.rootPid),
    [960],
  );
  assert.deepEqual(result.services[0].ports, [5173]);
});

test('buildRuntimeProtection stays safe with no DSH env or getter and validates defaults', () => {
  const runtime = buildRuntimeProtection({
    env: {},
    homedir: '/Users/alice',
    execPath: '/usr/local/bin/node',
    pid: 7,
    uid: 0,
    advertisedUrl: 'not a url',
  });
  assert.deepEqual(runtime, {
    currentPid: 7,
    uid: 0,
    dshPorts: [],
    dshDirs: [],
  });

  const profileFallback = buildRuntimeProtection({
    env: { DSH_HOME: '/tmp/dsh-home', DSH_PROFILE: 'desktop' },
    homedir: '/Users/alice',
    execPath: '/usr/local/bin/node',
    pid: 8,
    uid: 501,
  });
  assert.deepEqual(profileFallback.dshDirs, ['/tmp/dsh-home/profiles/desktop']);

  const noUrl = runtimeProtectionForContext(
    {
      get() {
        throw new Error('service lookup must not escape');
      },
    },
    {
      env: {},
      homedir: '/Users/alice',
      execPath: '/usr/local/bin/node',
      pid: 9,
      uid: 501,
    },
  );
  assert.equal(noUrl.currentPid, 9);
  assert.deepEqual(noUrl.dshPorts, []);

  const throwingGetter = runtimeProtectionForContext(
    {
      get() {
        return {
          getAdvertisedUrl() {
            throw new Error('not ready');
          },
        };
      },
    },
    {
      env: {},
      homedir: '/Users/alice',
      execPath: '/usr/local/bin/node',
      pid: 10,
      uid: 501,
    },
  );
  assert.deepEqual(throwingGetter.dshPorts, []);

  for (const url of ['', 'not a url', 'http://127.0.0.1:70000', undefined]) {
    const result = buildRuntimeProtection({
      env: {},
      homedir: '/Users/alice',
      execPath: '/usr/local/bin/node',
      pid: 11,
      uid: 501,
      advertisedUrl: url,
    });
    assert.deepEqual(result.dshPorts, []);
  }
});

test('index exports the Host entry contract', () => {
  assert.equal(host.name, 'dsh-port-master');
  assert.deepEqual(host.inject, ['tools', 'webServer', 'systemPrompt']);
  assert.equal(typeof host.apply, 'function');
});

test('apply registers two read-only tools, one prompt, one authenticated prefix route and cleanup', async (t) => {
  const dataDir = await makeDataDir(t);
  const { ctx, state, disposeAll } = createFakeContext();

  host.apply(ctx, { dataDir });

  assert.deepEqual(
    state.tools.map((tool) => tool.name).sort(),
    ['port_master_check_port', 'port_master_scan'],
  );
  assert.equal(state.sections.length, 1);
  assert.equal(state.sections[0].name, 'port-master');
  assert.equal(state.sections[0].order, 900);
  assert.equal(typeof state.sections[0].text, 'string');

  assert.equal(state.routes.length, 1);
  const [route] = state.routes;
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, '/dsh-port-master/api');
  assert.equal(typeof route.handler, 'function');
  assert.equal(route.auth, 'required');
  assert.notEqual(route.auth, 'anonymous');

  const labels = state.effects.map((entry) => entry.label);
  assert.equal(state.effects.length, 5);
  assert.ok(labels.includes('port-master-dispose'));
  assert.ok(labels.some((label) => label.includes('port_master_scan')));
  assert.ok(labels.some((label) => label.includes('port_master_check_port')));

  // Constructing the host must not write the recipe store or any profile file.
  await assert.rejects(
    stat(path.join(dataDir, 'recipes.json')),
    (error) => error.code === 'ENOENT',
  );

  await disposeAll();
  assert.equal(state.tools.length, 0);
  assert.equal(state.sections.length, 0);
  assert.equal(state.routes.length, 0);
  assert.equal(state.effects.length, 0);
  assert.ok(state.disposedLabels.includes('port-master-dispose'));

  // The same context can be composed again after every effect was disposed.
  host.apply(ctx, { dataDir });
  assert.equal(state.tools.length, 2);
  assert.equal(state.sections.length, 1);
  assert.equal(state.routes.length, 1);
  assert.equal(state.effects.length, 5);
  await disposeAll();
  assert.deepEqual(
    [state.tools.length, state.sections.length, state.routes.length, state.effects.length],
    [0, 0, 0, 0],
  );
});

test('apply warns about clamped config without including raw config values', async (t) => {
  const dataDir = await makeDataDir(t);
  const { ctx, state, disposeAll } = createFakeContext();

  host.apply(ctx, {
    dataDir,
    recentLimit: 0,
    protectedPorts: 'not-an-array',
    somethingPrivate: 'do-not-log-this',
  });

  assert.ok(state.warnings.length >= 2);
  assert.ok(state.warnings.some((line) => line.includes('recentLimit')));
  assert.ok(state.warnings.some((line) => line.includes('protectedPorts')));
  assert.ok(!state.warnings.join('\n').includes('do-not-log-this'));
  assert.equal(state.tools.length, 2);
  await disposeAll();
});

test('apply still loads on a non-darwin platform and the scan tool reports explicit unavailability', async (t) => {
  const dataDir = await makeDataDir(t);
  const { ctx, state, disposeAll } = createFakeContext();
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.equal(typeof original?.configurable, 'boolean');
  assert.equal(original.configurable, true);

  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'linux' });
    assert.doesNotThrow(() => host.apply(ctx, { dataDir }));
  } finally {
    Object.defineProperty(process, 'platform', original);
  }

  assert.equal(state.tools.length, 2);
  const scan = state.tools.find((tool) => tool.name === 'port_master_scan');
  assert.ok(scan);

  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
    },
  };
  await state.routes[0].handler(
    {
      method: 'GET',
      url: '/dsh-port-master/api/snapshot',
      headers: {},
    },
    response,
    {},
  );
  assert.equal(response.statusCode, 500);
  assert.deepEqual(JSON.parse(response.body), {
    ok: false,
    code: 'SCAN_UNSUPPORTED_PLATFORM',
    message: 'Port Master is unavailable: it supports macOS (darwin) only.',
  });

  await assert.rejects(
    () => scan.execute({}, { signal: new AbortController().signal }),
    (error) => {
      assert.equal(error.name, 'Error');
      assert.match(error.message, /Port Master is unavailable/i);
      assert.match(error.message, /macOS \(darwin\) only/i);
      assert.doesNotMatch(error.message, /at .*:\d+:\d+/);
      return true;
    },
  );
  await disposeAll();
});
