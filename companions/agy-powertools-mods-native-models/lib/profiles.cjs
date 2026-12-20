'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { normalizeBaseUrl } = require('./engine/provider-wire.cjs');
const { acquireFileLock } = require('./file-lock.cjs');

const WIRE_APIS = ['chat', 'responses', 'anthropic', 'gemini'];
const LEGACY_PLACEHOLDER_RE = /^(?:已保存服务|模型服务)\s+\d+$/;

function defaultServiceName(baseUrl) {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return String(baseUrl || '').trim();
  }
}

function cleanName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) {
    throw Error('连接名称无效。');
  }
  return value.trim();
}

function fingerprint(row) {
  return createHash('sha256').update(JSON.stringify([row.baseUrl, row.apiKeyEnv || '', row.key || null])).digest('hex');
}

function createProfilesStore({ dataDir, encryption, env, legacyRecords = () => [] }) {
  const file = path.join(dataDir, 'profiles.json');
  function read() {
    let stat;
    try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return { version: 1, selectedId: '', profiles: [] }; throw e; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw Error('服务连接文件无效。');
    let value;
    try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw Error('服务连接配置无法读取，请检查备份。'); }
    if (value.version !== 1 || !Array.isArray(value.profiles) || value.profiles.length > 500) throw Error('服务连接格式无效。');
    const seen = new Set();
    for (const item of value.profiles) {
      if (typeof item.id !== 'string' || !item.id || seen.has(item.id)) throw Error('服务连接 ID 无效。');
      seen.add(item.id);
      cleanName(item.name);
      normalizeBaseUrl(item.baseUrl);
      if (item.wireApi !== undefined && !WIRE_APIS.includes(item.wireApi)) throw Error('接口格式无效。');
    }
    return value;
  }
  function mutate(action) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const releaseLock = acquireFileLock(file + '.lock', '另一个窗口正在保存连接，请稍后重试。');
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const state = read();
      const result = action(state);
      const serialized = JSON.stringify(state, null, 2) + '\n';
      if (state.profiles.length > 500 || Buffer.byteLength(serialized) > 2 * 1024 * 1024) throw Error('保存的服务连接过多。');
      fs.writeFileSync(temporary, serialized, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
      return result;
    } finally {
      fs.rmSync(temporary, { force: true });
      releaseLock();
    }
  }
  function ensureLegacy() {
    const legacy = legacyRecords().filter(row => !row.sourceId);
    const state = read();
    const known = new Set(state.profiles.flatMap(row => [row.importFingerprint, fingerprint(row)].filter(Boolean)));
    const missing = legacy.filter(row => !known.has(fingerprint(row)));
    if (!missing.length) return state;
    return mutate(current => {
      const existing = new Set(current.profiles.flatMap(row => [row.importFingerprint, fingerprint(row)].filter(Boolean)));
      for (const row of missing) {
        const signature = fingerprint(row);
        if (existing.has(signature)) continue;
        existing.add(signature);
        const record = {
          id: randomUUID(),
          name: defaultServiceName(row.baseUrl),
          baseUrl: row.baseUrl,
          importFingerprint: signature,
          ...(row.wireApi && WIRE_APIS.includes(row.wireApi) ? { wireApi: row.wireApi } : {}),
          ...(row.key ? { key: row.key } : {}),
          ...(row.apiKeyEnv ? { apiKeyEnv: row.apiKeyEnv } : {})
        };
        current.profiles.push(record);
        current.selectedId ||= record.id;
      }
      return current;
    });
  }
  function publicRow(row) {
    const displayName = LEGACY_PLACEHOLDER_RE.test(row.name) ? defaultServiceName(row.baseUrl) : row.name;
    return {
      id: row.id, name: displayName, baseUrl: row.baseUrl, hasKey: Boolean(row.key || row.apiKeyEnv),
      ...(row.wireApi ? { wireApi: row.wireApi } : {}),
    };
  }
  function list() {
    const state = ensureLegacy();
    return { sources: state.profiles.map(publicRow), selectedSourceId: state.selectedId };
  }
  function record(id) {
    const found = ensureLegacy().profiles.find(row => row.id === id);
    if (!found) throw Error('该服务连接已不存在。');
    return found;
  }
  function resolve(id) {
    const row = record(id);
    let apiKey = '';
    if (row.apiKeyEnv) {
      apiKey = env[row.apiKeyEnv];
      if (!apiKey) throw Error('所配置的 API Key 环境变量未设置。');
    } else if (row.key) apiKey = encryption.open(row.key);
    return { baseUrl: row.baseUrl, apiKey, ...(row.wireApi ? { wireApi: row.wireApi } : {}) };
  }
  function save(input) {
    ensureLegacy();
    let explicitApiKeyEnv;
    let sealedInputKey;
    if (input.apiKeyEnv) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(input.apiKeyEnv)) throw Error('API Key 环境变量名无效。');
      explicitApiKeyEnv = input.apiKeyEnv;
    } else if (input.apiKey) {
      if (typeof input.apiKey !== 'string' || input.apiKey.length > 4096 || /[\x00-\x1f\x7f]/.test(input.apiKey)) {
        throw Error('API Key 无效。');
      }
      // Run DPAPI sealing outside the file lock so slow PowerShell calls do not block other writers.
      sealedInputKey = encryption.seal(input.apiKey.trim());
    }
    return mutate(state => {
      let row = input.sourceId ? state.profiles.find(x => x.id === input.sourceId) : undefined;
      if (input.sourceId && !row) throw Error('该服务连接已不存在。');
      const baseUrl = normalizeBaseUrl(String(input.baseUrl || row?.baseUrl || '').trim());
      if (row && row.baseUrl !== baseUrl) throw Error('更换接口地址请添加新连接，以免将旧凭据发送给新服务。');
      const explicitName = typeof input.name === 'string' && input.name.trim() ? cleanName(input.name) : '';
      if (!row) {
        row = { id: randomUUID(), name: explicitName || defaultServiceName(baseUrl), baseUrl };
        state.profiles.push(row);
      } else if (explicitName) {
        row.name = explicitName;
      } else if (input.name === '') {
        row.name = defaultServiceName(baseUrl);
      }
      if (input.wireApi !== undefined && input.wireApi !== '') {
        if (!WIRE_APIS.includes(input.wireApi)) throw Error('接口格式无效。');
        row.wireApi = input.wireApi;
      }
      if (explicitApiKeyEnv !== undefined) {
        row.apiKeyEnv = explicitApiKeyEnv;
        delete row.key;
      } else if (sealedInputKey !== undefined) {
        row.key = sealedInputKey;
        delete row.apiKeyEnv;
      }
      // An empty password field means retain the saved credential, not erase it.
      if (input.clearKey === true) {
        delete row.key;
        delete row.apiKeyEnv;
      }
      state.selectedId = row.id;
      return publicRow(row);
    });
  }
  function select(id) {
    record(id);
    mutate(state => { state.selectedId = id; });
  }
  return { list, record, resolve, save, select };
}

module.exports = { createProfilesStore, defaultServiceName };
