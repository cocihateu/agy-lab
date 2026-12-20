'use strict';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { getBridge, assertEnabled } = require('./companion-bridge.cjs');
let networkPromise, runtimePromise, panelWindow, activeRuntime, localConversationService = null;
let installed = false, checkQueued = false;
const HUB_TITLE_SCRIPT = `(()=>{const f=()=>{const cur=String(document.title||'');if(cur==='Antigravity (Lab)'||cur.endsWith(' - Antigravity (Lab)'))return;const base=cur.replace(/(?:^|\\s*-\\s*)(?:AGY Lab Fork|AGY Lab|Agy Lab|Antigravity Lab)$/,'').trim();const next=base?base+' - Antigravity (Lab)':'Antigravity (Lab)';if(next!==cur)document.title=next;};f();if(window.__labCompanionTitle||!document.head)return;window.__labCompanionTitle=true;new MutationObserver(f).observe(document.head,{childList:true,subtree:true,characterData:true});})()`;

function setLocalConversationService(port, csrfToken) {
  const portNum = Number(port);
  const token = typeof csrfToken === 'string' ? csrfToken.trim() : '';
  const valid = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 && Boolean(token) && !/[\r\n\x00-\x1f\x7f]/.test(token);
  localConversationService = valid ? { address: `127.0.0.1:${portNum}`, csrfToken: token } : null;
  if (activeRuntime?.setConversationService) {
    try { activeRuntime.setConversationService(localConversationService || {}); } catch {}
  }
}

function triggerCheck() {
  if (activeRuntime?.check) {
    void Promise.resolve(activeRuntime.check()).catch(() => {});
    return;
  }
  checkQueued = true;
}

function watchHubContents(contents) {
  if (!contents || typeof contents.on !== 'function') return;
  const onLoad = () => {
    let url; try { url = new URL(contents.getURL()); } catch { return; }
    let port; try { port = require('../languageServer').getLsPort(); } catch { return; }
    if (!port || !['http:', 'https:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || url.port !== String(port)) return;
    triggerCheck();
    // A title compatible with Powertools' unchanged Hub detection.
    void Promise.resolve(contents.executeJavaScript(HUB_TITLE_SCRIPT))
      .catch(error => console.warn('[native-companions title]', error.message));
  };
  contents.on('dom-ready', onLoad);
  contents.on('did-finish-load', onLoad);
}

function readInitialSettings() {
  const file = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'settings.json');
  try {
    if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 1024 * 1024) return {};
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.fromEntries(['proxyEnabled', 'proxyUrl', 'proxyBypass', 'proxyForceHttp1', 'language'].filter(key => Object.hasOwn(settings, key)).map(key => [key, settings[key]]));
  } catch { return {}; }
}
async function prepareNetwork(bridge) {
  networkPromise ??= (async () => {
    const { app, session } = require('electron');
    // Ensure the independently launched companion Sidecar uses the same store as
    // the in-process provider and settings window, including an explicit override.
    process.env.AGY_NATIVE_MODELS_DATA_DIR = bridge.dataDir;
    process.env.AGY_POWERTOOLS_DATA_DIR = path.join(bridge.profileDir, 'powertools');
    const api = await import(pathToFileURL(path.join(bridge.powertoolsDir, 'api', 'network.mjs')).href);
    const initialSettings = readInitialSettings();
    const hostDataDir = path.join(bridge.profileDir, 'powertools');
    let network;
    try {
      network = api.prepareHostNetwork({
        apiVersion: 1,
        dataDir: hostDataDir,
        commandLine: app.commandLine,
        initialSettings,
        fallbackOnUnsupportedProxy: true,
      });
    } catch (error) {
      console.warn('[native-companions] Retrying host network without initial proxy settings:', error?.message || error);
      network = api.prepareHostNetwork({
        apiVersion: 1,
        dataDir: hostDataDir,
        commandLine: app.commandLine,
        initialSettings: initialSettings.language ? { language: initialSettings.language } : {},
      });
    }
    await app.whenReady();
    // setProxy applies even when the Electron session already exists. Await it
    // before the language server and native Hub begin using this connection.
    await session.defaultSession.setProxy(network.browserProxy);
    return network;
  })();
  return networkPromise;
}
async function start(bridge) {
  const { app } = require('electron');
  const network = await prepareNetwork(bridge);
  const runtime = await bridge.desktop.startDesktopHost({
    apiVersion: 1, profileDir: bridge.profileDir, sessionDataDir: app.getPath('sessionData'),
    appDataDir: path.join(bridge.profileDir, 'gemini', 'agy-lab'), dataDir: path.join(bridge.profileDir, 'powertools'),
    restart() { setTimeout(() => { app.relaunch({ execPath: process.execPath, args: network.relaunchArguments(process.argv.slice(1)) }); app.quit(); }, 800).unref(); },
    onStatus: message => console.log('[native-companions]', message),
    ...(bridge.desktop.hostCapabilities?.accounts === true && {
      accounts: {
        list: (...args) => require('./google-accounts.cjs').list(...args),
        switchTo: (...args) => require('./google-accounts.cjs').switchTo(...args),
        remove: (...args) => require('./google-accounts.cjs').remove(...args),
        reloadActive: (...args) => require('./google-accounts.cjs').reloadActive(...args),
      },
    }),
  });
  activeRuntime = runtime;
  if (localConversationService) {
    try { runtime.setConversationService?.(localConversationService); } catch {}
  }
  Promise.resolve(runtime.ready).catch(() => {}).finally(() => {
    if (checkQueued && activeRuntime === runtime) {
      checkQueued = false;
      void Promise.resolve(runtime.check?.()).catch(() => {});
    }
  });
  const directory = path.join(bridge.profileDir, 'gemini', 'config');
  let watcher, closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    if (activeRuntime === runtime) {
      activeRuntime = undefined;
      checkQueued = false;
    }
    watcher?.close();
    await runtime.close();
  };
  if (fs.existsSync(directory)) watcher = fs.watch(directory, (_event, name) => {
    if (name && String(name) !== 'config.json') return;
    try { bridge.assertActive(); } catch (error) { console.warn('[native-companions]', error.message); void close(); }
  });
  return { ...runtime, close };
}
async function openPanel() {
  const bridge = await getBridge();
  if (!bridge?.companion.panel) throw Error('Native companion is not enabled or provides no panel');
  if (panelWindow && !panelWindow.isDestroyed()) { panelWindow.show(); panelWindow.focus(); return; }
  const { BrowserWindow } = require('electron');
  panelWindow = new BrowserWindow({
    title: bridge.companion.panel.title || '第三方模型',
    width: 660, height: 740, minWidth: 460, minHeight: 480, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'companion-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  require('../hubWindows').registerAuxWindow(panelWindow);
  if (process.platform === 'win32' || process.platform === 'linux') panelWindow.setMenu(null);
  panelWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  panelWindow.webContents.on('will-navigate', event => event.preventDefault());
  panelWindow.once('closed', () => { panelWindow = undefined; });
  await panelWindow.loadFile(bridge.companion.panel.file);
}
function isBridgeConfigured(userData) {
  try { return JSON.parse(fs.readFileSync(path.join(userData, 'native-companions.json'), 'utf8')).enabled === true; } catch { return false; }
}
function install() {
  if (installed) return; installed = true;
  const { app, ipcMain, webContents } = require('electron');
  // Do not enable debugging for ordinary Lab. Explicit bridge configuration opts in.
  if (!isBridgeConfigured(app.getPath('userData'))) return;
  process.env.AGY_POWERTOOLS_HOST_MODE = 'lab-api-v1';
  app.commandLine.appendSwitch('remote-debugging-port', '0');
  ipcMain.handle('agy-lab:native-companion-request', async (event, method, route, input) => {
    const bridge = await getBridge();
    const allowed = bridge?.companion.panel && pathToFileURL(bridge.companion.panel.file).href;
    if (!panelWindow || event.sender !== panelWindow.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== allowed) throw Error('Only the companion settings window can call this API');
    bridge.assertActive();
    return bridge.companion.panel.request(method, route, input);
  });
  for (const existing of webContents?.getAllWebContents?.() || []) watchHubContents(existing);
  app.on('web-contents-created', (_event, contents) => watchHubContents(contents));
  app.once('ready', () => { runtimePromise = getBridge().then(bridge => bridge && start(bridge)); runtimePromise.catch(error => console.error('[native-companions]', error.message)); });
  app.once('before-quit', () => { void runtimePromise?.then(runtime => runtime?.close()).catch(() => {}); void getBridge().then(bridge => bridge?.registry.close()).catch(() => {}); });
}
module.exports = { install, openPanel, prepareNetwork, isBridgeConfigured, watchHubContents, setLocalConversationService };
