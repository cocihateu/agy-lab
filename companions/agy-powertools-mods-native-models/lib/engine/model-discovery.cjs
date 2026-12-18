// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

const { proxyFetch } = require('./proxy-transport.cjs');
const { normalizeBaseUrl, clientHeaders } = require('./provider-wire.cjs');
const { contextTokensOf } = require('./native-models.cjs');

const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function normalizeReasoningEfforts(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(item => REASONING_EFFORTS.includes(item)))];
}

// Services name the context size differently: ChatGPT and OpenAI use `context_window`,
// OpenRouter `context_length`, LM Studio `max_context_length`, Gemini `input_token_limit`.
function reportedContext(model) {
  const raw =
    model.context_window ??
    model.context_length ??
    model.max_context_length ??
    model.input_token_limit ??
    model.max_input_tokens;
  const contextTokens = contextTokensOf(raw);
  return contextTokens ? { contextTokens } : {};
}

async function discoverModels({ baseUrl, apiKey, authType }, signal) {
  const url = normalizeBaseUrl(baseUrl.trim()) + '/models';
  const headers = { accept: 'application/json', ...clientHeaders({ baseUrl, authType }) };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const response = await proxyFetch(url, { headers, signal, redirect: 'error' });
  if (!response.ok) throw new Error(`获取模型失败：服务返回 HTTP ${response.status}`);
  const result = await response.json();
  if (!Array.isArray(result.data)) throw new Error('服务返回的模型列表格式不受支持。');
  const models = new Map();
  for (const model of result.data) {
    if (typeof model?.id !== 'string' || !model.id.trim() || models.has(model.id)) continue;
    const reasoningEfforts = normalizeReasoningEfforts(
      model.supported_reasoning_efforts ?? model.reasoning_efforts,
    );
    models.set(model.id, { id: model.id, ...(reasoningEfforts.length ? { reasoningEfforts } : {}), ...reportedContext(model) });
  }
  return [...models.values()].sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));
}

module.exports = { REASONING_EFFORTS, discoverModels, normalizeReasoningEfforts, reportedContext };
