'use strict';

// Optional, explicit extension loading. A normal Lab build never imports Powertools.
// No npm package or module is bundled into Lab; all paths point to independently
// installed plugins. This file depends only on the public v1 contract.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const PLUGIN = 'agy-powertools-mods-native-models';
let shared;

function readObject(file) {
  let info;
  try { info = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw Error('Invalid companion configuration file');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid companion configuration');
  return value;
}
function assertEnabled(config, id) {
  if (config?.plugins?.[id]?.enabled === false) throw Error(`Plugin ${id} is disabled. Enable it in Customizations or turn off the Lab companion bridge.`);
}
function moduleFile(root, relative) {
  if (!path.isAbsolute(root) || fs.lstatSync(root).isSymbolicLink() || !fs.statSync(root).isDirectory()) throw Error('Plugin root must be an absolute real directory');
  let file = root;
  for (const component of relative.split('/')) {
    file = path.join(file, component);
    if (fs.lstatSync(file).isSymbolicLink()) throw Error('Linked extension modules are not supported');
  }
  if (!fs.statSync(file).isFile()) throw Error('Extension entrypoint missing');
  return file;
}
function applyInstalledUpdate(powertoolsDir, dataDir) {
  const file = moduleFile(powertoolsDir, 'api/host-update.cjs');
  // Use CommonJS only for the old updater's promotion step. A dynamic import
  // would cache its namespace by URL and keep the old updater alive after swap.
  const key = require.resolve(file);
  try { return require(key).applyPendingHostUpdate({ pluginDir: powertoolsDir, dataDir }); }
  finally { delete require.cache[key]; }
}
async function openBridge({ profileDir, loadModule = url => import(url) }) {
  const config = readObject(path.join(profileDir, 'native-companions.json'));
  if (!config || config.enabled !== true) return null;
  if (config.apiVersion !== 1) throw Error('Native companion bridge requires API version 1');
  const globalConfig = readObject(path.join(profileDir, 'gemini', 'config', 'config.json'));
  assertEnabled(globalConfig, 'agy-powertools');
  assertEnabled(globalConfig, PLUGIN);
  const pluginsDir = path.join(profileDir, 'gemini', 'config', 'plugins');
  for (const key of ['powertoolsDir', 'companionDir']) if (config[key] && !path.isAbsolute(config[key])) throw Error('Plugin directory overrides must be absolute');
  const powertoolsDir = path.resolve(config.powertoolsDir || path.join(pluginsDir, 'agy-powertools'));
  const companionDir = path.resolve(config.companionDir || path.join(pluginsDir, PLUGIN));
  require('./companion-update-recovery.cjs').recoverCompanionUpdate({ pluginDir: powertoolsDir, dataDir: path.join(profileDir, 'powertools') });
  for (const [dir, name] of [[powertoolsDir, 'agy-powertools'], [companionDir, PLUGIN]]) {
    const manifest = readObject(moduleFile(dir, 'plugin.json'));
    if (manifest.name !== name || manifest.disabled === true) throw Error(`Unexpected or disabled plugin: ${name}`);
  }
  const dataDir = config.dataDir || path.join(profileDir, 'gemini', 'agy-lab', 'plugin_data', PLUGIN);
  if (!path.isAbsolute(dataDir)) throw Error('Companion dataDir must be absolute');
  applyInstalledUpdate(powertoolsDir, path.join(profileDir, 'powertools'));
  const publicApi = await loadModule(pathToFileURL(moduleFile(powertoolsDir, 'api/native-providers.mjs')).href);
  const desktop = await loadModule(pathToFileURL(moduleFile(powertoolsDir, 'api/desktop-host.mjs')).href);
  if (publicApi.NATIVE_PROVIDER_API_VERSION !== 1 || typeof desktop.startDesktopHost !== 'function') throw Error('Installed Powertools does not support Native Provider API v1');
  const registry = publicApi.createNativeProviderRegistry();
  try {
    const companion = await publicApi.loadNativeCompanion({ registry, pluginDir: companionDir, dataDir, loadModule });
    const assertActive = () => {
      const current = readObject(path.join(profileDir, 'native-companions.json'));
      if (current?.enabled !== true) throw Error('Native companion bridge is disabled; restart Lab to apply');
      const plugins = readObject(path.join(profileDir, 'gemini', 'config', 'config.json'));
      assertEnabled(plugins, 'agy-powertools'); assertEnabled(plugins, PLUGIN);
    };
    const route = { ...registry.route,
      handle(envelope, response) {
        try { assertActive(); } catch (error) {
          console.error('[native-route]', error.message);
          if (!response.headersSent && !response.writableEnded) {
            response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ error: { code: 503, message: 'Local model route unavailable; review companion configuration.' } }));
          }
          return;
        }
        return registry.route.handle(envelope, response);
      },
      rewriteCatalogue(catalogue) { assertActive(); return registry.route.rewriteCatalogue(catalogue); },
    };
    return { registry, route, companion, desktop, powertoolsDir, companionDir, dataDir, profileDir, assertActive };
  } catch (e) { await registry.close(); throw e; }
}
function getBridge() {
  if (!shared) {
    const pending = openBridge({ profileDir: require('electron').app.getPath('userData') });
    pending.catch(() => { if (shared === pending) shared = undefined; });
    shared = pending;
  }
  return shared;
}
module.exports = { getBridge, openBridge, assertEnabled, applyInstalledUpdate };
