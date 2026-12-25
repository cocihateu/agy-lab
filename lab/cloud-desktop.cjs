'use strict';

// The desktop's single Cloud Code proxy, with state in the Electron user data directory.
const path = require('node:path');
const { startCloudProxy } = require('./cloud-proxy.cjs');
const { disableAicodeRouting } = require('./orchestrator-roles.cjs');
const { applySubagentPolicyToExperiments, extractCatalogueModels, readSubagentPolicy } = require('./subagent-models.cjs');
const { createExternalActivityTracker } = require('./external-activity.cjs');

const externalActivity = createExternalActivityTracker();
globalThis.__agyLabExternalActivity = externalActivity;

let shared;
let activeProxy;
let gemini;
let cachedCatalogue = null;
let skippedByConnection = new Map();
const { getBridge } = require('./companion-bridge.cjs');

function skippedModelLevels(connectionId) {
  return skippedByConnection.get(connectionId);
}

function inventoryPath() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'cloud-request-inventory.json');
}

// Returns the endpoint the main language server should use; starts the proxy once per process.
function nativeRoute() {
  const { app } = require('electron');
  const connections = require('./connections.cjs');
  const { generate } = require('./provider.cjs');
  const { SlotTable, skippedLevels } = require('./native-models.cjs');
  const { SignatureStore } = require('./native-signatures.cjs');
  const { createNativeRoute } = require('./native-route.cjs');
  const { PromptStability } = require('./prompt-stability.cjs');
  const chatgptQuota = require('./chatgpt-quota-desktop.cjs');
  const data = app.getPath('userData');
  const slotTable = new SlotTable(path.join(data, 'native-model-slots.json'));
  const route = createNativeRoute({
    listConnections: connections.listConnections,
    getConnection: connections.resolveConnection,
    generate,
    activity: externalActivity,
    onSiwcGeneration: event => chatgptQuota.recordGeneration(event),
    slotTable,
    signatures: new SignatureStore(path.join(data, 'native-signatures.json')),
    stability: new PromptStability(),
    includeOrchestratorExec: true,
    onCatalogueSkipped(variants) {
      const groups = Map.groupBy(variants, variant => variant.connectionId);
      skippedByConnection = new Map(Array.from(groups, ([id, group]) => [id, skippedLevels(group)]));
    },
  });
  gemini = require('./desktop-gemini.cjs').desktopGemini({
    route, slotTable, listConnections: connections.listConnections, appDataDir: path.join(data, 'gemini', 'agy-lab'),
  });
  return {
    ...route,
    rewriteCatalogue(catalogue) {
      const rewritten = route.rewriteCatalogue(catalogue);
      cachedCatalogue = rewritten;
      return rewritten;
    },
    rewriteExperiments: document =>
      applySubagentPolicyToExperiments(disableAicodeRouting(document), readSubagentPolicy(data)),
    gemini,
  };
}

function availableSubagentModels() {
  const connections = require('./connections.cjs');
  return extractCatalogueModels(cachedCatalogue, connections.listConnections());
}

function geminiModels(planners) {
  return gemini?.models(planners) ?? { models: [], groupedModels: {} };
}

function geminiEnvironment(url) {
  return gemini ? gemini.environment(url) : {};
}

// The proxy in front of `officialEndpoint`, started once per process.
function sharedProxy(officialEndpoint) {
  if (!shared) {
    const pending = (async () => {
      const bridge = await getBridge();
      if (!bridge) {
        return startCloudProxy({
          upstream: officialEndpoint, inventoryFile: inventoryPath(), external: nativeRoute(),
          observeNativeCache: true,
        });
      }
      const network = await require('./companion-desktop.cjs').prepareNetwork(bridge);
      return startCloudProxy({
        upstream: officialEndpoint, inventoryFile: inventoryPath(),
        external: { ...bridge.route, rewriteExperiments: disableAicodeRouting },
        agent: network.createCloudAgent(officialEndpoint),
        observeNativeCache: true,
      });
    })().then(proxy => {
      if (shared === pending) activeProxy = proxy;
      return proxy;
    }, error => {
      if (shared === pending) {
        shared = undefined;
        activeProxy = undefined;
      }
      throw error;
    });
    shared = pending;
  }
  return shared;
}

function resetIdleSockets() {
  activeProxy?.resetIdleSockets();
}

async function cloudEndpoint(officialEndpoint) {
  return (await sharedProxy(officialEndpoint)).url;
}

function closeProxyOnQuit(app) {
  app.once('will-quit', () => {
    if (!shared) return;
    // The host owns the quit sequence. Open spool handles are removed by the OS.
    void shared.then(proxy => proxy.close()).catch(error => {
      const code = /^[A-Z0-9_]{1,32}$/.test(error.code || '') ? error.code : 'INTERNAL_ERROR';
      console.error(`[agy-lab] Could not close the local cloud proxy (${code})`);
    });
  });
}

module.exports = { availableSubagentModels, geminiModels, geminiEnvironment, sharedProxy, cloudEndpoint, inventoryPath, skippedModelLevels, closeProxyOnQuit, resetIdleSockets };
