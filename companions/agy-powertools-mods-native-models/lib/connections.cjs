'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { pluginDataDir } = require('./paths.cjs');
const { createProfilesStore } = require('./profiles.cjs');
const { acquireFileLock } = require('./file-lock.cjs');
const { DEFAULT_CONTEXT_TOKENS } = require('./engine/native-models.cjs');
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const WIRE_APIS = ['chat', 'responses', 'anthropic', 'gemini'];
const MAX_BYTES = 2 * 1024 * 1024;

function text(value, name, limit = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${name} 无效。`);
  }
  return value.trim();
}
function endpoint(value) {
  const { normalizeBaseUrl } = require('./engine/provider-wire.cjs');
  return normalizeBaseUrl(text(value, '接口地址', 2048));
}
function contextSize(value) {
  if (!Number.isSafeInteger(value) || value < 8000 || value > 10000000) throw new Error('上下文大小需在 8K 到 10M 之间。');
  return value;
}
function efforts(value) {
  if (!Array.isArray(value) || value.some(item => !EFFORTS.includes(item))) throw new Error('推理档位无效。');
  return EFFORTS.filter(item => value.includes(item));
}
function sameEfforts(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  return left.length === right.length && left.every((val, i) => val === right[i]);
}
function envName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) throw new Error('API Key 环境变量名无效。');
  return value;
}
const MAX_OPEN_CACHE = 256;
function createDpapiEncryption(runCrypt) {
  const openCache = new Map();
  function remember(cacheKey, secret) {
    openCache.delete(cacheKey);
    openCache.set(cacheKey, secret);
    while (openCache.size > MAX_OPEN_CACHE) {
      const oldest = openCache.keys().next().value;
      if (oldest === undefined) break;
      openCache.delete(oldest);
    }
  }
  return {
    seal: secret => {
      const value = runCrypt('Protect', Buffer.from(secret).toString('base64'));
      remember(`dpapi-v1:${value}`, secret);
      return { format: 'dpapi-v1', value };
    },
    open: record => {
      if (record?.format !== 'dpapi-v1' || typeof record.value !== 'string' || !record.value) {
        throw new Error('凭据格式不受支持。');
      }
      const cacheKey = `${record.format}:${record.value}`;
      if (openCache.has(cacheKey)) {
        const cached = openCache.get(cacheKey);
        remember(cacheKey, cached);
        return cached;
      }
      const secret = Buffer.from(runCrypt('Unprotect', record.value), 'base64').toString('utf8');
      remember(cacheKey, secret);
      return secret;
    },
  };
}
function defaultEncryption() {
  function crypt(mode, input) {
    if (process.platform !== 'win32') throw new Error('此平台请使用 API Key 环境变量；不会明文保存密钥。');
    const script = "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
      "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
      `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${mode}($bytes,$null,'CurrentUser'))`;
    try {
      return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        input, encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
    } catch { throw new Error('无法访问此用户的 DPAPI 密钥保护；可改用 API Key 环境变量。'); }
  }
  return createDpapiEncryption(crypt);
}
function createConnectionsStore({ dataDir = pluginDataDir(), encryption = defaultEncryption(), env = process.env } = {}) {
  if (!path.isAbsolute(dataDir)) throw new Error('模型数据目录必须是绝对路径。');
  const file = path.join(dataDir, 'connections.json');
  function read() {
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw new Error('连接配置文件无效或过大。');
    let rows;
    try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('连接配置无法读取，请检查备份。'); }
    if (!Array.isArray(rows) || rows.length > 500) throw new Error('连接配置结构无效。');
    const ids = new Set();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('连接记录无效。');
      text(row.id, '连接 ID');
      if (ids.has(row.id)) throw new Error('连接 ID 重复。');
      ids.add(row.id);
      row.baseUrl = endpoint(row.baseUrl);
      row.model = text(row.model, '模型 ID');
      row.label = text(row.label || row.model, '模型名称');
      if (row.contextTokens !== undefined) contextSize(row.contextTokens);
      if (row.effortOverride !== undefined) efforts(row.effortOverride);
      if (row.reasoningEfforts !== undefined) efforts(row.reasoningEfforts);
      if (row.wireApi && !WIRE_APIS.includes(row.wireApi)) throw new Error('接口格式无效。');
      if (row.apiKeyEnv) envName(row.apiKeyEnv);
    }
    return rows;
  }
  function mutate(fn) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const releaseLock = acquireFileLock(path.join(dataDir, 'connections.lock'), '另一个窗口正在保存模型配置，请稍后重试。');
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const rows = read();
      const result = fn(rows);
      if (rows.length > 500) throw new Error('最多保存 500 个模型连接。');
      const contents = JSON.stringify(rows, null, 2) + '\n';
      if (Buffer.byteLength(contents) > MAX_BYTES) throw new Error('连接配置过大。');
      fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
      return result;
    } finally {
      fs.rmSync(temporary, { force: true });
      releaseLock();
    }
  }
  const profiles = createProfilesStore({ dataDir, encryption, env, legacyRecords: read });
  function connectionSource(row) { return row.sourceId ? profiles.record(row.sourceId) : row; }
  function routeRow(row) {
    return {
      id: row.id, model: row.model, label: row.label || row.model, baseUrl: connectionSource(row).baseUrl,
      contextTokens: row.contextTokens || DEFAULT_CONTEXT_TOKENS, wireApi: row.wireApi || 'chat',
      orchestratorOnly: row.orchestratorOnly === true,
      ...(row.effortOverride !== undefined ? { effortOverride: [...row.effortOverride] } : {}),
      ...(row.reasoningEfforts?.length ? { reasoningEfforts: [...row.reasoningEfforts] } : {}),
    };
  }
  function publicRow(row) {
    const { baseUrl, ...result } = routeRow(row);
    const { effortsFor } = require('./engine/reasoning.cjs');
    const source = connectionSource(row);
    return {
      ...result,
      ...(row.sourceId ? { sourceId: row.sourceId } : {}),
      hasKey: Boolean(source.key || source.apiKeyEnv),
      discoveredContextTokens: row.contextTokens || null,
      contextFollowsService: true,
      efforts: effortsFor(routeRow(row)),
      customEfforts: row.effortOverride !== undefined,
      wireApiChoosable: true
    };
  }
  function find(rows, id) {
    const row = rows.find(item => item.id === id);
    if (!row) throw new Error('该模型连接已移除。');
    return row;
  }
  function listConnections() { return read().map(routeRow); }
  function describeConnections() { return read().map(publicRow); }
  function listSources() {
    const result = profiles.list();
    const identity = row => JSON.stringify([row.baseUrl, row.apiKeyEnv || '', row.key || null]);
    const mapping = new Map(result.sources.map(item => { const row = profiles.record(item.id); return [identity(row), row.id]; }));
    if (read().some(row => !row.sourceId && mapping.has(identity(row)))) mutate(rows => {
      for (const row of rows) if (!row.sourceId && mapping.has(identity(row))) {
        row.sourceId = mapping.get(identity(row)); delete row.key; delete row.apiKeyEnv;
      }
    });
    return result;
  }
  function getConnection(id) {
    const row = find(read(), id);
    let apiKey = '';
    const source = connectionSource(row);
    if (source.apiKeyEnv) {
      apiKey = env[source.apiKeyEnv];
      if (!apiKey) throw new Error('所配置的 API Key 环境变量未设置。');
    } else if (source.key) apiKey = encryption.open(source.key);
    return { ...routeRow(row), apiKey };
  }
  function saveDiscoveredModels(input) {
    if (!input || !Array.isArray(input.models) || !input.models.length || input.models.length > 500) throw new Error('请选择要添加的模型。');
    const explicitApiKeyEnv = input.apiKeyEnv ? envName(input.apiKeyEnv) : undefined;
    // Run DPAPI sealing outside the file lock so slow PowerShell calls do not block other writers.
    const sealedInputKey = !explicitApiKeyEnv && input.apiKey ? encryption.seal(text(input.apiKey, 'API Key', 4096)) : undefined;
    return mutate(rows => {
      const source = input.sourceId ? profiles.record(input.sourceId) : input.connectionId ? connectionSource(find(rows, input.connectionId)) : undefined;
      const baseUrl = source?.baseUrl || endpoint(input.baseUrl);
      let key = source?.key, apiKeyEnv = source?.apiKeyEnv;
      if (explicitApiKeyEnv !== undefined) { apiKeyEnv = explicitApiKeyEnv; key = undefined; }
      else if (sealedInputKey !== undefined) { key = sealedInputKey; apiKeyEnv = undefined; }
      const requestedWireApi = input.wireApi;
      if (requestedWireApi !== undefined && !WIRE_APIS.includes(requestedWireApi)) throw new Error('接口格式无效。');
      const effectiveWireApi = requestedWireApi || source?.wireApi || 'chat';
      const saved = [];
      const seen = new Set();
      for (const details of input.models) {
        const model = text(details?.id, '模型 ID');
        if (seen.has(model)) continue;
        seen.add(model);
        let row = rows.find(item =>
          ((input.sourceId && item.sourceId === input.sourceId) || connectionSource(item).baseUrl === baseUrl) &&
          item.model === model
        );
        if (!row) {
          row = { id: randomUUID(), model, baseUrl, label: model, wireApi: effectiveWireApi };
          rows.push(row);
        }
        if (input.sourceId) row.sourceId = input.sourceId;
        if (input.label && input.models.length === 1) row.label = text(input.label, '模型名称');
        if (key !== undefined && !row.sourceId) row.key = key;
        if (apiKeyEnv !== undefined && !row.sourceId) { row.apiKeyEnv = apiKeyEnv; delete row.key; }
        else if (key !== undefined && !row.sourceId) delete row.apiKeyEnv;
        if (details.contextTokens) row.contextTokens = contextSize(details.contextTokens);
        if (details.reasoningEfforts?.length) row.reasoningEfforts = efforts(details.reasoningEfforts);
        saved.push(publicRow(row));
      }
      return saved;
    });
  }
  function syncDiscoveredMetadata({ sourceId, baseUrl, models } = {}) {
    if (!Array.isArray(models) || !models.length) return { updatedCount: 0 };
    const normalizedBase = baseUrl ? endpoint(baseUrl) : (sourceId ? profiles.record(sourceId).baseUrl : '');
    const byModel = new Map();
    for (const details of models) {
      if (details && typeof details.id === 'string' && details.id.trim()) byModel.set(details.id.trim(), details);
    }
    if (!byModel.size) return { updatedCount: 0 };
    const existingRows = read();
    let changed = 0;
    for (const row of existingRows) {
      const matchesSource = (sourceId && row.sourceId === sourceId) || (normalizedBase && connectionSource(row).baseUrl === normalizedBase);
      if (!matchesSource) continue;
      const details = byModel.get(row.model);
      if (!details) continue;
      if (details.contextTokens && contextSize(details.contextTokens) !== row.contextTokens) { changed++; continue; }
      if (details.reasoningEfforts?.length && !sameEfforts(efforts(details.reasoningEfforts), row.reasoningEfforts)) changed++;
    }
    if (!changed) return { updatedCount: 0 };
    return mutate(rows => {
      let updatedCount = 0;
      for (const row of rows) {
        const matchesSource = (sourceId && row.sourceId === sourceId) || (normalizedBase && connectionSource(row).baseUrl === normalizedBase);
        if (!matchesSource) continue;
        const details = byModel.get(row.model);
        if (!details) continue;
        let rowChanged = false;
        if (details.contextTokens) {
          const nextContext = contextSize(details.contextTokens);
          if (row.contextTokens !== nextContext) { row.contextTokens = nextContext; rowChanged = true; }
        }
        if (details.reasoningEfforts?.length) {
          const nextEfforts = efforts(details.reasoningEfforts);
          if (!sameEfforts(nextEfforts, row.reasoningEfforts)) { row.reasoningEfforts = nextEfforts; rowChanged = true; }
        }
        if (rowChanged) updatedCount++;
      }
      return { updatedCount };
    });
  }
  function updateConnection(input) {
    return mutate(rows => {
      const row = find(rows, input?.id);
      if (input.label !== undefined) row.label = text(input.label, '模型名称');
      if (input.contextTokens === null) delete row.contextTokens;
      else if (input.contextTokens !== undefined) row.contextTokens = contextSize(input.contextTokens);
      if (input.effortOverride !== undefined) {
        if (input.effortOverride === null) delete row.effortOverride;
        else row.effortOverride = efforts(input.effortOverride);
      }
      if (input.wireApi !== undefined) {
        if (!WIRE_APIS.includes(input.wireApi)) throw new Error('接口格式无效。');
        row.wireApi = input.wireApi;
      }
      if (input.orchestratorOnly !== undefined) {
        if (typeof input.orchestratorOnly !== 'boolean') throw new Error('模型显示位置无效。');
        row.orchestratorOnly = input.orchestratorOnly;
      }
      return publicRow(row);
    });
  }
  function removeConnection(id) {
    return mutate(rows => { const index = rows.findIndex(item => item.id === id); if (index >= 0) rows.splice(index, 1); return { removed: index >= 0 }; });
  }
  return {
    listConnections, describeConnections, getConnection, resolveConnection: getConnection,
    saveDiscoveredModels, syncDiscoveredMetadata, updateConnection, removeConnection,
    listSources, saveSource: profiles.save, selectSource: profiles.select, getSourceConnection: profiles.resolve,
    describeConfiguration: () => ({ configured: read().length > 0, count: read().length, dataDir })
  };
}
module.exports = { createConnectionsStore, createDpapiEncryption };
