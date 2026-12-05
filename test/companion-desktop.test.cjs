'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function loadCompanionDesktop(t, { lsPort = 54321, startDesktopHost, profileDir } = {}) {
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
    desktop: { startDesktopHost },
  };

  const targetPath = require.resolve('../lab/companion-desktop.cjs');
  const bridgePath = require.resolve('../lab/companion-bridge.cjs');
  const prevModuleLoad = Module._load;
  delete require.cache[targetPath];
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === '../languageServer') return { getLsPort: () => lsPort };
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
