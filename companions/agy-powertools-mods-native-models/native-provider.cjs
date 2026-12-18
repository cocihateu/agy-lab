'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createConnectionsStore } = require('./lib/connections.cjs');
const { createNativeRoute } = require('./lib/engine/native-route.cjs');
const { SlotTable } = require('./lib/engine/native-models.cjs');
const { SignatureStore } = require('./lib/engine/native-signatures.cjs');
const { PromptStability } = require('./lib/engine/prompt-stability.cjs');
const { generate } = require('./lib/engine/provider.cjs');
const { createApi } = require('./lib/api.cjs');

function activate(api) {
  if (api.apiVersion !== 1 || api.protocol !== 'gemini-cloud-code-json-v1') throw Error('Powertools Native Provider API v1 required');
  fs.mkdirSync(api.dataDir, { recursive: true, mode: 0o700 });
  const store = createConnectionsStore({ dataDir: api.dataDir });
  const route = createNativeRoute({
    listConnections: store.listConnections, getConnection: store.getConnection, generate,
    slotTable: new SlotTable(path.join(api.dataDir, 'native-model-slots.json')),
    signatures: new SignatureStore(path.join(api.dataDir, 'native-signatures.json')),
    stability: new PromptStability(path.join(api.dataDir, 'native-tool-catalog.json')),
    includeOrchestratorExec: true,
  });
  api.registerNativeModelProvider({ extendCatalogue: route.rewriteCatalogue, generate: route.handle });
  api.registerSettingsPanel({
    title: '第三方模型', entrypoint: 'sidecars/native_models/ui.html',
    request: createApi({ store }),
  });
}
module.exports = { activate };
