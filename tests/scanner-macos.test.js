import test from 'node:test';
import assert from 'node:assert/strict';

import { createMacScanner } from '../src/scanner/macos.js';

const LAUNCHD = '/sbin/launchd';
const SHELL = '/bin/zsh';
const NODE = '/usr/local/bin/node';
const CWD_FLAG_PREFIX = ['-a', '-d', 'cwd', '-Fn', '-p'];

function psRow(pid, ppid, uid, command, overrides = {}) {
  const {
    pgid = pid,
    lstart = 'Fri Dec 25 17:10:22 2026',
    etime = '00:10',
    rssKb = 1024,
  } = overrides;
  return [
    String(pid).padStart(5),
    String(ppid).padStart(5),
    String(pgid).padStart(5),
    String(uid).padStart(5),
    lstart.padEnd(24),
    etime.padStart(5),
    String(rssKb).padStart(6),
    command,
  ].join(' ');
}

function lsofListeners(entries) {
  return entries
    .flatMap((entry) => [
      `p${entry.pid}`,
      `c${entry.command ?? 'node'}`,
      `L${entry.user ?? 'me'}`,
      'f7',
      'PTCP',
      `n${entry.host ?? '127.0.0.1'}:${entry.port}`,
      'TST=LISTEN',
    ])
    .join('\n');
}

function cwdLines(pairs) {
  return pairs
    .flatMap(([pid, path]) => [`p${pid}`, 'fcwd', `n${path}`])
    .join('\n');
}

function exitError(code, stdout = '', stderr = '') {
  return Object.assign(new Error(`Command failed with exit code ${code}`), {
    code,
    killed: false,
    signal: null,
    stdout,
    stderr,
  });
}

function timeoutError(stderr = '') {
  return Object.assign(new Error('Command timed out'), {
    code: null,
    killed: true,
    signal: 'SIGTERM',
    stdout: '',
    stderr,
  });
}

function isListenerQuery(call) {
  return call.file === 'lsof' && call.args.includes('-iTCP');
}

function isCwdQuery(call) {
  return call.file === 'lsof' && call.args.includes('-d');
}

function recordingRun(handler) {
  const calls = [];
  const run = async (file, args, options = {}) => {
    const call = { file, args, options };
    calls.push(call);
    return handler(call);
  };
  return { run, calls };
}

function assertSafeCommandOptions(call) {
  assert.equal(call.options.shell, false);
  assert.equal(call.options.encoding, 'utf8');
  assert.equal(Number.isFinite(call.options.maxBuffer), true);
  assert.ok(call.options.maxBuffer > 0);
  assert.equal(Number.isFinite(call.options.timeout), true);
  assert.ok(call.options.timeout > 0);
}

test('scan runs the fixed argv arrays and adapts parser output for the classifier', async () => {
  const listenerStdout = lsofListeners([
    { pid: 301, user: 'me', port: 5173 },
    { pid: 601, user: 'alice', port: 3000 },
    { pid: 999, user: 'me', port: 8080 },
    { pid: 801, user: 'me', port: 5174 },
  ]);
  const psStdout = [
    psRow(1, 0, 0, LAUNCHD),
    psRow(101, 1, 501, `${SHELL} -l`),
    psRow(201, 101, 501, `${NODE} /Users/me/proj/node_modules/.bin/vite --host 127.0.0.1`),
    psRow(301, 201, 501, 'node server.js'),
    psRow(401, 1, 501, '/usr/bin/tail -f /tmp/app.log'),
    psRow(601, 1, 502, 'node other-user.js'),
    psRow(801, 1, 501, 'node /Users/me/bad-date.js', {
      lstart: 'NotADate Feb 30 99:99:99 2026',
    }),
  ].join('\n');
  const cwdStdout = [
    cwdLines([
      [301, '/Users/me/proj'],
      [201, '/Users/me/proj'],
    ]),
    'p101',
    'f3',
    'n/not-a-cwd',
    'fcwd',
    'n/Users/me',
    cwdLines([[801, '/Users/me']]),
  ].join('\n');

  const { run, calls } = recordingRun((call) => {
    if (isListenerQuery(call)) return { stdout: listenerStdout, stderr: '' };
    if (call.file === 'ps') return { stdout: psStdout, stderr: '' };
    if (isCwdQuery(call)) return { stdout: cwdStdout, stderr: '' };
    throw new Error(`unexpected command: ${call.file} ${call.args.join(' ')}`);
  });
  let getuidCalls = 0;
  const scanner = createMacScanner({
    platform: 'darwin',
    run,
    getuid: () => {
      getuidCalls += 1;
      return 501;
    },
  });

  const result = await scanner.scan();

  assert.equal(calls.length, 3);
  assert.equal(calls[0].file, 'lsof');
  assert.deepEqual(calls[0].args, ['-nP', '-iTCP', '-sTCP:LISTEN', '-FpcnPTL']);
  assert.equal(calls[1].file, 'ps');
  assert.deepEqual(calls[1].args, [
    '-axo',
    'pid=,ppid=,pgid=,uid=,lstart=,etime=,rss=,command=',
  ]);
  assert.equal(calls[2].file, 'lsof');
  assert.deepEqual(calls[2].args, [
    ...CWD_FLAG_PREFIX,
    '301,201,101,801',
  ]);
  for (const call of calls) {
    assert.equal(typeof call.file, 'string');
    assert.equal(Array.isArray(call.args), true);
    assertSafeCommandOptions(call);
  }
  assert.equal(calls[1].options.env.LC_ALL, 'C');
  if (process.env.PATH !== undefined) {
    assert.equal(calls[1].options.env.PATH, process.env.PATH);
  }
  assert.equal(getuidCalls, 1);

  assert.deepEqual(result.listeners, [
    { pid: 301, command: 'node', user: 'me', host: '127.0.0.1', port: 5173 },
    { pid: 601, command: 'node', user: 'alice', host: '127.0.0.1', port: 3000 },
    { pid: 999, command: 'node', user: 'me', host: '127.0.0.1', port: 8080 },
    { pid: 801, command: 'node', user: 'me', host: '127.0.0.1', port: 5174 },
  ]);

  assert.equal(Array.isArray(result.processes), true);
  assert.equal(result.processes.length, 7);
  const byPid = new Map(result.processes.map((record) => [record.pid, record]));
  assert.deepEqual(byPid.get(101), {
    pid: 101,
    ppid: 1,
    pgid: 101,
    uid: 501,
    startedAt: new Date(2026, 11, 25, 17, 10, 22, 0).getTime(),
    rssKb: 1024,
    command: `${SHELL} -l`,
    executable: SHELL,
  });
  assert.equal(byPid.get(201).executable, NODE);
  assert.equal(byPid.has(401), true, 'non-listener processes are kept for protection checks');
  assert.equal(byPid.has(601), true, 'other-user processes are kept for protection checks');
  assert.equal(byPid.get(801).startedAt, null);

  assert.equal(result.cwds instanceof Map, true);
  assert.deepEqual([...result.cwds], [
    [301, '/Users/me/proj'],
    [201, '/Users/me/proj'],
    [101, '/Users/me'],
    [801, '/Users/me'],
  ]);
});

test('cwd lookups include same-user ancestor chains, stop at other users, skip missing rows, and survive cycles', async () => {
  const psStdout = [
    psRow(1, 0, 0, LAUNCHD),
    psRow(310, 210, 501, 'node server-a.js'),
    psRow(210, 110, 501, `${SHELL} -l`),
    psRow(110, 10, 502, 'login'),
    psRow(10, 1, 501, 'other-user-parent-of-same-user'),
    psRow(320, 330, 501, 'node server-b.js'),
    psRow(330, 320, 501, 'npm run dev'),
    psRow(777, 1, 502, 'node other-user.js'),
  ].join('\n');
  const listenerStdout = lsofListeners([
    { pid: 310, port: 5001 },
    { pid: 320, port: 5002 },
    { pid: 999, port: 5003 },
    { pid: 777, port: 5004, user: 'alice' },
  ]);
  const { run, calls } = recordingRun((call) => {
    if (isListenerQuery(call)) return { stdout: listenerStdout, stderr: '' };
    if (call.file === 'ps') return { stdout: psStdout, stderr: '' };
    if (isCwdQuery(call)) {
      return {
        stdout: cwdLines([
          [310, '/Users/me/a'],
          [210, '/Users/me'],
          [320, '/Users/me/b'],
          [330, '/Users/me'],
        ]),
        stderr: '',
      };
    }
    throw new Error('unexpected command');
  });
  const scanner = createMacScanner({ platform: 'darwin', run, getuid: () => 501 });

  const result = await scanner.scan();

  const cwdCalls = calls.filter(isCwdQuery);
  assert.equal(cwdCalls.length, 1);
  assert.deepEqual(cwdCalls[0].args, [...CWD_FLAG_PREFIX, '310,210,320,330']);
  assert.deepEqual([...result.cwds], [
    [310, '/Users/me/a'],
    [210, '/Users/me'],
    [320, '/Users/me/b'],
    [330, '/Users/me'],
  ]);
  assert.equal(result.cwds.has(999), false);
  assert.equal(result.cwds.has(777), false);
});

test('cwd lookups are split into bounded batches and never include other-user pids', async () => {
  const pids = Array.from({ length: 40 }, (_, index) => 1001 + index);
  const listeners = pids.map((pid, index) => ({ pid, port: 4000 + index }));
  listeners.push({ pid: 1001, port: 6000 });
  listeners.push({ pid: 2001, port: 7000, user: 'alice' });
  const psStdout = [
    psRow(1, 0, 0, LAUNCHD),
    psRow(2001, 1, 502, 'node /Users/alice/server.js'),
    ...pids.map((pid) => psRow(pid, 1, 501, 'node server.js')),
  ].join('\n');
  const listenerStdout = lsofListeners(listeners);
  const { run, calls } = recordingRun((call) => {
    if (isListenerQuery(call)) return { stdout: listenerStdout, stderr: '' };
    if (call.file === 'ps') return { stdout: psStdout, stderr: '' };
    if (isCwdQuery(call)) {
      const requested = call.args[5].split(',').map(Number);
      return {
        stdout: cwdLines(requested.map((pid) => [pid, `/Users/me/p${pid}`])),
        stderr: '',
      };
    }
    throw new Error('unexpected command');
  });
  const scanner = createMacScanner({ platform: 'darwin', run, getuid: () => 501 });

  const result = await scanner.scan();

  const cwdCalls = calls.filter(isCwdQuery);
  assert.equal(cwdCalls.length, 2);
  for (const call of cwdCalls) {
    assert.deepEqual(call.args.slice(0, 5), CWD_FLAG_PREFIX);
    assertSafeCommandOptions(call);
  }
  assert.deepEqual(
    cwdCalls.map((call) => call.args[5]),
    [pids.slice(0, 32).join(','), pids.slice(32).join(',')],
  );
  assert.equal(cwdCalls.every((call) => call.args[5].split(',').length <= 32), true);
  assert.equal(result.listeners.length, 42);
  assert.equal(result.cwds.size, 40);
  assert.equal(result.cwds.get(1001), '/Users/me/p1001');
  assert.equal(result.cwds.get(1040), '/Users/me/p1040');
  assert.equal(result.cwds.has(2001), false);
});

test('cwd queries bound ancestor depth and the total number of queried pids', async () => {
  const depthRows = [psRow(1, 0, 0, LAUNCHD)];
  for (let pid = 4962; pid <= 5000; pid += 1) {
    depthRows.push(psRow(pid, pid - 1, 501, 'node chain.js'));
  }
  const depthListeners = lsofListeners([{ pid: 5000, port: 5100 }]);
  const depth = recordingRun((call) => {
    if (isListenerQuery(call)) return { stdout: depthListeners, stderr: '' };
    if (call.file === 'ps') return { stdout: depthRows.join('\n'), stderr: '' };
    if (isCwdQuery(call)) return { stdout: '', stderr: '' };
    throw new Error('unexpected command');
  });
  const depthScanner = createMacScanner({
    platform: 'darwin',
    run: depth.run,
    getuid: () => 501,
  });
  await depthScanner.scan();
  const depthCwdCalls = depth.calls.filter(isCwdQuery);
  const expectedDepthPids = [5000];
  for (let index = 0; index < 32; index += 1) expectedDepthPids.push(4999 - index);
  const depthCwdPids = depthCwdCalls.flatMap((call) => call.args[5].split(','));
  assert.deepEqual(depthCwdPids, expectedDepthPids.map(String));
  assert.equal(depthCwdPids.includes('4967'), false);
  assert.equal(
    depthCwdCalls.every((call) => call.args[5].split(',').length <= 32),
    true,
  );

  const widePids = Array.from({ length: 600 }, (_, index) => 2001 + index);
  const wideListeners = lsofListeners(
    widePids.map((pid, index) => ({ pid, port: 6000 + index })),
  );
  const widePs = [
    psRow(1, 0, 0, LAUNCHD),
    ...widePids.map((pid) => psRow(pid, 1, 501, 'node server.js')),
  ].join('\n');
  const wide = recordingRun((call) => {
    if (isListenerQuery(call)) return { stdout: wideListeners, stderr: '' };
    if (call.file === 'ps') return { stdout: widePs, stderr: '' };
    if (isCwdQuery(call)) {
      const requested = call.args[5].split(',').map(Number);
      return {
        stdout: cwdLines(requested.map((pid) => [pid, `/Users/me/w${pid}`])),
        stderr: '',
      };
    }
    throw new Error('unexpected command');
  });
  const wideScanner = createMacScanner({
    platform: 'darwin',
    run: wide.run,
    getuid: () => 501,
  });
  const wideResult = await wideScanner.scan();
  const wideCwdCalls = wide.calls.filter(isCwdQuery);
  assert.equal(wideCwdCalls.length, 16);
  assert.equal(wideResult.listeners.length, 600);
  assert.equal(wideResult.cwds.size, 512);
  assert.equal(wideResult.cwds.has(2001), true);
  assert.equal(wideResult.cwds.has(2512), true);
  assert.equal(wideResult.cwds.has(2513), false);
  assert.equal(
    wideCwdCalls.every((call) => call.args[5].split(',').length <= 32),
    true,
  );
});

test('scan rejects non-darwin platforms clearly before touching any command', async () => {
  for (const platform of ['linux', 'win32', 'freebsd']) {
    let runCalls = 0;
    let getuidCalls = 0;
    const scanner = createMacScanner({
      platform,
      run: async () => {
        runCalls += 1;
        return { stdout: '', stderr: '' };
      },
      getuid: () => {
        getuidCalls += 1;
        return 0;
      },
    });
    await assert.rejects(scanner.scan(), (error) => {
      assert.equal(error instanceof Error, true);
      assert.equal(error.code, 'SCAN_UNSUPPORTED_PLATFORM');
      assert.match(error.message, /macOS/);
      assert.match(error.message, /darwin/);
      assert.equal(error.message.includes(platform), true);
      return true;
    });
    assert.equal(runCalls, 0);
    assert.equal(getuidCalls, 0);
  }
});

test('empty listener output is a valid scan, including lsof exit code 1 with no matches', async () => {
  const psStdout = [
    psRow(42, 1, 501, 'node /Users/me/app/server.js'),
    psRow(43, 42, 501, 'node /Users/me/app/worker.js'),
  ].join('\n');
  const variants = [
    async () => ({ stdout: '', stderr: '' }),
    async () => {
      throw exitError(1, '', 'lsof: status error on some pid');
    },
  ];
  for (const listenerResult of variants) {
    const { run, calls } = recordingRun((call) => {
      if (isListenerQuery(call)) return listenerResult();
      if (call.file === 'ps') return { stdout: psStdout, stderr: '' };
      throw new Error('cwd lookup must not run when there are no listeners');
    });
    const scanner = createMacScanner({
      platform: 'darwin',
      run,
      getuid: () => 501,
    });
    const result = await scanner.scan();
    assert.deepEqual(result.listeners, []);
    assert.equal(Array.isArray(result.processes), true);
    assert.deepEqual(result.processes.map((record) => record.pid), [42, 43]);
    assert.equal(result.cwds instanceof Map, true);
    assert.equal(result.cwds.size, 0);
    assert.deepEqual(
      calls.map((call) => call.file),
      ['lsof', 'ps'],
    );
  }
});

test('cwd lsof exit code 1 means unavailable cwds, not a failed scan', async () => {
  const listenerStdout = lsofListeners([{ pid: 301, port: 5173 }]);
  const psStdout = [
    psRow(1, 0, 0, LAUNCHD),
    psRow(101, 1, 501, `${SHELL} -l`),
    psRow(301, 101, 501, 'node server.js'),
  ].join('\n');
  const { run, calls } = recordingRun((call) => {
    if (isListenerQuery(call)) return { stdout: listenerStdout, stderr: '' };
    if (call.file === 'ps') return { stdout: psStdout, stderr: '' };
    if (isCwdQuery(call)) throw exitError(1, '', 'lsof: no cwd for pid');
    throw new Error('unexpected command');
  });
  const scanner = createMacScanner({ platform: 'darwin', run, getuid: () => 501 });

  const result = await scanner.scan();

  assert.equal(calls.filter(isCwdQuery).length, 1);
  assert.equal(result.listeners.length, 1);
  assert.equal(result.processes.length, 3);
  assert.equal(result.cwds instanceof Map, true);
  assert.equal(result.cwds.size, 0);
});

test('lsof and ps failures reject with plain coded errors and never leak raw stderr', async () => {
  const listenerStdout = lsofListeners([{ pid: 301, port: 5173 }]);
  const psStdout = [
    psRow(1, 0, 0, LAUNCHD),
    psRow(301, 1, 501, 'node server.js'),
  ].join('\n');
  const SECRET = 'TOKEN=super-secret-value';
  const scenarios = [
    {
      name: 'listener lsof exit failure',
      failOn: 'listeners',
      expectedCode: 'SCAN_LSOF_FAILED',
      error: () => exitError(2, '', SECRET),
      calls: 1,
    },
    {
      name: 'listener lsof timeout',
      failOn: 'listeners',
      expectedCode: 'SCAN_LSOF_FAILED',
      error: () => timeoutError(SECRET),
      calls: 1,
    },
    {
      name: 'listener lsof missing binary',
      failOn: 'listeners',
      expectedCode: 'SCAN_LSOF_FAILED',
      error: () =>
        Object.assign(new Error(`spawn lsof ENOENT ${SECRET}`), {
          code: 'ENOENT',
          errno: -2,
          syscall: 'spawn lsof',
          stdout: '',
          stderr: SECRET,
        }),
      calls: 1,
    },
    {
      name: 'ps exit failure',
      failOn: 'ps',
      expectedCode: 'SCAN_PS_FAILED',
      error: () => exitError(2, '', SECRET),
      calls: 2,
    },
    {
      name: 'ps timeout',
      failOn: 'ps',
      expectedCode: 'SCAN_PS_FAILED',
      error: () => timeoutError(SECRET),
      calls: 2,
    },
    {
      name: 'cwd lsof exit failure',
      failOn: 'cwd',
      expectedCode: 'SCAN_CWD_FAILED',
      error: () => exitError(2, '', SECRET),
      calls: 3,
    },
    {
      name: 'cwd lsof timeout',
      failOn: 'cwd',
      expectedCode: 'SCAN_CWD_FAILED',
      error: () => timeoutError(SECRET),
      calls: 3,
    },
  ];

  for (const scenario of scenarios) {
    const { run, calls } = recordingRun((call) => {
      if (isListenerQuery(call)) {
        if (scenario.failOn === 'listeners') throw scenario.error();
        return { stdout: listenerStdout, stderr: '' };
      }
      if (call.file === 'ps') {
        if (scenario.failOn === 'ps') throw scenario.error();
        return { stdout: psStdout, stderr: '' };
      }
      if (isCwdQuery(call)) {
        if (scenario.failOn === 'cwd') throw scenario.error();
        return { stdout: '', stderr: '' };
      }
      throw new Error('unexpected command');
    });
    const scanner = createMacScanner({ platform: 'darwin', run, getuid: () => 501 });
    await assert.rejects(scanner.scan(), (error) => {
      assert.equal(error instanceof Error, true, scenario.name);
      assert.equal(error.code, scenario.expectedCode, scenario.name);
      assert.equal(typeof error.message, 'string', scenario.name);
      assert.ok(error.message.length > 0, scenario.name);
      assert.equal(error.message.includes('super-secret'), false, scenario.name);
      assert.equal(error.message.includes('\n'), false, scenario.name);
      return true;
    });
    assert.equal(calls.length, scenario.calls, scenario.name);
    for (const call of calls) assertSafeCommandOptions(call);
  }
});
