'use strict';
const { createConnectionsStore } = require('./connections.cjs');
const { discoverModels } = require('./engine/model-discovery.cjs');
const { probeChat } = require('./engine/chat-probe.cjs');
const { probeTools } = require('./engine/tool-probe.cjs');

function safeMessage(error) {
  return String(error?.message || '请求失败').replace(/https?:\/\/[^\s）)"'<>]+/g, '[接口地址]').replace(/\b127(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[本机服务]');
}
function createApi({ store = createConnectionsStore(), engines = { discoverModels, probeChat, probeTools } } = {}) {
  let busyProbe = false;
  return async function dispatch(method, route, body = {}) {
    try {
      if (method === 'GET' && route === '/api/connections') return { connections: store.describeConnections() };
      if (method === 'GET' && route === '/api/status') return { ...store.describeConfiguration(), nativeHostRequired: true, version: '0.3.2', apiVersion: 1 };
      if (method === 'GET' && route === '/api/sources') return store.listSources();
      if (method !== 'POST') throw new Error('未知接口。');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求参数无效。');
      if (route === '/api/sources/save') return { source: store.saveSource(body) };
      if (route === '/api/sources/select') { store.selectSource(body.sourceId); return { selectedSourceId: body.sourceId }; }
      if (route === '/api/discover') {
        const connection = body.sourceId
          ? { ...store.getSourceConnection(body.sourceId), ...(body.wireApi ? { wireApi: body.wireApi } : {}) }
          : body.connectionId
            ? store.getConnection(body.connectionId)
            : { baseUrl: body.baseUrl, apiKey: body.apiKey || '', ...(body.wireApi ? { wireApi: body.wireApi } : {}) };
        const models = await engines.discoverModels(connection, AbortSignal.timeout(20000));
        let sourceId = body.sourceId;
        if (sourceId) {
          store.selectSource(sourceId);
        } else if (!body.connectionId) {
          const source = store.saveSource({ baseUrl: body.baseUrl, apiKey: body.apiKey || '', name: body.name, ...(body.wireApi ? { wireApi: body.wireApi } : {}) });
          sourceId = source.id;
        }
        const synced = store.syncDiscoveredMetadata?.({ sourceId, baseUrl: connection.baseUrl, models }) || { updatedCount: 0 };
        return {
          models,
          ...(sourceId ? { sourceId } : {}),
          syncedModels: synced.updatedCount,
          ...(synced.updatedCount ? { restartRequired: true } : {})
        };
      }
      if (route === '/api/save') {
        let sourceId = body.sourceId;
        if (!sourceId && !body.connectionId && body.baseUrl) {
          const source = store.saveSource({ baseUrl: body.baseUrl, apiKey: body.apiKey || '', name: body.name, ...(body.wireApi ? { wireApi: body.wireApi } : {}) });
          sourceId = source.id;
        }
        return { saved: store.saveDiscoveredModels({ ...body, ...(sourceId ? { sourceId } : {}) }), ...(sourceId ? { sourceId } : {}), restartRequired: true };
      }
      if (route === '/api/update') return { connection: store.updateConnection(body), restartRequired: true };
      if (route === '/api/remove') return { ...store.removeConnection(body.id), restartRequired: true };
      if (route === '/api/probe-chat' || route === '/api/probe-tools') {
        if (busyProbe) throw new Error('已有测试正在进行，请等待完成。');
        busyProbe = true;
        try {
          const connection = store.getConnection(body.id);
          const fn = route === '/api/probe-chat' ? engines.probeChat : engines.probeTools;
          const result = await fn(connection, AbortSignal.timeout(120000));
          return { result };
        } finally { busyProbe = false; }
      }
      throw new Error('未知接口。');
    } catch (error) { throw new Error(safeMessage(error)); }
  };
}
module.exports = { createApi, safeMessage };
