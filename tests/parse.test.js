import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseLsofListeners,
  parseLsofCwds,
  parsePsTable,
} from '../src/scanner/parse.js';

const LSOF_LISTENERS = [
  'p596',
  'crapportd',
  'Lshibi',
  'f8',
  'PTCP',
  'n*:51183',
  'TST=LISTEN',
  'TQR=0',
  'TQS=0',
  'f9',
  'PTCP',
  'n*:51183',
  'TST=LISTEN',
  'TQR=0',
  'TQS=0',
  'p700',
  'cnode',
  'Lshibi',
  'f23',
  'PTCP',
  'n127.0.0.1:3000',
  'TST=LISTEN',
  'TQR=0',
  'TQS=0',
  'f24',
  'PTCP',
  'n127.0.0.1:3000',
  'TST=ESTABLISHED',
  'p701',
  'cpython3',
  'Lalice',
  'f5',
  'PTCP6',
  'n[::1]:5173',
  'TST=LISTEN',
  'p702',
  'cnode',
  'Lshibi',
  'f30',
  'PTCP6',
  'n[::]:8080',
  'TST=LISTEN',
  'p703',
  'cnode',
  'Lshibi',
  'f31',
  'PTCP',
  'n*:3001',
  'TST=LISTEN',
  'f32',
  'PTCP6',
  'n*:3001',
  'TST=LISTEN',
  'p704',
  'cnode',
  'Lshibi',
  'f40',
  'PTCP',
  'n*:3001',
  'TST=LISTEN',
].join('\n');

test('parseLsofListeners parses real-shaped output, dedupes sockets, and keeps families apart', () => {
  const listeners = parseLsofListeners(LSOF_LISTENERS);

  assert.deepEqual(listeners, [
    { pid: 596, command: 'rapportd', user: 'shibi', host: '*', port: 51183 },
    { pid: 700, command: 'node', user: 'shibi', host: '127.0.0.1', port: 3000 },
    { pid: 701, command: 'python3', user: 'alice', host: '::1', port: 5173 },
    { pid: 702, command: 'node', user: 'shibi', host: '::', port: 8080 },
    { pid: 703, command: 'node', user: 'shibi', host: '*', port: 3001 },
    { pid: 704, command: 'node', user: 'shibi', host: '*', port: 3001 },
  ]);
});

test('parseLsofListeners accepts CRLF output', () => {
  const crlf = LSOF_LISTENERS.replace(/\n/g, '\r\n').concat('\r\n');

  assert.deepEqual(parseLsofListeners(crlf), parseLsofListeners(LSOF_LISTENERS));
});

test('parseLsofListeners ignores TCP rows that are not LISTEN and non-TCP protocols', () => {
  const stdout = [
    'p810',
    'cnode',
    'Lshibi',
    'f10',
    'PTCP',
    'n127.0.0.1:4000',
    'TST=LISTEN',
    'f11',
    'PTCP',
    'n127.0.0.1:4001',
    'TST=ESTABLISHED',
    'f12',
    'PTCP',
    'n127.0.0.1:4002',
    'TQR=0',
    'TQS=0',
    'f13',
    'PUDP',
    'n*:5353',
    'TST=LISTEN',
    'f14',
    'PUDP',
    'n*:5354',
    'f15',
    'PTCP',
    'n127.0.0.1:4003',
    'TST=CLOSE_WAIT',
    'p811',
    'cnode',
    'Lshibi',
    'f16',
    'PTCP',
    'n127.0.0.1:4004',
    'TST=LISTEN',
  ].join('\n');

  assert.deepEqual(parseLsofListeners(stdout), [
    { pid: 810, command: 'node', user: 'shibi', host: '127.0.0.1', port: 4000 },
    { pid: 811, command: 'node', user: 'shibi', host: '127.0.0.1', port: 4004 },
  ]);
});

test('parseLsofListeners skips malformed fields and recovers at the next process block', () => {
  const stdout = [
    'lsof: WARNING: something on stderr normally',
    'f1',
    'n*:999',
    'TST=LISTEN',
    'pabc',
    'cnode',
    'Lshibi',
    'f1',
    'PTCP',
    'n*:1000',
    'TST=LISTEN',
    'p0',
    'cnode',
    'Lshibi',
    'f2',
    'PTCP',
    'n*:1001',
    'TST=LISTEN',
    'p820',
    'cnode',
    'Lshibi',
    'f1',
    'PTCP',
    'nno-port',
    'TST=LISTEN',
    'f2',
    'PTCP',
    'n127.0.0.1:99999',
    'TST=LISTEN',
    'f3',
    'PTCP',
    'n127.0.0.1:abc',
    'TST=LISTEN',
    'f4',
    'PTCP',
    'n127.0.0.1:0',
    'TST=LISTEN',
    'f5',
    'PTCP',
    'n127.0.0.1:70000',
    'TST=LISTEN',
    'f6',
    'PTCP',
    'n:3000',
    'TST=LISTEN',
    'f7',
    'PTCP',
    'n127.0.0.1:3000',
    'TST=LISTEN',
    'f8',
    'PTCP',
    'n[::1:3000',
    'TST=LISTEN',
    'f9',
    'PTCP',
    'n12345',
    'TST=LISTEN',
    'p821',
    'cnode',
    'Lshibi',
    'f10',
    'PTCP',
    'n*:3001',
    'TST=LISTEN',
    'p822',
    'f11',
    'PTCP',
    'n*:3002',
    'TST=LISTEN',
  ].join('\n');

  assert.deepEqual(parseLsofListeners(stdout), [
    { pid: 820, command: 'node', user: 'shibi', host: '127.0.0.1', port: 3000 },
    { pid: 821, command: 'node', user: 'shibi', host: '*', port: 3001 },
    { pid: 822, command: '', user: '', host: '*', port: 3002 },
  ]);
});

test('parseLsofListeners returns an empty list for empty or unusable input', () => {
  assert.deepEqual(parseLsofListeners(''), []);
  assert.deepEqual(parseLsofListeners('\n\n'), []);
  assert.deepEqual(parseLsofListeners('not lsof output'), []);
  assert.deepEqual(parseLsofListeners(undefined), []);
});

const LSOF_CWDS = [
  'p101',
  'fcwd',
  'n/Users/dev/site',
  'p202',
  'fcwd',
  'n/Users/dev/My API with spaces',
  'p303',
  'fcwd',
  'p404',
  'p505',
  'fcwd',
  'n',
  'p606',
  'f3',
  'n/Users/dev/not-a-cwd.txt',
  'fmem',
  'n/usr/lib/libfoo.dylib',
  'p707',
  'f12',
  'n/tmp/not-cwd',
  'fcwd',
  'n/Users/dev/real',
  'p808',
  'fcwd',
  'n/Users/dev/first',
  'f9',
  'n/Users/dev/should-not-overwrite',
].join('\r\n');

test('parseLsofCwds reads only cwd records from CRLF bulk output', () => {
  const cwds = parseLsofCwds(LSOF_CWDS);

  assert.equal(cwds instanceof Map, true);
  assert.deepEqual([...cwds], [
    [101, '/Users/dev/site'],
    [202, '/Users/dev/My API with spaces'],
    [707, '/Users/dev/real'],
    [808, '/Users/dev/first'],
  ]);
});

test('parseLsofCwds skips missing cwd, malformed blocks, and recovers', () => {
  const stdout = [
    'pnot-a-pid',
    'fcwd',
    'n/nope',
    'fcwd',
    'n/orphan-without-pid',
    'p909',
    'fabc',
    'n/not-cwd-first',
    'fcwd',
    'n',
    'p910',
    'fcwd',
    'n/Users/dev/recovered',
  ].join('\n');

  assert.deepEqual([...parseLsofCwds(stdout)], [[910, '/Users/dev/recovered']]);
  assert.deepEqual([...parseLsofCwds('')], []);
  assert.deepEqual([...parseLsofCwds(undefined)], []);
});

const PS_SAMPLE = [
  '    1     0     1     0 Fri Dec 25 17:10:22 2026     12:52:00  19216 /sbin/launchd',
  ' 1813   608   608   501 Fri Dec 25 17:10:53 2026     12:51:29 680816 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh',
  ' 2334     1  2328   501 Sat Dec  5 09:05:01 2026      1-02:03:04   3360 /usr/bin/python3 -m http.server 8000',
  ' 2400  2334  2328   501 Fri Dec 25 17:11:01 2026         02:03   1024 node server.js --mode vite',
].join('\n');

test('parsePsTable parses real-shaped columns into a Map keyed by pid', () => {
  const table = parsePsTable(PS_SAMPLE);

  assert.equal(table instanceof Map, true);
  assert.deepEqual([...table.keys()], [1, 1813, 2334, 2400]);
  assert.deepEqual(table.get(1), {
    pid: 1,
    ppid: 0,
    pgid: 1,
    uid: 0,
    startedAt: new Date(2026, 11, 25, 17, 10, 22, 0).getTime(),
    rssKb: 19216,
    command: '/sbin/launchd',
    executable: '/sbin/launchd',
  });
  assert.deepEqual(table.get(1813), {
    pid: 1813,
    ppid: 608,
    pgid: 608,
    uid: 501,
    startedAt: new Date(2026, 11, 25, 17, 10, 53, 0).getTime(),
    rssKb: 680816,
    command:
      '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh',
    executable: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  });
  assert.deepEqual(table.get(2334), {
    pid: 2334,
    ppid: 1,
    pgid: 2328,
    uid: 501,
    startedAt: new Date(2026, 11, 5, 9, 5, 1, 0).getTime(),
    rssKb: 3360,
    command: '/usr/bin/python3 -m http.server 8000',
    executable: '/usr/bin/python3',
  });
  assert.deepEqual(table.get(2400), {
    pid: 2400,
    ppid: 2334,
    pgid: 2328,
    uid: 501,
    startedAt: new Date(2026, 11, 25, 17, 11, 1, 0).getTime(),
    rssKb: 1024,
    command: 'node server.js --mode vite',
    executable: 'node',
  });
});

test('parsePsTable accepts CRLF output and remains empty without rows', () => {
  const crlf = PS_SAMPLE.replace(/\n/g, '\r\n').concat('\r\n');

  assert.deepEqual([...parsePsTable(crlf)], [...parsePsTable(PS_SAMPLE)]);
  assert.equal(parsePsTable('').size, 0);
  assert.equal(parsePsTable('\n  \n').size, 0);
  assert.equal(parsePsTable(undefined).size, 0);
});

test('parsePsTable derives executable paths from app bundles without mistaking app arguments for the executable', () => {
  const row = (pid, command) =>
    `  ${pid}     1    ${pid}   501 Fri Dec 25 17:10:22 2026      00:01   2048 ${command}`;
  const table = parsePsTable(
    [
      row(301, '/usr/bin/node /Applications/Foo.app/Contents/MacOS/Foo --serve'),
      row(302, '/Applications/Foo.app/Contents/MacOS/Foo --serve'),
      row(
        303,
        '/Applications/Foo Bar.app/Contents/MacOS/Foo Bar Helper (Renderer) --type=renderer',
      ),
      row(304, '/Users/dev/My Tools/Bar.app/Contents/MacOS/Bar'),
    ].join('\n'),
  );

  assert.equal(
    table.get(301).executable,
    '/usr/bin/node',
  );
  assert.equal(table.get(302).executable, '/Applications/Foo.app/Contents/MacOS/Foo');
  assert.equal(
    table.get(303).executable,
    '/Applications/Foo Bar.app/Contents/MacOS/Foo Bar Helper (Renderer)',
  );
  assert.equal(
    table.get(304).executable,
    '/Users/dev/My Tools/Bar.app/Contents/MacOS/Bar',
  );
});

test('parsePsTable truncates huge command lines without losing pid fields or the next row', () => {
  const payload = 'a'.repeat(100_000);
  const stdout = [
    `  900     1   900   501 Fri Dec 26 06:00:00 2026      00:10   4096 /usr/bin/node server.js --payload ${payload}`,
    '  901   900   900   501 Fri Dec 26 06:00:01 2026      00:09   2048 /usr/bin/python3 -m http.server 8000',
  ].join('\n');
  const table = parsePsTable(stdout);
  const huge = table.get(900);

  assert.equal(table.size, 2);
  assert.equal(huge.pid, 900);
  assert.equal(huge.ppid, 1);
  assert.equal(huge.pgid, 900);
  assert.equal(huge.uid, 501);
  assert.equal(huge.startedAt, new Date(2026, 11, 26, 6, 0, 0, 0).getTime());
  assert.equal(huge.rssKb, 4096);
  assert.equal(huge.command.length, 4096);
  assert.equal(
    huge.command.startsWith('/usr/bin/node server.js --payload aaaa'),
    true,
  );
  assert.equal(huge.executable, '/usr/bin/node');

  const next = table.get(901);
  assert.equal(next.pid, 901);
  assert.equal(next.ppid, 900);
  assert.equal(next.command, '/usr/bin/python3 -m http.server 8000');
  assert.equal(next.executable, '/usr/bin/python3');
});

test('parsePsTable keeps rows with bad dates but never invents a startedAt', () => {
  const stdout = [
    '',
    '   not a ps row',
    'PID PPID PGID UID STARTED ELAPSED RSS COMMAND',
    ' 100   1   100   501 Fri Dec 25 17:10:22 2026  00:01 2048',
    ' 101   x   101   501 Fri Dec 25 17:10:22 2026  00:01 2048 node a.js',
    ' 102   1   102   501 Fri Dec 25 17:10:22 2026  00:01 nope node a.js',
    ' 103   1   103   501 Fri Dec 25 17:10:22 2026',
    ' 104   1   104   501 NotADate Feb 30 99:99:99 2026  00:01 2048 /usr/bin/node keep-null.js',
    ' 105   1   105   501 Mon Feb 30 10:00:00 2026  00:01 3072 /usr/bin/node impossible-date.js',
    ' 106   1   106   501 Fri Dec 25 24:00:00 2026  00:01 3584 /usr/bin/node impossible-hour.js',
    ' 107   1   107   501 Fri Dec 25 17:10:22 2026  00:01 4096',
    ' 108   1   108   501 Fri Dec 25 17:10:22 2026  00:01 5120 /bin/echo ok',
  ].join('\n');
  const table = parsePsTable(stdout);

  assert.deepEqual([...table.keys()], [104, 105, 106, 108]);
  for (const pid of [104, 105, 106]) {
    const row = table.get(pid);
    assert.equal(row.startedAt, null);
    assert.equal(row.executable, '/usr/bin/node');
    assert.equal(Number.isSafeInteger(row.rssKb), true);
  }
  assert.equal(table.get(104).command, '/usr/bin/node keep-null.js');
  assert.equal(table.get(105).command, '/usr/bin/node impossible-date.js');
  assert.equal(table.get(106).command, '/usr/bin/node impossible-hour.js');
  assert.equal(table.get(108).startedAt, new Date(2026, 11, 25, 17, 10, 22, 0).getTime());
  assert.equal(table.get(108).command, '/bin/echo ok');
});
