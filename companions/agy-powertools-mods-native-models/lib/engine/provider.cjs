// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

const { randomUUID } = require('node:crypto');
const { usesResponses, isOfficialOpenAI } = require('./reasoning.cjs');

const { normalizeBaseUrl, messagesFor, toolsFor, sseData, responseChunk, httpError, postStream, clientHeaders, isUnsupportedForcedToolChoiceError, withoutForcedToolChoice } = require('./provider-wire.cjs');
const { consumeProviderStream, withProviderDetails } = require('./model-provider-error.cjs');
const { generateResponses } = require('./responses.cjs');
const { usageTracker } = require('./provider-usage.cjs');

// `cache.systemUpdate` states, after the history, what changed in the stable system prompt
// and tool list; a user message is the one role every provider accepts there.
function requestFor(connection, request, reasoningEffort, cache = {}) {
  if (!connection?.model || typeof connection.model !== 'string') throw new Error('A model name is required');
  const messages = messagesFor(request, cache.historyUpdates);
  if (cache.systemUpdate) messages.push({ role: 'user', content: cache.systemUpdate });
  // Without `include_usage` most providers stream no token counts at all.
  const payload = {
    model: connection.model, messages, stream: true, stream_options: { include_usage: true },
  };
  // Compatible providers may reject parameters they do not know, so only OpenAI gets the key.
  if (cache.key && isOfficialOpenAI(connection)) payload.prompt_cache_key = cache.key;
  const config = request.generationConfig || {};
  if (config.temperature != null) payload.temperature = config.temperature;
  if (config.topP != null) payload.top_p = config.topP;
  if (config.maxOutputTokens != null) {
    // OpenAI's reasoning models reject the older name, which other services still expect.
    payload[isOfficialOpenAI(connection) ? 'max_completion_tokens' : 'max_tokens'] = config.maxOutputTokens;
  }
  if (config.stopSequences?.length) payload.stop = config.stopSequences;
  if (config.responseMimeType && config.responseMimeType !== 'text/plain') {
    throw new Error('The selected provider does not support this response format');
  }

  let tools = toolsFor(request);
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.allowedFunctionNames?.length) {
    tools = tools.filter((tool) => calling.allowedFunctionNames.includes(tool.function.name));
    if (!tools.length) throw new Error('No requested tool is available for this model');
  }
  if (reasoningEffort !== undefined) payload.reasoning_effort = reasoningEffort;
  if (tools.length) {
    payload.tools = tools;
    // Luna's Chat Completions API accepts function tools only with reasoning disabled.
    if (connection.model === 'gpt-6-luna' && reasoningEffort === undefined) {
      payload.reasoning_effort = 'none';
    }
  }
  if (calling?.mode === 'ANY') payload.tool_choice = 'required';
  else if (calling?.mode === 'NONE') payload.tool_choice = 'none';
  else if (calling?.mode && calling.mode !== 'AUTO') {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }
  return payload;
}

function finishReasonFor(reason) {
  if (reason === 'stop' || reason === 'tool_calls') return 'STOP';
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  throw new Error(`Unsupported model finish reason: ${reason}`);
}

function toolParts(calls) {
  return [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => {
    if (!call.name) throw new Error('The model returned a tool call without a name');
    let args;
    try {
      args = JSON.parse(call.arguments || '{}');
    } catch {
      throw new Error(`The model returned invalid arguments for tool ${call.name}`);
    }
    if (!args || Array.isArray(args) || typeof args !== 'object') {
      throw new Error(`The model returned non-object arguments for tool ${call.name}`);
    }
    return { functionCall: { id: call.id || `call_${randomUUID()}`, name: call.name, args } };
  });
}

async function generate(options) {
  const { connection, request, signal, onChunk, onPost, onUsage, reasoningEffort, cache } = options;
  if (usesResponses(connection, request, reasoningEffort)) {
    return generateResponses(options);
  }
  const url = normalizeBaseUrl(connection?.baseUrl) + '/chat/completions';
  const payload = requestFor(connection, request, reasoningEffort, cache);
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream', ...clientHeaders(connection, cache?.session) };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  let emitted = false;
  let lastStatus = 0;
  async function attempt(bodyPayload, handleChunk) {
    const response = await postStream(url, {
      method: 'POST', headers, body: JSON.stringify(bodyPayload), signal, redirect: 'error',
    }, { onPost });
    lastStatus = response.status;
    if (!response.ok) throw await httpError(response, connection.apiKey);
    try {
      return await consumeProviderStream(response, signal, connection.apiKey,
        () => readCompletions(response, handleChunk, onUsage, connection.apiKey));
    } catch (error) {
      await Promise.resolve().then(() => response.body?.cancel?.()).catch(() => {});
      throw error;
    }
  }
  try {
    return await attempt(payload, chunk => {
      emitted = true;
      return onChunk(chunk);
    });
  } catch (error) {
    const fallback = !emitted && !signal?.aborted && isUnsupportedForcedToolChoiceError(lastStatus, error)
      ? withoutForcedToolChoice(payload) : null;
    if (!fallback) throw error;
    return await attempt(fallback, onChunk);
  }
}

async function readCompletions(response, onChunk, onUsage, apiKey) {
  const calls = new Map();
  const observeUsage = usageTracker(onUsage);
  let finished = false;
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') break;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error('The model provider returned invalid stream data');
    }
    const usage = observeUsage(event.usage);
    if (event.error) {
      throw withProviderDetails(new Error('The model provider reported a stream error'), response, event, apiKey);
    }
    const choice = event.choices?.find((item) => item.index === 0 || item.index == null);
    if (choice) {
      const delta = choice.delta || {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        await onChunk(responseChunk([{ text: reasoning, thought: true }]));
      }
      if (typeof delta.content === 'string' && delta.content) {
        await onChunk(responseChunk([{ text: delta.content }]));
      }
      if (typeof delta.refusal === 'string' && delta.refusal) {
        await onChunk(responseChunk([{ text: delta.refusal }]));
      }
      for (const fragment of delta.tool_calls || []) {
        if (!Number.isInteger(fragment.index) || fragment.index < 0) {
          throw new Error('The model returned a tool call without an index');
        }
        const call = calls.get(fragment.index) || { id: '', name: '', arguments: '' };
        if (fragment.id) call.id += fragment.id;
        if (fragment.function?.name) call.name += fragment.function.name;
        if (fragment.function?.arguments) call.arguments += fragment.function.arguments;
        calls.set(fragment.index, call);
      }
      if (choice.finish_reason) {
        if (finished) throw new Error('The model returned multiple finish events');
        if (choice.finish_reason === 'tool_calls' && !calls.size) {
          throw new Error('The model reported tool calls without returning any');
        }
        const finishReason = finishReasonFor(choice.finish_reason);
        const parts = finishReason === 'STOP' ? toolParts(calls) : [];
        await onChunk(responseChunk(parts, finishReason));
        finished = true;
      }
    }
    if (usage) await onChunk({ usageMetadata: usage.metadata });
  }
  if (!finished) throw new Error('The model stream ended before a finish event');
  return {};
}

module.exports = { generate, normalizeBaseUrl, requestFor };
