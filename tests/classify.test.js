import test from 'node:test';
import assert from 'node:assert/strict';

import { buildServiceSnapshot } from '../src/classify.js';
import { serviceTargetId } from '../src/identity.js';

const START = 1_700_000_000_000;
const NOW = START + 10_000_000;
const UID = 501;
const CURRENT_PID = 900;
const DSH_DIR = '/Applications/DeepSeek Harness.app';
const DSH_PROFILE = '/Users/me/.dsh';
const PROJECT = '/Users/me/projects/web-app';

const RUNTIME = {
  currentPid: CURRENT_PID,
  dshPorts: [49238],
  dshDirs: [DSH_DIR, DSH_PROFILE],
};
const NO_CONFIG = {};

function proc(pid, ppid, overrides = {}) {
  return {
    pid,
    ppid,
    pgid: pid,
    uid: UID,
    startedAt: START + pid,
    rssKb: 100,
    command: 'node server.js',
    executable: '/usr/local/bin/node',
    ...overrides,
  };
}

function dshProcess(overrides = {}) {
  return proc(CURRENT_PID, 1, {
    executable: `${DSH_DIR}/Contents/MacOS/DeepSeek Harness`,
    command: `${DSH_DIR}/Contents/MacOS/DeepSeek Harness`,
    rssKb: 800,
    ...overrides,
  });
}

function withDsh(...records) {
  return [dshProcess(), ...records];
}

function listener(pid, port, overrides = {}) {
  return {
    pid,
    command: 'node',
    user: 'me',
    host: '127.0.0.1',
    port,
    ...overrides,
  };
}

function shell(pid, ppid, overrides = {}) {
  return proc(pid, ppid, {
    executable: '/bin/zsh',
    command: '-zsh',
    ...overrides,
  });
}

function viteChain() {
  return [
    shell(200, 1),
    proc(210, 200, { executable: '/usr/local/bin/npm', command: 'npm run dev' }),
    proc(220, 210, { executable: '/bin/sh', command: 'sh -c vite' }),
    proc(230, 220, {
      executable: '/usr/local/bin/node',
      command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
    }),
  ];
}

const VITE_CWDS = new Map([
  [210, PROJECT],
  [220, PROJECT],
  [230, PROJECT],
]);
const VITE_PROJECTS = new Map([[PROJECT, { name: 'web-app', framework: 'vite' }]]);

function snapshot(overrides = {}) {
  return buildServiceSnapshot({
    listeners: [],
    processes: withDsh(),
    cwds: new Map(),
    projectInfos: new Map(),
    runtime: RUNTIME,
    config: NO_CONFIG,
    now: NOW,
    ...overrides,
  });
}

function serviceByRoot(result, rootPid) {
  const found = result.services.find((service) => service.rootPid === rootPid);
  assert.ok(found, `expected a service rooted at pid ${rootPid}`);
  return found;
}

test('groups an npm -> sh -> vite chain under the package-manager root', () => {
  const result = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });

  assert.deepEqual(result.ignored, []);
  assert.deepEqual(result.services, [
    {
      targetId: serviceTargetId({
        rootPid: 210,
        startedAt: START + 210,
        ports: [5173],
      }),
      rootPid: 210,
      pids: [210, 220, 230],
      cwd: PROJECT,
      launchCwd: PROJECT,
      projectName: 'web-app',
      framework: 'vite',
      ports: [5173],
      primaryPort: 5173,
      host: '127.0.0.1',
      url: 'http://localhost:5173',
      memoryKb: 300,
      startedAt: START + 210,
      command: 'npm run dev',
      executable: '/usr/local/bin/npm',
      confidence: 'high',
    },
  ]);
});

test('a tool-launched Vite service is a candidate even though DSH is its ancestor', () => {
  const processes = withDsh(
    shell(950, CURRENT_PID, { command: 'zsh -c npm run dev' }),
    proc(960, 950, { executable: '/usr/local/bin/npm', command: 'npm run dev' }),
    proc(970, 960, { executable: '/bin/sh', command: 'sh -c vite' }),
    proc(980, 970, {
      executable: '/usr/local/bin/node',
      command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
    }),
    proc(901, CURRENT_PID, {
      executable: '/usr/local/bin/node',
      command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
    }),
  );
  const cwds = new Map([
    [960, PROJECT],
    [970, PROJECT],
    [980, PROJECT],
    [901, PROJECT],
  ]);

  const result = snapshot({
    listeners: [listener(980, 5173), listener(901, 5174)],
    processes,
    cwds,
    projectInfos: VITE_PROJECTS,
  });

  assert.deepEqual(result.ignored, []);
  assert.deepEqual(
    result.services.map((service) => service.rootPid),
    [960, 901],
  );
  const chained = serviceByRoot(result, 960);
  assert.deepEqual(chained.pids, [960, 970, 980]);
  assert.equal(chained.framework, 'vite');
  assert.equal(chained.confidence, 'high');
  assert.equal(chained.url, 'http://localhost:5173');
  assert.equal(chained.pids.includes(CURRENT_PID), false);

  const direct = serviceByRoot(result, 901);
  assert.deepEqual(direct.pids, [901]);
  assert.deepEqual(direct.ports, [5174]);
  assert.equal(direct.framework, 'vite');
  assert.equal(direct.confidence, 'high');
});

test('two independently launched services in one project stay separate', () => {
  const processes = withDsh(
    ...viteChain(),
    shell(300, 1),
    proc(310, 300, {
      executable: '/usr/bin/python3',
      command: '/usr/bin/python3 -m flask run --port 5000',
    }),
  );
  const cwds = new Map([
    ...VITE_CWDS,
    [300, PROJECT],
    [310, PROJECT],
  ]);

  const result = snapshot({
    listeners: [listener(230, 5173), listener(310, 5000, { command: 'python3' })],
    processes,
    cwds,
    projectInfos: VITE_PROJECTS,
  });

  assert.deepEqual(result.ignored, []);
  assert.deepEqual(
    result.services.map((service) => service.rootPid),
    [310, 210],
  );

  const flask = serviceByRoot(result, 310);
  assert.deepEqual(flask, {
    targetId: serviceTargetId({
      rootPid: 310,
      startedAt: START + 310,
      ports: [5000],
    }),
    rootPid: 310,
    pids: [310],
    cwd: PROJECT,
    launchCwd: PROJECT,
    projectName: 'web-app',
    framework: 'flask',
    ports: [5000],
    primaryPort: 5000,
    host: '127.0.0.1',
    url: 'http://localhost:5000',
    memoryKb: 100,
    startedAt: START + 310,
    command: '/usr/bin/python3 -m flask run --port 5000',
    executable: '/usr/bin/python3',
    confidence: 'high',
  });

  const vite = serviceByRoot(result, 210);
  assert.deepEqual(vite.pids, [210, 220, 230]);
  assert.deepEqual(vite.ports, [5173]);
  assert.equal(vite.framework, 'vite');
  assert.equal(vite.projectName, 'web-app');
  assert.equal(vite.pids.includes(310), false);
  assert.equal(flask.pids.includes(230), false);
  assert.notEqual(vite.targetId, flask.targetId);
});

test('one root with several listeners is one service and memory is deduplicated', () => {
  const processes = withDsh(
    shell(200, 1),
    proc(210, 200, {
      executable: '/usr/local/bin/npm',
      command: 'npm run dev',
      rssKb: 300,
    }),
    proc(220, 210, { executable: '/bin/sh', command: 'sh -c vite', rssKb: 100 }),
    proc(230, 220, {
      executable: '/usr/local/bin/node',
      command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
      rssKb: 1200,
    }),
    proc(240, 230, { rssKb: 500 }),
  );

  const result = snapshot({
    listeners: [
      listener(230, 5173),
      listener(230, 5174, { host: '::1' }),
      listener(240, 5175, { host: '0.0.0.0' }),
    ],
    processes,
    cwds: new Map([
      [200, PROJECT],
      [210, PROJECT],
      [220, PROJECT],
      [230, PROJECT],
      [240, PROJECT],
    ]),
    projectInfos: VITE_PROJECTS,
  });

  assert.deepEqual(result.ignored, []);
  assert.equal(result.services.length, 1);
  const service = result.services[0];
  assert.equal(service.rootPid, 210);
  assert.deepEqual(service.pids, [210, 220, 230, 240]);
  assert.deepEqual(service.ports, [5173, 5174, 5175]);
  assert.equal(service.primaryPort, 5173);
  assert.equal(service.host, '127.0.0.1');
  assert.equal(service.url, 'http://localhost:5173');
  assert.equal(service.memoryKb, 2100);
  assert.equal(service.startedAt, START + 210);
  assert.equal(service.framework, 'vite');
});

test('nested non-package-manager shells stay inside the npm-rooted service', () => {
  const processes = withDsh(
    shell(950, CURRENT_PID, { command: 'zsh -c npm run dev' }),
    proc(1000, 950, {
      executable: '/usr/local/bin/npm',
      command: 'npm run dev',
      rssKb: 200,
    }),
    proc(1010, 1000, {
      executable: '/bin/sh',
      command: 'sh -c concurrently "vite" "node api.js"',
    }),
    proc(1020, 1010, {
      executable: '/usr/local/bin/node',
      command:
        'node /Users/me/projects/web-app/node_modules/.bin/concurrently "vite" "node api.js"',
    }),
    proc(1030, 1020, { executable: '/bin/sh', command: 'sh -c vite' }),
    proc(1040, 1030, {
      command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
      rssKb: 700,
    }),
    proc(1050, 1020, { executable: '/bin/sh', command: 'sh -c node api.js' }),
    proc(1060, 1050, { command: 'node api.js', rssKb: 300 }),
  );
  const cwdRows = [950, 1000, 1010, 1020, 1030, 1040, 1050, 1060].map((pid) => [
    pid,
    PROJECT,
  ]);

  const result = snapshot({
    listeners: [listener(1040, 5173), listener(1060, 3000)],
    processes,
    cwds: new Map(cwdRows),
    projectInfos: VITE_PROJECTS,
  });

  assert.deepEqual(result.ignored, []);
  assert.equal(result.services.length, 1);
  const service = result.services[0];
  assert.equal(service.rootPid, 1000);
  assert.deepEqual(service.pids, [1000, 1010, 1020, 1030, 1040, 1050, 1060]);
  assert.deepEqual(service.ports, [3000, 5173]);
  assert.equal(service.primaryPort, 3000);
  assert.equal(service.command, 'npm run dev');
  assert.equal(service.executable, '/usr/local/bin/npm');
  assert.equal(service.cwd, PROJECT);
  assert.equal(service.framework, 'vite');
  assert.equal(service.confidence, 'high');
  assert.equal(service.memoryKb, 1600);
});

test('a shared pm2-like daemon does not merge or signal unrelated project services', () => {
  const PROJECT_A = '/Users/me/projects/alpha';
  const PROJECT_B = '/Users/me/projects/beta';
  const processes = withDsh(
    shell(200, 1),
    proc(1200, 200, {
      executable: '/usr/local/bin/node',
      command: 'node /Users/me/.pm2/pm2-daemon.js',
      rssKb: 900,
    }),
    proc(1300, 1200, {
      command: 'node /Users/me/projects/alpha/node_modules/vite/bin/vite.js',
      rssKb: 400,
    }),
    proc(1310, 1200, { command: 'node server.js', rssKb: 200 }),
  );

  const result = snapshot({
    listeners: [listener(1300, 5173), listener(1310, 8080)],
    processes,
    cwds: new Map([
      [200, '/Users/me'],
      [1200, '/Users/me/.pm2'],
      [1300, PROJECT_A],
      [1310, PROJECT_B],
    ]),
    projectInfos: new Map([
      [PROJECT_A, { name: 'alpha', framework: 'vite' }],
      [PROJECT_B, { name: 'beta', framework: 'next' }],
    ]),
  });

  assert.deepEqual(result.ignored, []);
  assert.deepEqual(
    result.services.map((service) => service.rootPid),
    [1300, 1310],
  );
  const alpha = serviceByRoot(result, 1300);
  assert.deepEqual(alpha.pids, [1300]);
  assert.equal(alpha.cwd, PROJECT_A);
  assert.equal(alpha.projectName, 'alpha');
  assert.equal(alpha.framework, 'vite');
  assert.equal(alpha.confidence, 'high');
  assert.equal(alpha.url, 'http://localhost:5173');

  const beta = serviceByRoot(result, 1310);
  assert.deepEqual(beta.pids, [1310]);
  assert.equal(beta.cwd, PROJECT_B);
  assert.equal(beta.projectName, 'beta');
  assert.equal(beta.framework, 'next');
  assert.equal(beta.confidence, 'medium');
  assert.equal(beta.url, 'http://localhost:8080');

  for (const service of result.services) {
    assert.equal(service.pids.includes(1200), false);
  }
});

test('a shared pm2-like daemon does not merge same-cwd unrelated services', () => {
  const ALPHA = '/Users/me/projects/alpha';
  const processes = withDsh(
    shell(200, 1),
    proc(1200, 200, {
      executable: '/usr/local/bin/node',
      command: 'node /Users/me/.pm2/pm2-daemon.js',
      rssKb: 900,
    }),
    proc(1300, 1200, {
      command: 'node /Users/me/projects/alpha/node_modules/vite/bin/vite.js',
      rssKb: 400,
    }),
    proc(1310, 1200, { command: 'node server.js', rssKb: 200 }),
  );

  const result = snapshot({
    listeners: [listener(1300, 5173), listener(1310, 8080)],
    processes,
    cwds: new Map([
      [200, '/Users/me'],
      [1200, '/Users/me/.pm2'],
      [1300, ALPHA],
      [1310, ALPHA],
    ]),
    projectInfos: new Map([[ALPHA, { name: 'alpha', framework: 'vite' }]]),
  });

  assert.deepEqual(result.ignored, []);
  assert.deepEqual(
    result.services.map((service) => service.rootPid),
    [1300, 1310],
  );
  const vite = serviceByRoot(result, 1300);
  assert.deepEqual(vite.pids, [1300]);
  assert.equal(vite.cwd, ALPHA);
  assert.equal(vite.projectName, 'alpha');
  assert.equal(vite.framework, 'vite');
  assert.equal(vite.confidence, 'high');

  const server = serviceByRoot(result, 1310);
  assert.deepEqual(server.pids, [1310]);
  assert.equal(server.cwd, ALPHA);
  assert.equal(server.projectName, 'alpha');
  assert.equal(server.framework, 'vite');
  assert.equal(server.confidence, 'medium');

  for (const service of result.services) {
    assert.equal(service.pids.includes(1200), false);
    assert.equal(service.pids.includes(1300) && service.pids.includes(1310), false);
  }
});

test('one non-package-manager launcher owns branches in different cwds', () => {
  const ALPHA = '/Users/me/projects/alpha';
  const WEB = `${ALPHA}/web`;
  const API = `${ALPHA}/api`;
  const processes = withDsh(
    shell(200, 1),
    proc(1200, 200, {
      executable: '/usr/local/bin/node',
      command: 'node dev.js',
      rssKb: 200,
    }),
    proc(1300, 1200, {
      command: 'node /Users/me/projects/alpha/web/node_modules/vite/bin/vite.js',
      rssKb: 500,
    }),
    proc(1310, 1200, {
      command: 'node /Users/me/projects/alpha/api/server.js',
      rssKb: 300,
    }),
  );

  const result = snapshot({
    listeners: [listener(1300, 5173), listener(1310, 3000)],
    processes,
    cwds: new Map([
      [200, ALPHA],
      [1200, ALPHA],
      [1300, WEB],
      [1310, API],
    ]),
    projectInfos: new Map([
      [WEB, { name: 'alpha-web', framework: 'vite' }],
      [API, { name: 'alpha-api', framework: null }],
    ]),
  });

  assert.deepEqual(result.ignored, []);
  assert.equal(result.services.length, 1);
  const service = result.services[0];
  assert.equal(service.rootPid, 1200);
  assert.deepEqual(service.pids, [1200, 1300, 1310]);
  assert.deepEqual(service.ports, [3000, 5173]);
  assert.equal(service.command, 'node dev.js');
  assert.equal(service.executable, '/usr/local/bin/node');
  assert.equal(service.framework, 'vite');
  assert.equal(service.confidence, 'high');
  assert.equal(service.memoryKb, 1000);
});

test('a package-script service keeps workers under a non-primary listener branch in memory', () => {
  const MONO = '/Users/me/projects/mono';
  const WEB = `${MONO}/web`;
  const API = `${MONO}/api`;
  const processes = withDsh(
    shell(200, 1),
    proc(1000, 200, {
      executable: '/usr/local/bin/npm',
      command: 'npm run dev',
      rssKb: 200,
    }),
    proc(1010, 1000, {
      executable: '/bin/sh',
      command: 'sh -c concurrently "vite" "node api.js"',
    }),
    proc(1020, 1010, {
      executable: '/usr/local/bin/node',
      command:
        'node /Users/me/projects/mono/node_modules/.bin/concurrently "vite" "node api.js"',
    }),
    proc(1030, 1020, { executable: '/bin/sh', command: 'sh -c vite' }),
    proc(1040, 1030, {
      command: 'node /Users/me/projects/mono/web/node_modules/vite/bin/vite.js',
      rssKb: 800,
    }),
    proc(1041, 1040, {
      command:
        'node /Users/me/projects/mono/web/node_modules/esbuild/bin/esbuild',
      rssKb: 150,
    }),
    proc(1050, 1020, { executable: '/bin/sh', command: 'sh -c node api.js' }),
    proc(1060, 1050, { command: 'node api.js', rssKb: 300 }),
  );

  const result = snapshot({
    listeners: [listener(1040, 5173), listener(1060, 3000)],
    processes,
    cwds: new Map([
      [200, MONO],
      [1000, MONO],
      [1010, MONO],
      [1020, MONO],
      [1030, WEB],
      [1040, WEB],
      [1041, WEB],
      [1050, API],
      [1060, API],
    ]),
    projectInfos: new Map([
      [WEB, { name: 'mono-web', framework: 'vite' }],
      [API, { name: 'mono-api', framework: null }],
    ]),
  });

  assert.deepEqual(result.ignored, []);
  assert.equal(result.services.length, 1);
  const service = result.services[0];
  assert.equal(service.rootPid, 1000);
  assert.equal(service.primaryPort, 3000);
  assert.deepEqual(service.pids, [1000, 1010, 1020, 1030, 1040, 1041, 1050, 1060]);
  assert.equal(service.pids.includes(1041), true);
  assert.equal(service.memoryKb, 1850);
  assert.equal(service.framework, 'vite');
});

test('protects the current DSH pid and its ancestor chain instead of every descendant', () => {
  const current = snapshot({
    listeners: [listener(CURRENT_PID, 49238, { command: 'DeepSeek Harness' })],
    processes: withDsh(),
  });
  assert.deepEqual(current.services, []);
  assert.deepEqual(current.ignored, [
    { port: 49238, pid: CURRENT_PID, kind: 'protected', reason: 'dsh-runtime' },
  ]);

  const ancestorProcesses = [
    proc(800, 1, { executable: '/usr/local/bin/node', command: 'node supervisor.js' }),
    dshProcess({ ppid: 800 }),
  ];
  const ancestor = snapshot({
    listeners: [listener(800, 8080)],
    processes: ancestorProcesses,
    cwds: new Map([[800, PROJECT]]),
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(ancestor.services, []);
  assert.deepEqual(ancestor.ignored, [
    { port: 8080, pid: 800, kind: 'protected', reason: 'dsh-ancestor' },
  ]);
});

test("protects the DSH advertised port and DSH-dir executables, cwd and command", () => {
  const portResult = snapshot({
    listeners: [listener(230, 49238)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(portResult.services, []);
  assert.deepEqual(portResult.ignored, [
    { port: 49238, pid: 230, kind: 'protected', reason: 'dsh-port' },
  ]);

  const helperPath = `${DSH_DIR}/Contents/Frameworks/DeepSeek Harness Helper (Renderer).app/Contents/MacOS/DeepSeek Harness Helper (Renderer)`;
  const helper = snapshot({
    listeners: [listener(910, 9222, { command: 'DeepSeek Harness Helper' })],
    processes: withDsh(
      proc(910, CURRENT_PID, { executable: helperPath, command: helperPath }),
    ),
    cwds: new Map([[910, `${DSH_DIR}/Contents/Resources`]]),
  });
  assert.deepEqual(helper.ignored, [
    { port: 9222, pid: 910, kind: 'protected', reason: 'dsh-dir' },
  ]);

  const profileCwd = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: new Map([
      [210, `${DSH_PROFILE}/profiles/desktop`],
      [220, `${DSH_PROFILE}/profiles/desktop`],
      [230, `${DSH_PROFILE}/profiles/desktop`],
    ]),
    projectInfos: new Map([
      [`${DSH_PROFILE}/profiles/desktop`, { name: 'dsh-profile', framework: 'vite' }],
    ]),
  });
  assert.deepEqual(profileCwd.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'dsh-dir' },
  ]);

  const command = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(
      shell(200, 1),
      proc(230, 200, {
        command: `node ${DSH_DIR}/Contents/Resources/app.asar/dsh/helper.js`,
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [230, PROJECT],
    ]),
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(command.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'dsh-dir' },
  ]);
});

test('protects databases and proxies without matching project path substrings', () => {
  const processes = withDsh(
    ...viteChain(),
    proc(301, 200, {
      executable: '/opt/homebrew/bin/postgres',
      command: 'postgres -D /opt/homebrew/var/postgres',
      rssKb: 250,
    }),
    proc(310, 200, {
      executable: '/opt/homebrew/bin/mihomo',
      command: 'mihomo -d /Users/me/.config/mihomo',
      rssKb: 150,
    }),
  );

  const cwds = new Map([
    ...VITE_CWDS,
    [301, PROJECT],
    [310, PROJECT],
  ]);
  const result = snapshot({
    listeners: [
      listener(301, 5432, { command: 'postgres' }),
      listener(310, 7890, { command: 'mihomo' }),
      listener(230, 5173),
    ],
    processes,
    cwds,
    projectInfos: VITE_PROJECTS,
  });

  assert.equal(result.services.length, 1);
  assert.equal(result.services[0].rootPid, 210);
  assert.deepEqual(result.ignored, [
    { port: 5432, pid: 301, kind: 'protected', reason: 'database' },
    { port: 7890, pid: 310, kind: 'protected', reason: 'proxy' },
  ]);

  const trickyCwd = '/Users/me/projects/postgres-dashboard';
  const tricky = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: new Map([
      [210, trickyCwd],
      [220, trickyCwd],
      [230, trickyCwd],
    ]),
    projectInfos: new Map([[trickyCwd, { name: 'postgres-dashboard', framework: 'vite' }]]),
  });
  assert.equal(tricky.services.length, 1);
  assert.equal(tricky.services[0].cwd, trickyCwd);
  assert.equal(tricky.services[0].rootPid, 210);
});

test('protects low ports and configured ports, processes and cwds', () => {
  const lowPort = snapshot({
    listeners: [listener(230, 80)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(lowPort.ignored, [
    { port: 80, pid: 230, kind: 'protected', reason: 'low-port' },
  ]);

  const protectedPort = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
    config: { protectedPorts: [5173] },
  });
  assert.deepEqual(protectedPort.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'protected-port' },
  ]);

  const protectedName = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
    config: { protectedProcesses: ['node'] },
  });
  assert.deepEqual(protectedName.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'protected-process' },
  ]);

  const protectedPid = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
    config: { protectedProcesses: [230] },
  });
  assert.deepEqual(protectedPid.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'protected-process' },
  ]);

  const protectedCwd = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
    config: { protectedCwds: ['/Users/me/projects'] },
  });
  assert.deepEqual(protectedCwd.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'protected-cwd' },
  ]);

  const boundary = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
    config: { protectedCwds: ['/Users/me/projects/web'] },
  });
  assert.deepEqual(boundary.ignored, []);
  assert.equal(boundary.services.length, 1);
});

test('a protected launcher ancestor protects the whole service', () => {
  const byName = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
    config: { protectedProcesses: ['npm'] },
  });
  assert.deepEqual(byName.services, []);
  assert.deepEqual(byName.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'protected-process' },
  ]);

  const byPid = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
    config: { protectedProcesses: [210] },
  });
  assert.deepEqual(byPid.services, []);
  assert.deepEqual(byPid.ignored, [
    { port: 5173, pid: 230, kind: 'protected', reason: 'protected-process' },
  ]);

  const databaseParent = snapshot({
    listeners: [listener(421, 5173)],
    processes: withDsh(
      shell(200, 1),
      proc(420, 200, {
        executable: '/opt/homebrew/bin/postgres',
        command: 'postgres -D /opt/homebrew/var/postgres',
      }),
      proc(421, 420, {
        command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [420, PROJECT],
      [421, PROJECT],
    ]),
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(databaseParent.services, []);
  assert.deepEqual(databaseParent.ignored, [
    { port: 5173, pid: 421, kind: 'protected', reason: 'database' },
  ]);
});

test('protects system and /Applications processes unless the cwd is a user project', () => {
  const app = snapshot({
    listeners: [listener(330, 7700, { command: 'Docker' })],
    processes: withDsh(
      shell(200, 1),
      proc(330, 200, {
        executable: '/Applications/Docker.app/Contents/MacOS/Docker',
        command: '/Applications/Docker.app/Contents/MacOS/Docker',
      }),
    ),
    cwds: new Map([[330, '/Applications/Docker.app/Contents/Resources']]),
  });
  assert.deepEqual(app.ignored, [
    { port: 7700, pid: 330, kind: 'protected', reason: 'applications' },
  ]);

  const system = snapshot({
    listeners: [listener(331, 7701, { command: 'ReportCrash' })],
    processes: withDsh(
      shell(200, 1),
      proc(331, 200, {
        executable: '/System/Library/CoreServices/ReportCrash',
        command: '/System/Library/CoreServices/ReportCrash',
      }),
    ),
    cwds: new Map([[331, '/System/Library/CoreServices']]),
  });
  assert.deepEqual(system.ignored, [
    { port: 7701, pid: 331, kind: 'protected', reason: 'system-path' },
  ]);

  const python = snapshot({
    listeners: [listener(332, 8000, { command: 'python3' })],
    processes: withDsh(
      shell(200, 1),
      proc(332, 200, {
        executable: '/usr/bin/python3',
        command: '/usr/bin/python3 -m http.server 8000',
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [332, PROJECT],
    ]),
  });
  assert.equal(python.ignored.length, 0);
  assert.equal(python.services.length, 1);
  assert.equal(python.services[0].framework, 'http.server');
  assert.equal(python.services[0].confidence, 'high');
  assert.equal(python.services[0].rootPid, 332);
  assert.equal(python.services[0].command, '/usr/bin/python3 -m http.server 8000');

  const noProjectCwd = snapshot({
    listeners: [listener(332, 8000, { command: 'python3' })],
    processes: withDsh(
      shell(200, 1),
      proc(332, 200, {
        executable: '/usr/bin/python3',
        command: '/usr/bin/python3 -m http.server 8000',
      }),
    ),
  });
  assert.deepEqual(noProjectCwd.ignored, [
    { port: 8000, pid: 332, kind: 'protected', reason: 'system-path' },
  ]);
});

test('protects processes owned by another user and refuses to guess when uid is unknown', () => {
  const otherUser = snapshot({
    listeners: [listener(340, 8000, { command: 'python3' })],
    processes: withDsh(
      shell(200, 1),
      proc(340, 200, {
        uid: 0,
        executable: '/usr/bin/python3',
        command: '/usr/bin/python3 -m http.server 8000',
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [340, PROJECT],
    ]),
  });
  assert.deepEqual(otherUser.ignored, [
    { port: 8000, pid: 340, kind: 'protected', reason: 'other-user' },
  ]);

  const unknownUid = snapshot({
    listeners: [listener(230, 5173)],
    processes: [...viteChain()],
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(unknownUid.ignored, [
    { port: 5173, pid: 230, kind: 'other', reason: 'user-unknown' },
  ]);
});

test('a service without any parseable start identity is ignored as start-unavailable', () => {
  const noStart = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(
      shell(200, 1),
      proc(230, 200, {
        startedAt: null,
        command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [230, PROJECT],
    ]),
    projectInfos: VITE_PROJECTS,
  });

  assert.deepEqual(noStart.services, []);
  assert.deepEqual(noStart.ignored, [
    { port: 5173, pid: 230, kind: 'other', reason: 'start-unavailable' },
  ]);
});

test('startedAt comes from the root, falls back to the listener, and never from now', () => {
  const processes = viteChain();
  const rootNoStart = processes.map((row) =>
    row.pid === 210 ? { ...row, startedAt: null } : row,
  );
  const fallback = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...rootNoStart),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(fallback.ignored, []);
  assert.equal(fallback.services.length, 1);
  assert.equal(fallback.services[0].startedAt, START + 230);
  assert.equal(
    fallback.services[0].targetId,
    serviceTargetId({ rootPid: 210, startedAt: START + 230, ports: [5173] }),
  );
  assert.notEqual(fallback.services[0].startedAt, NOW);

  const listenerNoStart = processes.map((row) =>
    row.pid === 230 ? { ...row, startedAt: null } : row,
  );
  const rootWins = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...listenerNoStart),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(rootWins.ignored, []);
  assert.equal(rootWins.services[0].startedAt, START + 210);
  assert.notEqual(rootWins.services[0].startedAt, 0);
});

test('a missing or non-project cwd is ignored and never a candidate', () => {
  // Use the /opt/homebrew runtime paths here: /usr/local/bin and /bin are
  // system paths, so a missing cwd would (correctly) be protected first.
  const nonSystemChain = () => [
    shell(200, 1),
    proc(210, 200, { executable: '/opt/homebrew/bin/npm', command: 'npm run dev' }),
    proc(220, 210, { executable: '/opt/homebrew/bin/sh', command: 'sh -c vite' }),
    proc(230, 220, {
      executable: '/opt/homebrew/bin/node',
      command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
    }),
  ];

  const missing = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...nonSystemChain()),
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(missing.ignored, [
    { port: 5173, pid: 230, kind: 'other', reason: 'no-cwd' },
  ]);

  const relative = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...nonSystemChain()),
    cwds: new Map([
      [210, 'relative/project'],
      [220, 'relative/project'],
      [230, 'relative/project'],
    ]),
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(relative.ignored, [
    { port: 5173, pid: 230, kind: 'other', reason: 'cwd-not-project' },
  ]);

  const shallow = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...nonSystemChain()),
    cwds: new Map([
      [210, '/Users'],
      [220, '/Users'],
      [230, '/Users'],
    ]),
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(shallow.ignored, [
    { port: 5173, pid: 230, kind: 'other', reason: 'cwd-not-project' },
  ]);
});

test('ambiguous listeners need dev evidence; project dependencies and dev scripts count', () => {
  const nodeServer = withDsh(
    shell(200, 1),
    proc(230, 200, { command: 'node server.js' }),
  );
  const cwds = new Map([
    [200, PROJECT],
    [230, PROJECT],
  ]);

  const ambiguous = snapshot({
    listeners: [listener(230, 4321)],
    processes: nodeServer,
    cwds,
    projectInfos: new Map([[PROJECT, { name: 'web-app', framework: null }]]),
  });
  assert.deepEqual(ambiguous.ignored, [
    { port: 4321, pid: 230, kind: 'other', reason: 'no-dev-evidence' },
  ]);

  const fromDeps = snapshot({
    listeners: [listener(230, 4321)],
    processes: nodeServer,
    cwds,
    projectInfos: VITE_PROJECTS,
  });
  assert.equal(fromDeps.services.length, 1);
  assert.equal(fromDeps.services[0].framework, 'vite');
  assert.equal(fromDeps.services[0].confidence, 'medium');

  const devScriptProcesses = withDsh(
    shell(200, 1),
    proc(210, 200, { executable: '/usr/local/bin/npm', command: 'npm run dev' }),
    proc(220, 210, { executable: '/bin/sh', command: 'sh -c node server.js' }),
    proc(230, 220, { command: 'node server.js' }),
  );
  const devScript = snapshot({
    listeners: [listener(230, 4321)],
    processes: devScriptProcesses,
    cwds: new Map([
      [200, PROJECT],
      [210, PROJECT],
      [220, PROJECT],
      [230, PROJECT],
    ]),
    projectInfos: new Map([[PROJECT, { name: 'web-app', framework: null }]]),
  });
  assert.equal(devScript.services.length, 1);
  assert.equal(devScript.services[0].rootPid, 210);
  assert.equal(devScript.services[0].framework, null);
  assert.equal(devScript.services[0].confidence, 'high');

  const nonDevScript = snapshot({
    listeners: [listener(230, 4321)],
    processes: withDsh(
      shell(200, 1),
      proc(210, 200, { executable: '/usr/local/bin/npm', command: 'npm run build' }),
      proc(220, 210, { executable: '/bin/sh', command: 'sh -c node server.js' }),
      proc(230, 220, { command: 'node server.js' }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [210, PROJECT],
      [220, PROJECT],
      [230, PROJECT],
    ]),
    projectInfos: new Map([[PROJECT, { name: 'web-app', framework: null }]]),
  });
  assert.deepEqual(nonDevScript.ignored, [
    { port: 4321, pid: 230, kind: 'other', reason: 'no-dev-evidence' },
  ]);

  const devScriptWithoutRuntime = snapshot({
    listeners: [listener(230, 4321)],
    processes: withDsh(
      shell(200, 1),
      proc(210, 200, { executable: '/usr/local/bin/npm', command: 'npm run dev' }),
      proc(220, 210, { executable: '/bin/sh', command: 'sh -c server' }),
      proc(230, 220, {
        executable: '/Users/me/projects/web-app/server',
        command: '/Users/me/projects/web-app/server',
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [210, PROJECT],
      [220, PROJECT],
      [230, PROJECT],
    ]),
    projectInfos: new Map([[PROJECT, { name: 'web-app', framework: null }]]),
  });
  assert.deepEqual(devScriptWithoutRuntime.ignored, [
    { port: 4321, pid: 230, kind: 'other', reason: 'no-dev-evidence' },
  ]);
});

test('direct framework commands are high confidence and fall back to the directory name', () => {
  const result = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(
      shell(200, 1),
      proc(230, 200, {
        command: 'node /Users/me/projects/web-app/node_modules/vite/bin/vite.js',
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [230, PROJECT],
    ]),
  });

  assert.deepEqual(result.ignored, []);
  assert.equal(result.services.length, 1);
  assert.equal(result.services[0].projectName, 'web-app');
  assert.equal(result.services[0].framework, 'vite');
  assert.equal(result.services[0].confidence, 'high');
});

test('command evidence wins over project framework metadata', () => {
  const result = snapshot({
    listeners: [listener(310, 5000, { command: 'python3' })],
    processes: withDsh(
      shell(200, 1),
      proc(310, 200, {
        executable: '/usr/bin/python3',
        command: '/usr/bin/python3 -m flask run --port 5000',
      }),
    ),
    cwds: new Map([
      [200, PROJECT],
      [310, PROJECT],
    ]),
    projectInfos: new Map([[PROJECT, { name: 'web-app', framework: 'next' }]]),
  });
  assert.equal(result.services.length, 1);
  assert.equal(result.services[0].framework, 'flask');
  assert.equal(result.services[0].confidence, 'high');
});

test('URLs use localhost for wildcard/loopback hosts and only announce real addresses', () => {
  const buildFor = (hosts) =>
    snapshot({
      listeners: hosts.map((host) => listener(230, 5173, { host })),
      processes: withDsh(...viteChain()),
      cwds: VITE_CWDS,
      projectInfos: VITE_PROJECTS,
    });
  const cases = [
    ['0.0.0.0', '0.0.0.0', 'http://localhost:5173'],
    ['*', '*', 'http://localhost:5173'],
    ['::1', '::1', 'http://localhost:5173'],
    ['::ffff:127.0.0.1', '::ffff:127.0.0.1', 'http://localhost:5173'],
    ['192.168.1.20', '192.168.1.20', 'http://192.168.1.20:5173'],
    ['fe80::1', 'fe80::1', 'http://[fe80::1]:5173'],
  ];

  for (const [host, expectedHost, expectedUrl] of cases) {
    const service = buildFor([host]).services[0];
    assert.equal(service.host, expectedHost, host);
    assert.equal(service.url, expectedUrl, host);
  }

  const both = buildFor(['192.168.1.20', '0.0.0.0']).services[0];
  assert.equal(both.host, '0.0.0.0');
  assert.equal(both.url, 'http://localhost:5173');
  assert.deepEqual(both.ports, [5173]);
});

test('ignored entries are deduplicated, sorted by port, and have the exact query shape', () => {
  const result = snapshot({
    listeners: [
      listener(301, 5432, { command: 'postgres', host: '127.0.0.1' }),
      listener(301, 5432, { command: 'postgres', host: '::1' }),
      listener(777, 4000),
      listener(230, 5173),
    ],
    processes: withDsh(
      ...viteChain(),
      proc(301, 200, {
        executable: '/opt/homebrew/bin/postgres',
        command: 'postgres -D /opt/homebrew/var/postgres',
        rssKb: 250,
      }),
    ),
    cwds: new Map([
      ...VITE_CWDS,
      [301, PROJECT],
    ]),
    projectInfos: VITE_PROJECTS,
  });

  assert.equal(result.services.length, 1);
  assert.equal(result.services[0].rootPid, 210);
  assert.deepEqual(result.ignored, [
    { port: 4000, pid: 777, kind: 'other', reason: 'no-process' },
    { port: 5432, pid: 301, kind: 'protected', reason: 'database' },
  ]);
  for (const entry of result.ignored) {
    assert.deepEqual(Object.keys(entry).sort(), ['kind', 'pid', 'port', 'reason']);
  }
});

test('accepts the ProcessRecord Map shape returned by the ps parser', () => {
  const result = snapshot({
    listeners: [listener(230, 5173)],
    processes: new Map(withDsh(...viteChain()).map((row) => [row.pid, row])),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.deepEqual(result.ignored, []);
  assert.equal(result.services.length, 1);
  assert.equal(result.services[0].rootPid, 210);
});

test('empty input is a valid empty snapshot', () => {
  assert.deepEqual(buildServiceSnapshot({}), { services: [], ignored: [] });
  assert.deepEqual(buildServiceSnapshot(), { services: [], ignored: [] });
});

test('targetId is stable across input ordering and changes with identity and ports', () => {
  const base = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  const reversed = snapshot({
    listeners: [
      listener(230, 5173, { host: '::1' }),
      listener(230, 5173, { host: '127.0.0.1' }),
    ],
    processes: withDsh(...[...viteChain()].reverse()),
    cwds: new Map([...VITE_CWDS].reverse()),
    projectInfos: VITE_PROJECTS,
  });
  const first = base.services[0].targetId;
  assert.equal(reversed.services[0].targetId, first);
  assert.match(first, /^[0-9a-f]{24}$/);

  const laterStart = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(
      ...viteChain().map((row) => (row.pid === 210 ? { ...row, startedAt: START + 999 } : row)),
    ),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.notEqual(laterStart.services[0].targetId, first);

  const otherPort = snapshot({
    listeners: [listener(230, 6123)],
    processes: withDsh(...viteChain()),
    cwds: VITE_CWDS,
    projectInfos: VITE_PROJECTS,
  });
  assert.notEqual(otherPort.services[0].targetId, first);

  const a = serviceTargetId({ rootPid: 210, startedAt: START, ports: [5174, 5173, 5173] });
  const b = serviceTargetId({ rootPid: 210, startedAt: START, ports: [5173, 5174] });
  assert.equal(a, b);
  assert.notEqual(
    a,
    serviceTargetId({ rootPid: 211, startedAt: START, ports: [5173, 5174] }),
  );
  assert.notEqual(
    a,
    serviceTargetId({ rootPid: 210, startedAt: START, ports: [5173, 5175] }),
  );
});

test('records the launch root cwd separately from a listener cwd in a subdirectory', () => {
  const MONO = '/Users/me/projects/mono';
  const WEB = '/Users/me/projects/mono/web';
  const processes = [
    proc(2000, 1, {
      executable: '/usr/local/bin/npm',
      command: 'npm run dev',
    }),
    proc(2010, 2000, {
      executable: '/usr/local/bin/node',
      command: 'node /Users/me/projects/mono/node_modules/vite/bin/vite.js',
      rssKb: 400,
    }),
  ];
  const result = snapshot({
    listeners: [listener(2010, 5173)],
    processes: withDsh(...processes),
    cwds: new Map([
      [2000, MONO],
      [2010, WEB],
    ]),
    projectInfos: new Map([
      [MONO, { name: 'mono', framework: 'vite' }],
      [WEB, { name: 'web', framework: 'vite' }],
    ]),
  });

  assert.equal(result.services.length, 1);
  const service = result.services[0];
  // The card may keep describing the listener's project folder...
  assert.equal(service.cwd, WEB);
  // ...but the launch command actually ran at the package-manager root.
  assert.equal(service.launchCwd, MONO);
  assert.equal(service.rootPid, 2000);
  assert.equal(service.primaryPort, 5173);
  assert.equal(service.framework, 'vite');
});

test('launch root cwd falls back to the chosen listener cwd when the root has no usable cwd', () => {
  const processes = [
    proc(210, 1, { executable: '/opt/homebrew/bin/npm', command: 'npm run dev' }),
    proc(230, 210, {
      executable: '/usr/local/bin/node',
      command: `node ${PROJECT}/node_modules/vite/bin/vite.js`,
    }),
  ];
  const result = snapshot({
    listeners: [listener(230, 5173)],
    processes: withDsh(...processes),
    cwds: new Map([[230, PROJECT]]),
    projectInfos: VITE_PROJECTS,
  });

  assert.equal(result.services.length, 1);
  assert.equal(result.services[0].cwd, PROJECT);
  assert.equal(result.services[0].launchCwd, PROJECT);
});
