// Logic-level checks for pure browser-panel helpers. These execute client.js
// in a VM with a stub module loader and a tiny React stand-in; they exercise
// result/address derivation only. They do not render DOM, prove focus or
// layout behavior, or claim any installed-DSH appearance result.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const MARKER = "    return {\n      inject: ['slots', 'locale'],";
// Helpers run in a VM realm, so normalize their plain data before deepEqual.
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadClientInternals() {
  assert.ok(SOURCE.includes(MARKER), 'client.js should keep its module-loader return marker');
  const instrumented = SOURCE.replace(
    MARKER,
    "    globalThis.__pmTest = { stopAddressesOf, restartSuccessStatus, statusLinkUrl, restartButtonState, formatDuration, timeAgo, pluralKey, DICT_ZH, DICT_EN };\n" + MARKER,
  );
  let definition = null;
  const context = {
    URL,
    window: {
      __ModuleLoader__: {
        load(value) {
          definition = value;
        },
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(instrumented, context, { filename: 'client.js' });
  assert.ok(definition && typeof definition.factory === 'function');
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react');
    return { createElement: () => null };
  });
  assert.equal(typeof plugin.apply, 'function');
  return context.__pmTest;
}

function makeT(dictionary) {
  return (key, params = {}) => {
    const template = dictionary[key];
    assert.equal(typeof template, 'string', `dictionary should define ${key}`);
    return template.replace(/\{([a-zA-Z]+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    );
  };
}

test('stopAddressesOf lists the primary address and every additional port on the primary host', () => {
  const { stopAddressesOf } = loadClientInternals();

  assert.deepEqual(
    plain(stopAddressesOf({ url: 'http://localhost:3000', ports: [3000] })),
    ['http://localhost:3000'],
  );
  assert.deepEqual(
    plain(stopAddressesOf({
      url: 'http://localhost:3000',
      ports: [3000, 5174, 5175],
    })),
    ['http://localhost:3000', 'http://localhost:5174', 'http://localhost:5175'],
  );
  assert.deepEqual(
    plain(stopAddressesOf({
      url: 'http://127.0.0.1:8080',
      ports: [8080, 8081, 8081],
    })),
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8081'],
  );
  assert.deepEqual(
    plain(stopAddressesOf({
      url: 'https://localhost:8443',
      ports: [8443, 8444],
    })),
    ['https://localhost:8443', 'https://localhost:8444'],
  );
  assert.deepEqual(
    plain(stopAddressesOf({ url: 'http://localhost:3000', ports: [3000, 3001], extra: true })),
    ['http://localhost:3000', 'http://localhost:3001'],
  );
  assert.deepEqual(plain(stopAddressesOf({ url: 'http://localhost:3000' })), ['http://localhost:3000']);
  assert.deepEqual(
    plain(stopAddressesOf({ url: 'not a url', ports: [4000, 4001] })),
    ['not a url', 'http://localhost:4001'],
  );
  assert.deepEqual(plain(stopAddressesOf({ url: '', ports: [4000] })), []);
  assert.deepEqual(plain(stopAddressesOf({ url: 'http://localhost:3000', ports: [] })), ['http://localhost:3000']);
  assert.deepEqual(plain(stopAddressesOf(null)), []);
});

test('restartSuccessStatus stays successful when the recipe update failed and attaches a visible warning', () => {
  const { restartSuccessStatus } = loadClientInternals();

  const saved = plain(restartSuccessStatus({
    ok: true,
    actualPort: 5174,
    requestedPort: 5174,
    service: { url: 'http://localhost:5174' },
    recipeSaved: true,
  }));
  assert.deepEqual(saved, {
    tone: 'success',
    key: 'status.restarted',
    params: { url: 'http://localhost:5174' },
  });

  const notSaved = plain(restartSuccessStatus({
    ok: true,
    actualPort: 5174,
    requestedPort: 5174,
    service: { url: 'http://localhost:5174' },
    recipeSaved: false,
    recipeSaveWarning: {
      code: 'recipe-store-write-failed',
      message: 'The service started, but the saved launch method and port could not be updated.',
    },
  }));
  assert.deepEqual(notSaved, {
    tone: 'warning',
    key: 'status.restarted',
    params: { url: 'http://localhost:5174' },
    details: [{ key: 'status.restartedNotSaved' }],
  });

  const notSavedNoService = plain(restartSuccessStatus({
    ok: true,
    actualPort: 5175,
    snapshot: { services: [{ url: 'http://localhost:5175', ports: [5175] }] },
    recipeSaveWarning: { code: 'recipe-store-unavailable', message: 'storage missing' },
  }));
  assert.deepEqual(notSavedNoService, {
    tone: 'warning',
    key: 'status.restarted',
    params: { url: 'http://localhost:5175' },
    details: [{ key: 'status.restartedNotSaved' }],
  });

  const notSavedWithoutUrl = plain(restartSuccessStatus({
    ok: true,
    recipeSaveWarning: { code: 'recipe-store-write-failed', message: 'failed' },
  }));
  assert.deepEqual(notSavedWithoutUrl, {
    tone: 'warning',
    key: 'status.restartedNoUrl',
    details: [{ key: 'status.restartedNotSaved' }],
  });

  // A legacy/malformed non-object warning is ignored; recipeSaved alone does
  // not fabricate a warning the controller did not send.
  const noWarning = plain(restartSuccessStatus({
    ok: true,
    actualPort: 5176,
    recipeSaved: false,
    recipeSaveWarning: 'not-an-object',
  }));
  assert.deepEqual(noWarning, {
    tone: 'success',
    key: 'status.restarted',
    params: { url: 'http://localhost:5176' },
  });
});

test('restartSuccessStatus explains a changed port and always names only the observed address', () => {
  const { restartSuccessStatus } = loadClientInternals();

  const fromService = plain(restartSuccessStatus({
    ok: true,
    requestedPort: 55642,
    actualPort: 55643,
    service: { url: 'http://localhost:55643' },
    recipeSaved: true,
  }));
  assert.deepEqual(fromService, {
    tone: 'success',
    key: 'status.restarted',
    params: { url: 'http://localhost:55643' },
    details: [{
      key: 'status.restartedPortChanged',
      params: { port: 55642, url: 'http://localhost:55643' },
    }],
  });

  const fromSnapshot = plain(restartSuccessStatus({
    ok: true,
    requestedPort: 55642,
    actualPort: 55643,
    snapshot: {
      services: [{ url: 'http://127.0.0.1:55643', ports: [55643] }],
    },
  }));
  assert.deepEqual(fromSnapshot, {
    tone: 'success',
    key: 'status.restarted',
    params: { url: 'http://127.0.0.1:55643' },
    details: [{
      key: 'status.restartedPortChanged',
      params: { port: 55642, url: 'http://127.0.0.1:55643' },
    }],
  });

  // The existing actualPort fallback stays the only way to name an address
  // when the controller sends no service/snapshot URL.
  const portOnly = plain(restartSuccessStatus({
    ok: true,
    requestedPort: 55642,
    actualPort: 55643,
  }));
  assert.deepEqual(portOnly, {
    tone: 'success',
    key: 'status.restarted',
    params: { url: 'http://localhost:55643' },
    details: [{
      key: 'status.restartedPortChanged',
      params: { port: 55642, url: 'http://localhost:55643' },
    }],
  });

  // The live port-change flow: the controller selected and reached the new
  // port, so requestedPort === actualPort. The saved start method's port
  // (from the Recently closed entry the user clicked) is what changed.
  const fromSavedPort = plain(restartSuccessStatus({
    ok: true,
    requestedPort: 55643,
    actualPort: 55643,
    service: { url: 'http://localhost:55643' },
    recipeSaved: true,
  }, 55642));
  assert.deepEqual(fromSavedPort, {
    tone: 'success',
    key: 'status.restarted',
    params: { url: 'http://localhost:55643' },
    details: [{
      key: 'status.restartedPortChanged',
      params: { port: 55642, url: 'http://localhost:55643' },
    }],
  });

  // A stale/malformed saved port is ignored; the result's requested target
  // is still a valid fallback signal.
  const badSavedPort = plain(restartSuccessStatus({
    ok: true,
    requestedPort: 55643,
    actualPort: 55644,
    service: { url: 'http://localhost:55644' },
  }, 'not-a-port'));
  assert.deepEqual(badSavedPort.details, [{
    key: 'status.restartedPortChanged',
    params: { port: 55643, url: 'http://localhost:55644' },
  }]);

  const unchanged = plain(restartSuccessStatus({
    ok: true,
    requestedPort: 55642,
    actualPort: 55642,
    service: { url: 'http://localhost:55642' },
  }));
  assert.deepEqual(unchanged, {
    tone: 'success',
    key: 'status.restarted',
    params: { url: 'http://localhost:55642' },
  });

  // Without both observed port numbers there is nothing reliable to compare;
  // never claim the port changed from a guessed value.
  for (const result of [
    { ok: true, requestedPort: 55642, service: { url: 'http://localhost:55643' } },
    { ok: true, actualPort: 55643, service: { url: 'http://localhost:55643' } },
    { ok: true, requestedPort: '55642', actualPort: 55643, service: { url: 'http://localhost:55643' } },
  ]) {
    const status = plain(restartSuccessStatus(result));
    assert.equal(status.details, undefined);
  }
});

test('restartSuccessStatus keeps the changed-port explanation beside a recipe save warning', () => {
  const { restartSuccessStatus } = loadClientInternals();

  const changedWithWarning = plain(restartSuccessStatus({
    ok: true,
    requestedPort: 55642,
    actualPort: 55643,
    service: { url: 'http://localhost:55643' },
    recipeSaved: false,
    recipeSaveWarning: {
      code: 'recipe-store-write-failed',
      message: 'The service started, but the saved start method and port could not be updated.',
    },
  }));
  assert.deepEqual(changedWithWarning, {
    tone: 'warning',
    key: 'status.restarted',
    params: { url: 'http://localhost:55643' },
    details: [
      {
        key: 'status.restartedPortChanged',
        params: { port: 55642, url: 'http://localhost:55643' },
      },
      { key: 'status.restartedNotSaved' },
    ],
  });
});

test('counted English durations, relative times, and ignored counts have singular forms', () => {
  const { formatDuration, timeAgo, pluralKey, DICT_ZH, DICT_EN } = loadClientInternals();
  const en = makeT(plain(DICT_EN));
  const zh = makeT(plain(DICT_ZH));
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const now = 1_700_000_000_000;

  assert.equal(formatDuration(MINUTE, en), '1 minute');
  assert.equal(formatDuration(4 * MINUTE, en), '4 minutes');
  assert.equal(formatDuration(HOUR, en), 'about 1 hour');
  assert.equal(formatDuration(4 * HOUR, en), 'about 4 hours');
  assert.equal(formatDuration(DAY, en), 'about 1 day');
  assert.equal(formatDuration(4 * DAY, en), 'about 4 days');

  assert.equal(timeAgo(now - MINUTE, now, en), '1 minute ago');
  assert.equal(timeAgo(now - 4 * MINUTE, now, en), '4 minutes ago');
  assert.equal(timeAgo(now - HOUR, now, en), '1 hour ago');
  assert.equal(timeAgo(now - 4 * HOUR, now, en), '4 hours ago');
  assert.equal(timeAgo(now - DAY, now, en), '1 day ago');
  assert.equal(timeAgo(now - 4 * DAY, now, en), '4 days ago');

  // Every English counted form, including the seconds form that timeAgo's
  // "just now" threshold currently keeps out of the visible page.
  const counted = [
    ['header.ignored', { count: 1 }, '1 other local program is not shown.', { count: 4 }, '4 other local programs are not shown.'],
    ['duration.minutes', { minutes: 1 }, '1 minute', { minutes: 4 }, '4 minutes'],
    ['duration.hours', { hours: 1 }, 'about 1 hour', { hours: 4 }, 'about 4 hours'],
    ['duration.days', { days: 1 }, 'about 1 day', { days: 4 }, 'about 4 days'],
    ['time.secondsAgo', { count: 1 }, '1 second ago', { count: 4 }, '4 seconds ago'],
    ['time.minutesAgo', { count: 1 }, '1 minute ago', { count: 4 }, '4 minutes ago'],
    ['time.hoursAgo', { count: 1 }, '1 hour ago', { count: 4 }, '4 hours ago'],
    ['time.daysAgo', { count: 1 }, '1 day ago', { count: 4 }, '4 days ago'],
    ['card.extraPorts', { ports: '5174' }, 'Also uses port 5174', { ports: '5174 · 5175' }, 'Also uses ports 5174 · 5175'],
  ];
  for (const [base, oneParams, oneCopy, otherParams, otherCopy] of counted) {
    assert.equal(pluralKey(base, 1), `${base}.one`);
    assert.equal(pluralKey(base, 0), `${base}.other`);
    assert.equal(pluralKey(base, 4), `${base}.other`);
    assert.equal(en(pluralKey(base, 1), oneParams), oneCopy, `${base} singular English copy`);
    assert.equal(en(pluralKey(base, 4), otherParams), otherCopy, `${base} plural English copy`);
  }

  // Chinese copy keeps the same natural wording for both counts.
  assert.equal(formatDuration(MINUTE, zh), '1 分钟');
  assert.equal(formatDuration(DAY, zh), '约 1 天');
  assert.equal(timeAgo(now - HOUR, now, zh), '1 小时前');
  assert.equal(zh(pluralKey('header.ignored', 1), { count: 1 }), '另有 1 个本地程序未显示。');
  assert.equal(zh(pluralKey('card.extraPorts', 1), { ports: '5174' }), '还占用端口：5174');
});


test('statusLinkUrl makes only the actually observed HTTP address clickable after a restart', () => {
  const { statusLinkUrl } = loadClientInternals();
  assert.equal(
    statusLinkUrl({ tone: 'success', key: 'status.restarted', params: { url: 'http://localhost:5174' } }),
    'http://localhost:5174',
  );
  assert.equal(
    statusLinkUrl({
      tone: 'success',
      key: 'status.restarted',
      params: { url: 'http://localhost:5174' },
      details: [{ key: 'status.restartedPortChanged', params: { port: 5173, url: 'http://localhost:5174' } }],
    }),
    'http://localhost:5174',
  );
  assert.equal(
    statusLinkUrl({ tone: 'success', key: 'status.restartedNoUrl' }),
    null,
  );
  assert.equal(
    statusLinkUrl({ tone: 'error', key: 'error.network', params: { url: 'http://localhost:5174' } }),
    null,
    'error text must not invent a link just because params has a url',
  );
  assert.equal(
    statusLinkUrl({ tone: 'success', key: 'status.restarted', params: { url: 'javascript:alert(1)' } }),
    null,
  );
  assert.equal(statusLinkUrl(null), null);
});

test('an unavailable Restart stays focusable and inert while a busy available Restart is natively disabled', () => {
  const { restartButtonState } = loadClientInternals();
  const plain = (value) => JSON.parse(JSON.stringify(value));

  assert.deepEqual(plain(restartButtonState(false, false, 'closed-000000000000000000000001')), {
    disabled: false,
    ariaDisabled: true,
    activatable: false,
  });
  assert.deepEqual(plain(restartButtonState(true, false, 'recipe-1')), {
    disabled: false,
    ariaDisabled: false,
    activatable: true,
  });
  assert.deepEqual(plain(restartButtonState(true, true, 'recipe-1')), {
    disabled: true,
    ariaDisabled: false,
    activatable: false,
  });
  assert.deepEqual(plain(restartButtonState(true, false, null)), {
    disabled: true,
    ariaDisabled: false,
    activatable: false,
  });
});
