'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function loadCompanionDesktop(t, { lsPort = 54321, startDesktopHost, profileDir, hostCapabilities, accounts } = {}) {
  const dir = profileDir || fs.mkdtempSync(path.join(os.tmpdir(), 'lab-companion-desktop-'));
  if (!profileDir) {
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'native-companions.json'), JSON.stringify({ enabled: true }));
  }

  const app = new EventEmitter();
  app.getPath = name => name === 'sessionData' ? path.join(dir, 'Session Data') : dir;
  app.whenReady = async () => {};
  app.commandLine = { appendSwitch() {} };

  const fakeElectron = {
    app,
    session: { defaultSession: { setProxy: async () => {} } },
    ipcMain: { handle() {} },
    webContents: { getAllWebContents: () => [] },
  };
  const fakeBridge = {
    profileDir: dir,
    powertoolsDir: path.join(dir, 'pt'),
    dataDir: path.join(dir, 'data'),
    registry: { async close() {} },
    companion: {},
    assertActive() {},
    desktop: { startDesktopHost, ...(hostCapabilities !== undefined && { hostCapabilities }) },
  };

  const targetPath = require.resolve('../lab/companion-desktop.cjs');
  const bridgePath = require.resolve('../lab/companion-bridge.cjs');
  const prevModuleLoad = Module._load;
  delete require.cache[targetPath];
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === '../languageServer') return { getLsPort: () => lsPort };
    if (request === './google-accounts.cjs') {
      assert.ok(accounts, 'older runtimes must not load the account manager');
      return accounts;
    }
    if (request === './companion-bridge.cjs') {
      return {
        async getBridge() { return fakeBridge; },
        assertEnabled() {},
      };
    }
    return prevModuleLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = prevModuleLoad;
    delete require.cache[targetPath];
    delete require.cache[bridgePath];
  });

  const mod = require(targetPath);
  // Stub network preparation cleanly without importing external api/network.mjs
  fs.mkdirSync(path.join(fakeBridge.powertoolsDir, 'api'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeBridge.powertoolsDir, 'api', 'network.mjs'),
    `export function prepareHostNetwork() { return { browserProxy: { mode: 'direct' }, relaunchArguments: args => args }; }\n`
  );
  return { mod, app, dir };
}

test('watchHubContents triggers check on dom-ready/did-finish-load and ignores non-matching URLs', async t => {
  let checkCount = 0;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const { mod, app } = loadCompanionDesktop(t, {
    lsPort: 51973,
    startDesktopHost: async () => ({
      ready,
      check() { checkCount += 1; },
      async close() {},
    }),
  });

  mod.install();
  app.emit('ready');
  resolveReady();
  await new Promise(resolve => setTimeout(resolve, 20));

  const nonHub = new EventEmitter();
  nonHub.url = 'https://127.0.0.1:9999/';
  nonHub.getURL = () => nonHub.url;
  nonHub.executed = [];
  nonHub.executeJavaScript = async script => { nonHub.executed.push(script); };
  app.emit('web-contents-created', {}, nonHub);
  nonHub.emit('dom-ready');
  nonHub.emit('did-finish-load');

  nonHub.url = 'https://example.com:51973/';
  nonHub.emit('dom-ready');
  assert.equal(checkCount, 0);
  assert.equal(nonHub.executed.length, 0);

  const hub = new EventEmitter();
  hub.getURL = () => 'https://127.0.0.1:51973/';
  hub.executed = [];
  hub.executeJavaScript = async script => { hub.executed.push(script); };
  app.emit('web-contents-created', {}, hub);

  hub.emit('dom-ready');
  assert.equal(checkCount, 1);
  assert.equal(hub.executed.length, 1);

  hub.emit('did-finish-load');
  assert.equal(checkCount, 2);
  assert.equal(hub.executed.length, 2);

  // H2C loopback URLs (http://127.0.0.1:<port>/ used by Antigravity 2.41+/2.42.0) also trigger wakeups and title rewrite.
  const h2cHub = new EventEmitter();
  h2cHub.getURL = () => 'http://127.0.0.1:51973/';
  h2cHub.executed = [];
  h2cHub.executeJavaScript = async script => { h2cHub.executed.push(script); };
  app.emit('web-contents-created', {}, h2cHub);

  h2cHub.emit('dom-ready');
  assert.equal(checkCount, 3);
  assert.equal(h2cHub.executed.length, 1);

  h2cHub.emit('did-finish-load');
  assert.equal(checkCount, 4);
  assert.equal(h2cHub.executed.length, 2);

  const badScheme = new EventEmitter();
  badScheme.getURL = () => 'ws://127.0.0.1:51973/';
  badScheme.executed = [];
  badScheme.executeJavaScript = async script => { badScheme.executed.push(script); };
  app.emit('web-contents-created', {}, badScheme);
  badScheme.emit('dom-ready');
  assert.equal(checkCount, 4);
  assert.equal(badScheme.executed.length, 0);

  app.emit('before-quit');
});

test('queued dom-ready wakeup runs once runtime.ready settles after delayed startDesktopHost', async t => {
  let checkCount = 0;
  let resolveStart;
  let resolveReady;
  const startGate = new Promise(resolve => { resolveStart = resolve; });
  const ready = new Promise(resolve => { resolveReady = resolve; });

  const { mod, app } = loadCompanionDesktop(t, {
    lsPort: 62266,
    startDesktopHost: async () => {
      await startGate;
      return {
        ready,
        check() { checkCount += 1; },
        async close() {},
      };
    },
  });

  mod.install();
  const hub = new EventEmitter();
  hub.getURL = () => 'https://127.0.0.1:62266/';
  hub.executed = [];
  hub.executeJavaScript = async script => { hub.executed.push(script); };
  app.emit('web-contents-created', {}, hub);

  // Fire dom-ready before 'ready' / before startDesktopHost resolves
  hub.emit('dom-ready');
  assert.equal(checkCount, 0);

  app.emit('ready');
  assert.equal(checkCount, 0);

  resolveStart();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(checkCount, 0);

  resolveReady();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(checkCount, 1);

  app.emit('before-quit');
});

test('injected title compatibility script normalizes AGY Lab Fork, empty, and session titles safely', async t => {
  const { mod, app } = loadCompanionDesktop(t, {
    lsPort: 54050,
    startDesktopHost: async () => ({ ready: Promise.resolve(), check() {}, async close() {} }),
  });

  mod.install();
  app.emit('ready');
  await new Promise(resolve => setTimeout(resolve, 10));

  const scripts = [];
  const hub = new EventEmitter();
  hub.getURL = () => 'https://127.0.0.1:54050/';
  hub.executeJavaScript = async script => { scripts.push(script); };
  mod.watchHubContents(hub);
  hub.emit('dom-ready');
  assert.equal(scripts.length, 1);

  const runWith = (initialTitle, { withHead = true } = {}) => {
    const observers = [];
    const ctx = vm.createContext({
      document: {
        title: initialTitle,
        head: withHead ? {} : null,
      },
      window: {},
      MutationObserver: class {
        constructor(fn) { observers.push(fn); }
        observe() {}
      },
    });
    ctx.window = ctx;
    vm.runInContext(scripts[0], ctx);
    return { ctx, observers };
  };

  assert.equal(runWith('', { withHead: false }).ctx.document.title, 'Antigravity (Lab)');
  assert.equal(runWith('AGY Lab Fork').ctx.document.title, 'Antigravity (Lab)');
  assert.equal(runWith('AGY Lab').ctx.document.title, 'Antigravity (Lab)');
  assert.equal(runWith('Antigravity Lab').ctx.document.title, 'Antigravity (Lab)');
  assert.equal(runWith('Session Alpha').ctx.document.title, 'Session Alpha - Antigravity (Lab)');
  assert.equal(runWith('Session Alpha - AGY Lab Fork').ctx.document.title, 'Session Alpha - Antigravity (Lab)');
  assert.equal(runWith('Session Alpha - Antigravity (Lab)').ctx.document.title, 'Session Alpha - Antigravity (Lab)');

  const live = runWith('AGY Lab Fork');
  assert.equal(live.ctx.document.title, 'Antigravity (Lab)');
  live.ctx.document.title = 'Renamed Thread - AGY Lab Fork';
  live.observers[0]();
  assert.equal(live.ctx.document.title, 'Renamed Thread - Antigravity (Lab)');

  app.emit('before-quit');
});

test('setLocalConversationService buffers before startDesktopHost resolves, forwards live updates, clears safely, and handles older runtimes', async t => {
  const prevPowertoolsDataDir = process.env.AGY_POWERTOOLS_DATA_DIR;
  const prevModelsDataDir = process.env.AGY_NATIVE_MODELS_DATA_DIR;
  t.after(() => {
    if (prevPowertoolsDataDir === undefined) delete process.env.AGY_POWERTOOLS_DATA_DIR;
    else process.env.AGY_POWERTOOLS_DATA_DIR = prevPowertoolsDataDir;
    if (prevModelsDataDir === undefined) delete process.env.AGY_NATIVE_MODELS_DATA_DIR;
    else process.env.AGY_NATIVE_MODELS_DATA_DIR = prevModelsDataDir;
  });

  const forwarded = [];
  let resolveStart;
  const startGate = new Promise(resolve => { resolveStart = resolve; });

  const { mod, app, dir } = loadCompanionDesktop(t, {
    lsPort: 54123,
    startDesktopHost: async () => {
      await startGate;
      return {
        ready: Promise.resolve(),
        check() {},
        setConversationService(cfg) { forwarded.push(cfg); },
        async close() {},
      };
    },
  });

  mod.install();
  // Fire before startDesktopHost resolves (simulates LS reporting HTTP port during startup).
  mod.setLocalConversationService(49551, 'csrf-early');
  assert.deepEqual(forwarded, []);

  app.emit('ready');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(process.env.AGY_POWERTOOLS_DATA_DIR, path.join(dir, 'powertools'));
  assert.equal(process.env.AGY_NATIVE_MODELS_DATA_DIR, path.join(dir, 'data'));

  resolveStart();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(forwarded, [{ address: '127.0.0.1:49551', csrfToken: 'csrf-early' }]);

  mod.setLocalConversationService(49552, 'csrf-restarted');
  mod.setLocalConversationService(0, '');
  mod.setLocalConversationService(99999, 'bad-port');
  mod.setLocalConversationService(49553, 'bad\r\ntoken');
  assert.deepEqual(forwarded, [
    { address: '127.0.0.1:49551', csrfToken: 'csrf-early' },
    { address: '127.0.0.1:49552', csrfToken: 'csrf-restarted' },
    {},
    {},
    {},
  ]);

  app.emit('before-quit');
  await new Promise(resolve => setTimeout(resolve, 20));

  // Older Powertools runtime without setConversationService does not throw.
  const older = loadCompanionDesktop(t, {
    lsPort: 54124,
    startDesktopHost: async () => ({ ready: Promise.resolve(), check() {}, async close() {} }),
  });
  older.mod.install();
  older.app.emit('ready');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.doesNotThrow(() => older.mod.setLocalConversationService(49554, 'csrf-old'));
  older.app.emit('before-quit');
});


test('account-capable desktop hosts receive only the supported account adapters and forward results and errors', async t => {
  const calls = [];
  const result = { supported: true, accounts: [{ email: 'saved@example.test', current: true }] };
  const failure = new Error('account action failed');
  const accounts = Object.fromEntries(['list', 'switchTo', 'remove', 'reloadActive'].map(method => [method, async (...args) => {
    calls.push([method, ...args]);
    if (args[0] === 'failure') throw failure;
    return result;
  }]));
  let options;
  const started = Promise.withResolvers();
  const { mod, app } = loadCompanionDesktop(t, {
    hostCapabilities: { accounts: true }, accounts,
    startDesktopHost: async input => {
      options = input;
      started.resolve();
      return { ready: Promise.resolve(), async close() {} };
    },
  });
  mod.install();
  app.emit('ready');
  await started.promise;
  assert.deepEqual(Object.keys(options.accounts), ['list', 'switchTo', 'remove', 'reloadActive']);
  assert.equal(await options.accounts.list(), result);
  assert.equal(await options.accounts.switchTo('saved@example.test'), result);
  assert.equal(await options.accounts.remove('saved@example.test'), result);
  assert.equal(await options.accounts.reloadActive(), result);
  assert.equal(await options.accounts.reloadActive('saved@example.test'), result);
  await assert.rejects(options.accounts.reloadActive('failure'), error => error === failure);
  assert.deepEqual(calls, [
    ['list'], ['switchTo', 'saved@example.test'], ['remove', 'saved@example.test'],
    ['reloadActive'], ['reloadActive', 'saved@example.test'], ['reloadActive', 'failure'],
  ]);
  app.emit('before-quit');
});

test('desktop hosts without the explicit accounts capability omit account adapters', async t => {
  for (const hostCapabilities of [undefined, null, {}, { accounts: false }, { accounts: 'true' }]) {
    await t.test(JSON.stringify(hostCapabilities) || 'older runtime', async t => {
      let options;
      const started = Promise.withResolvers();
      const { mod, app } = loadCompanionDesktop(t, {
        hostCapabilities,
        startDesktopHost: async input => {
          options = input;
          started.resolve();
          return { ready: Promise.resolve(), async close() {} };
        },
      });
      mod.install();
      app.emit('ready');
      await started.promise;
      assert.equal(Object.hasOwn(options, 'accounts'), false);
      app.emit('before-quit');
    });
  }
});
