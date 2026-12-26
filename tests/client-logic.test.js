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
    "    globalThis.__pmTest = { stopAddressesOf, restartSuccessStatus };\n" + MARKER,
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
    detailKey: 'status.restartedNotSaved',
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
    detailKey: 'status.restartedNotSaved',
  });

  const notSavedWithoutUrl = plain(restartSuccessStatus({
    ok: true,
    recipeSaveWarning: { code: 'recipe-store-write-failed', message: 'failed' },
  }));
  assert.deepEqual(notSavedWithoutUrl, {
    tone: 'warning',
    key: 'status.restartedNoUrl',
    detailKey: 'status.restartedNotSaved',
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
