// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { wireBody } = require('./wire-cache-observer.cjs');
const {
  normalizeBaseUrl,
  toolsFor,
  responseFrames,
  responseChunk,
  responseMetadataTracker,
  requestProviderStream,
  clientHeaders,
  generationSession,
  baseMimeType,
  isTextInlineMime,
  textAttachment,
  isUnsupportedForcedToolChoiceError,
  withoutForcedToolChoice,
} = require('./provider-wire.cjs');
const { isClaudeAdaptiveModel } = require('./reasoning.cjs');
const { emptyModelOutputError, isTransientStreamProviderError, withProviderDetails } = require('./model-provider-error.cjs');
const { usageTracker } = require('./provider-usage.cjs');

const SIGNATURE_PREFIX = 'agy-anthropic-thinking-v1:';
const ANTHROPIC_ORIGIN = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const CACHE_CONTROL = Object.freeze({ type: 'ephemeral' });
const TOOL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const BUDGET_TOKENS = Object.freeze({
  minimal: 1024, low: 4096, medium: 10240, high: 24576, xhigh: 32768, max: 49152,
});

function normalizedModel(model) {
  return String(model || '').toLowerCase().split('/').pop();
}

function defaultMaxTokens(model) {
  const name = normalizedModel(model);
  if (/^claude-3[-.]5(?:[-.]|$)/.test(name)) return 8192;
  if (/^claude-3(?:[-.]0)?-(?:opus|sonnet|haiku)(?:[-.]|$)/.test(name)) return 4096;
  return 16384;
}

function isClaude46(model) {
  const name = normalizedModel(model);
  return /^claude-(?:opus|sonnet|haiku)-4[.-]6(?:[-.]|$)/.test(name) ||
    /^claude-4[.-]6[.-](?:opus|sonnet|haiku)(?:[-.]|$)/.test(name);
}

function sanitizeToolId(id) {
  const raw = typeof id === 'string' ? id : '';
  if (TOOL_ID_PATTERN.test(raw)) return raw;
  return 'toolu_' + createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

function addRollingCacheControl(payload) {
  if (payload.tools?.length) payload.tools.at(-1).cache_control = CACHE_CONTROL;
  if (Array.isArray(payload.system) && payload.system.length) payload.system.at(-1).cache_control = CACHE_CONTROL;
  let userTurns = 0;
  for (let index = payload.messages.length - 1; index >= 0 && userTurns < 2; index--) {
    const message = payload.messages[index];
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    userTurns++;
    for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex--) {
      const block = message.content[blockIndex];
      if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
      block.cache_control = CACHE_CONTROL;
      break;
    }
  }
}

function anthropicBaseUrl(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);
  const { pathname } = new URL(normalized);
  return /\/v1$/i.test(pathname) ? normalized : `${normalized}/v1`;
}

function anthropicUrl(baseUrl) {
  return `${anthropicBaseUrl(baseUrl)}/messages`;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSignedThinkingBlock(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.type === 'thinking') {
    return typeof block.thinking === 'string' && typeof block.signature === 'string' && block.signature.length > 0;
  }
  if (block.type === 'redacted_thinking') {
    return typeof block.data === 'string' && block.data.length > 0;
  }
  return false;
}

function signatureFor(blocks, callId) {
  const signed = (blocks || []).filter(isSignedThinkingBlock);
  const id = typeof callId === 'string' && callId ? callId : undefined;
  if (!signed.length && !id) return undefined;
  return Buffer.from(SIGNATURE_PREFIX + JSON.stringify({ blocks: signed, ...(id ? { callId: id } : {}) })).toString('base64');
}

function signatureFrom(signature) {
  if (!signature || typeof signature !== 'string') return undefined;
  let decoded;
  try {
    decoded = Buffer.from(signature, 'base64').toString('utf8');
  } catch {
    return undefined;
  }
  if (!decoded.startsWith(SIGNATURE_PREFIX)) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(decoded.slice(SIGNATURE_PREFIX.length));
  } catch {
    throw new Error('The conversation contains invalid Anthropic thinking signature');
  }
  if (Array.isArray(parsed)) {
    if (!parsed.length || !parsed.every(isSignedThinkingBlock)) {
      throw new Error('The conversation contains invalid Anthropic thinking signature');
    }
    return { blocks: parsed, callId: undefined };
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.blocks) || !parsed.blocks.every(isSignedThinkingBlock)) {
    throw new Error('The conversation contains invalid Anthropic thinking signature');
  }
  if (parsed.callId !== undefined && (typeof parsed.callId !== 'string' || !parsed.callId)) {
    throw new Error('The conversation contains invalid Anthropic thinking signature');
  }
  if (!parsed.blocks.length && !parsed.callId) {
    throw new Error('The conversation contains invalid Anthropic thinking signature');
  }
  return { blocks: parsed.blocks, callId: parsed.callId };
}

function isGeminiModel(model) {
  return typeof model === 'string' && /(?:^|[/:-])gemini(?:[/:-]|\d|$)/i.test(model);
}

// Gemini requires thought_signature on every functionCall in the current active user turn,
// while anycc's anthropic-genai-bridge rejects foreign or placeholder signatures. Sealing
// the last unsigned tool loop with a synthetic assistant/user boundary moves those foreign
// calls into past turns while keeping subsequent bridge-signed calls intact.
function sealUnsignedGeminiToolTurns(messages) {
  let lastRealUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && Array.isArray(m.content) && m.content.length > 0 &&
        m.content.every((b) => b.type !== 'tool_result')) {
      lastRealUserIndex = i;
      break;
    }
  }
  let lastUnsignedToolIndex = -1;
  for (let i = messages.length - 1; i > lastRealUserIndex; i--) {
    const m = messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const hasToolUse = m.content.some((b) => b.type === 'tool_use');
    const hasSignature = m.content.some((b) =>
      (b.type === 'thinking' && typeof b.signature === 'string' && b.signature.length > 0) ||
      (b.type === 'redacted_thinking' && typeof b.data === 'string' && b.data.length > 0));
    if (hasToolUse && !hasSignature) {
      lastUnsignedToolIndex = i;
      break;
    }
  }
  if (lastUnsignedToolIndex < 0) return messages;
  const k = lastUnsignedToolIndex + 1;
  if (k >= messages.length || messages[k].role !== 'user' || !Array.isArray(messages[k].content)) return messages;
  const toolResults = messages[k].content.filter((b) => b.type === 'tool_result');
  if (!toolResults.length) return messages;
  const trailingUser = messages[k].content.filter((b) => b.type !== 'tool_result');
  return [
    ...messages.slice(0, k),
    { role: 'user', content: toolResults },
    { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] },
    { role: 'user', content: trailingUser.length ? trailingUser : [{ type: 'text', text: 'Proceed according to the tool results above.' }] },
    ...messages.slice(k + 1),
  ];
}

function anthropicBlocks(parts) {
  const blocks = [];
  for (const part of parts) {
    if (typeof part.text === 'string') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
      continue;
    }
    const { data, mimeType, displayName } = part.inlineData ?? {};
    if (typeof data !== 'string') {
      throw new Error('The selected provider does not support this message attachment');
    }
    const mime = baseMimeType(mimeType);
    if (RASTER_IMAGE_MIMES.has(mime)) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mime, data },
      });
      continue;
    }
    if (isTextInlineMime(mime)) {
      const text = textAttachment(data, mimeType);
      const label = displayName ? `${displayName} (${mime})` : mime;
      blocks.push({ type: 'text', text: `[${label}]\n${text}` });
      continue;
    }
    throw new Error('The selected provider does not support this message attachment');
  }
  return blocks;
}

function systemTextFor(request) {
  const parts = request.systemInstruction?.parts;
  if (!parts?.length) return undefined;
  const text = [];
  for (const part of parts) {
    if (typeof part.text !== 'string') throw new Error('System instructions must contain text');
    if (part.text) text.push(part.text);
  }
  const combined = text.join('');
  return combined || undefined;
}

function messagesForAnthropic(request, historyUpdates = [], systemUpdate, { sealUnsignedGeminiTurns = false } = {}) {
  const messages = [];
  const pendingCalls = [];
  const pendingUserBlocks = [];
  let callNumber = 0;

  function pushMessage(role, blocks) {
    if (!blocks.length) return;
    const last = messages.at(-1);
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  }

  function addToolResult(result) {
    const position = pendingCalls.findIndex((call) =>
      result.id ? (call.incomingId === result.id || call.wireId === result.id) : call.name === result.name);
    if (position < 0) throw new Error('A tool result has no matching call in the conversation');
    const [call] = pendingCalls.splice(position, 1);
    const value = result.response;
    const content = typeof value === 'string' ? value : JSON.stringify(value ?? {});
    pushMessage('user', [{ type: 'tool_result', tool_use_id: call.wireId, content }]);
    if (result.parts?.length) pendingUserBlocks.push(...anthropicBlocks(result.parts));
  }

  function flushUserBlocks() {
    if (pendingCalls.length || !pendingUserBlocks.length) return;
    pushMessage('user', pendingUserBlocks.splice(0));
  }

  const contents = request.contents || [];
  let nextUpdate = 0;
  for (let index = 0; index <= contents.length; index++) {
    const update = historyUpdates[nextUpdate];
    if (update?.after === index) {
      if (update.text) pushMessage('user', [{ type: 'text', text: update.text }]);
      nextUpdate++;
    }
    if (index === contents.length) break;
    const item = contents[index];
    if (item.role && item.role !== 'user' && item.role !== 'model') {
      throw new Error(`Unsupported message role: ${item.role}`);
    }
    const parts = [];
    for (const part of item.parts || []) {
      if (part.functionResponse) addToolResult(part.functionResponse);
      else parts.push(part);
    }
    if (item.role === 'model') {
      flushUserBlocks();
      if (!parts.length) continue;
      if (pendingCalls.length) throw new Error('The conversation has unfinished tool results');
      const leadThinking = [];
      const bodyBlocks = [];
      let sawCall = false;
      for (const part of parts) {
        if (part.functionCall) {
          const { name, args, id } = part.functionCall;
          if (!name) throw new Error('A tool call in the conversation has no name');
          const incomingId = id || `call_history_${++callNumber}`;
          const meta = signatureFrom(part.thoughtSignature);
          const wireId = sanitizeToolId(meta?.callId || incomingId);
          const thinking = meta?.blocks;
          if (thinking?.length) {
            if (!sawCall) leadThinking.push(...thinking);
            else bodyBlocks.push(...thinking);
          }
          sawCall = true;
          bodyBlocks.push({
            type: 'tool_use',
            id: wireId,
            name,
            input: isPlainObject(args) ? args : {},
          });
          pendingCalls.push({ incomingId, wireId, name });
        } else if (part.thought && typeof part.text === 'string') {
          // Unsigned thinking blocks are rejected by Anthropic Messages API.
        } else if ((part.thought || typeof part.thoughtSignature === 'string') &&
                   Object.keys(part).every((key) => key === 'thought' || key === 'thoughtSignature')) {
          // Standalone thought/thoughtSignature markers have no Anthropic representation.
        } else {
          bodyBlocks.push(...anthropicBlocks([part]));
        }
      }
      pushMessage('assistant', [...leadThinking, ...bodyBlocks]);
      continue;
    }
    pendingUserBlocks.push(...anthropicBlocks(parts));
    flushUserBlocks();
  }
  if (pendingCalls.length) throw new Error('The conversation has unfinished tool results');
  if (systemUpdate) pushMessage('user', [{ type: 'text', text: systemUpdate }]);
  return sealUnsignedGeminiTurns ? sealUnsignedGeminiToolTurns(messages) : messages;
}

function requestFor(connection, request, reasoningEffort, cache = {}) {
  if (!connection?.model || typeof connection.model !== 'string') throw new Error('A model name is required');
  const config = request.generationConfig || {};
  if (config.responseMimeType && config.responseMimeType !== 'text/plain') {
    throw new Error('The selected provider does not support this response format');
  }
  const messages = messagesForAnthropic(request, cache.historyUpdates, cache.systemUpdate, {
    sealUnsignedGeminiTurns: isGeminiModel(connection.model),
  });
  const payload = {
    model: connection.model,
    max_tokens: config.maxOutputTokens ?? defaultMaxTokens(connection.model),
    messages,
    stream: true,
  };
  const system = systemTextFor(request);
  if (system) payload.system = system;
  if (config.stopSequences?.length) payload.stop_sequences = config.stopSequences;

  let tools = toolsFor(request).map(({ function: fn }) => ({
    name: fn.name,
    ...(fn.description ? { description: fn.description } : {}),
    input_schema: fn.parameters,
  }));
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.allowedFunctionNames?.length) {
    tools = tools.filter((tool) => calling.allowedFunctionNames.includes(tool.name));
    if (!tools.length) throw new Error('No requested tool is available for this model');
  }
  if (tools.length) payload.tools = tools;
  if (calling?.mode === 'ANY') {
    if (!tools.length) throw new Error('No requested tool is available for this model');
    payload.tool_choice = tools.length === 1 ? { type: 'tool', name: tools[0].name } : { type: 'any' };
  } else if (calling?.mode === 'NONE') {
    if (tools.length) payload.tool_choice = { type: 'none' };
  } else if (calling?.mode && calling.mode !== 'AUTO') {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }
  if (reasoningEffort !== undefined && reasoningEffort !== 'none' && calling?.mode !== 'ANY') {
    if (isClaudeAdaptiveModel(connection.model)) {
      payload.thinking = { type: 'adaptive', display: 'summarized' };
      let effort = reasoningEffort === 'minimal' ? 'low' : reasoningEffort;
      if (effort === 'xhigh' && isClaude46(connection.model)) effort = 'high';
      payload.output_config = { effort };
    } else if (/^claude(?:[-.]|$)/.test(normalizedModel(connection.model))) {
      const budget = BUDGET_TOKENS[reasoningEffort] ?? BUDGET_TOKENS.low;
      if (config.maxOutputTokens == null && payload.max_tokens <= budget) {
        payload.max_tokens = budget + 8192;
      }
      if (payload.max_tokens > 1024) {
        payload.thinking = {
          type: 'enabled',
          budget_tokens: Math.max(1024, Math.min(budget, payload.max_tokens - 1024)),
        };
      }
    } else if (isGeminiModel(connection.model)) {
      payload.thinking = { type: 'adaptive' };
      payload.output_config = { effort: reasoningEffort };
    } else {
      payload.output_config = { effort: reasoningEffort };
    }
  }
  if (!payload.thinking) {
    if (config.temperature != null) payload.temperature = config.temperature;
    else if (config.topP != null) payload.top_p = config.topP;
  }
  addRollingCacheControl(payload);
  return payload;
}

function finishReasonFor(reason, hasOutput) {
  if (reason === 'end_turn' || reason === 'stop_sequence' || reason === 'tool_use' || reason === 'pause_turn') {
    return 'STOP';
  }
  if (reason === 'max_tokens') return 'MAX_TOKENS';
  if (reason === 'refusal') return 'SAFETY';
  if (!reason && hasOutput) return 'STOP';
  throw new Error(`Unsupported model finish reason: ${reason}`);
}

function parseToolInput(rawJson, initialInput, name) {
  const trimmed = (rawJson || '').trim();
  let args;
  if (!trimmed) {
    args = initialInput ?? {};
  } else {
    try {
      args = JSON.parse(trimmed);
    } catch {
      throw new Error(`The model returned invalid arguments for tool ${name}`);
    }
  }
  if (!isPlainObject(args)) {
    throw new Error(`The model returned non-object arguments for tool ${name}`);
  }
  return args;
}

function buildToolPart(id, name, args, pendingThinking) {
  if (!name) throw new Error('The model returned a tool call without a name');
  const callId = id || `call_${randomUUID()}`;
  const part = { functionCall: { id: callId, name, args } };
  const sig = signatureFor(pendingThinking, callId);
  if (pendingThinking.length) pendingThinking.length = 0;
  if (sig) part.thoughtSignature = sig;
  return part;
}

async function emitWholeMessage(message, onChunk, observeUsage, fallbackModel) {
  const usage = observeUsage(message.usage);
  const meta = responseMetadataTracker(fallbackModel);
  meta.observe(message);
  const emit = (chunk) => onChunk(meta.attach(chunk));
  const pendingThinking = [];
  const toolParts = [];
  let hasOutput = false;
  let hasVisibleOutput = false;
  for (const block of message.content || []) {
    if (block.type === 'thinking') {
      if (typeof block.thinking === 'string' && block.thinking) {
        hasOutput = true;
        await emit(responseChunk([{ text: block.thinking, thought: true }]));
      }
      if (typeof block.signature === 'string' && block.signature) {
        pendingThinking.push({
          type: 'thinking',
          thinking: typeof block.thinking === 'string' ? block.thinking : '',
          signature: block.signature,
        });
      }
    } else if (block.type === 'redacted_thinking') {
      if (typeof block.data === 'string' && block.data) {
        pendingThinking.push({ type: 'redacted_thinking', data: block.data });
      }
    } else if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text) {
        hasOutput = true;
        if (block.text.trim()) hasVisibleOutput = true;
        await emit(responseChunk([{ text: block.text }]));
      }
    } else if (block.type === 'tool_use') {
      hasOutput = true;
      hasVisibleOutput = true;
      const args = isPlainObject(block.input) ? block.input : parseToolInput('', block.input, block.name);
      toolParts.push(buildToolPart(block.id, block.name, args, pendingThinking));
    }
  }
  const finishReason = finishReasonFor(message.stop_reason, hasOutput);
  if (finishReason === 'STOP' && !hasVisibleOutput && !toolParts.length) {
    throw emptyModelOutputError();
  }
  await emit(responseChunk(finishReason === 'STOP' ? toolParts : [], finishReason));
  if (usage) await emit({ usageMetadata: usage.metadata });
  return { cacheWriteTokens: usage?.cacheWriteTokens };
}

async function readAnthropic(response, onChunk, optionsOrUsage, legacyApiKey) {
  const options = typeof optionsOrUsage === 'function' || optionsOrUsage === undefined
    ? { onUsage: optionsOrUsage, apiKey: legacyApiKey }
    : optionsOrUsage;
  const { onUsage, apiKey, onPhase, fallbackModel, signal, providerIdle } = options;
  const blocks = new Map();
  const finalizedBlocks = new Set();
  const pendingThinking = [];
  const toolParts = [];
  const observeUsage = usageTracker(onUsage);
  const meta = responseMetadataTracker(fallbackModel);
  const emit = (chunk) => onChunk(meta.attach(chunk));
  let latestUsage;
  let stopReason;
  let hasOutput = false;
  let hasVisibleOutput = false;
  let finished = false;
  let sawDone = false;

  function finalizeBlock(index, state) {
    if (!state || finalizedBlocks.has(index)) return;
    finalizedBlocks.add(index);
    if (state.type === 'thinking') {
      if (state.signature) {
        pendingThinking.push({ type: 'thinking', thinking: state.thinking, signature: state.signature });
      }
    } else if (state.type === 'redacted_thinking') {
      if (state.data) {
        pendingThinking.push({ type: 'redacted_thinking', data: state.data });
      }
    } else if (state.type === 'tool_use') {
      hasOutput = true;
      hasVisibleOutput = true;
      const args = parseToolInput(state.inputJson, state.initialInput, state.name);
      toolParts.push(buildToolPart(state.id, state.name, args, pendingThinking));
    }
  }

  for await (const frame of responseFrames(response, { signal, providerIdle })) {
    if (frame.format === 'SSE' && frame.data === '[DONE]') {
      sawDone = true;
      break;
    }
    let event;
    try {
      event = JSON.parse(frame.data);
    } catch {
      throw new Error(frame.format === 'JSON'
        ? 'The model provider returned invalid JSON'
        : 'The model provider returned invalid stream data');
    }
    if (frame.format === 'JSON') {
      if (event.error || event.type === 'error') {
        throw withProviderDetails(new Error('The model provider reported a stream error'), response, event, apiKey);
      }
      if (event.type === 'message') {
        return await emitWholeMessage(event, onChunk, observeUsage, fallbackModel);
      }
      throw new Error('The model provider returned an unsupported Anthropic response');
    }

    const type = event.type ?? frame.event ?? (event.error ? 'error' : undefined);
    if (type === 'ping') continue;
    if (type === 'error' || event.error) {
      const error = new Error('The model provider reported a stream error');
      if (isTransientStreamProviderError(event)) error.transientStream = true;
      throw withProviderDetails(error, response, event, apiKey);
    }
    if (type === 'message_start') {
      meta.observe(event.message);
      const report = observeUsage(event.message?.usage);
      if (report) {
        latestUsage = report;
        if (report.advanced) providerIdle?.progress();
      }
      continue;
    }
    if (type === 'content_block_start') {
      const index = event.index;
      const cb = event.content_block || {};
      const state = {
        type: cb.type,
        thinking: typeof cb.thinking === 'string' ? cb.thinking : '',
        signature: typeof cb.signature === 'string' ? cb.signature : '',
        data: typeof cb.data === 'string' ? cb.data : '',
        id: cb.id || '',
        name: cb.name || '',
        initialInput: cb.input,
        inputJson: '',
      };
      if (Number.isInteger(index)) blocks.set(index, state);
      if (state.type === 'thinking') {
        onPhase?.({ phase: 'thinking' });
        if (state.thinking) {
          providerIdle?.progress();
          hasOutput = true;
          await emit(responseChunk([{ text: state.thinking, thought: true }]));
        }
      } else if (state.type === 'text') {
        onPhase?.({ phase: 'streaming' });
        if (typeof cb.text === 'string' && cb.text) {
          providerIdle?.progress();
          hasOutput = true;
          if (cb.text.trim()) hasVisibleOutput = true;
          await emit(responseChunk([{ text: cb.text }]));
        }
      } else if (state.type === 'tool_use') {
        providerIdle?.progress();
        onPhase?.({ phase: 'tool-args', toolName: state.name || undefined });
      }
      continue;
    }
    if (type === 'content_block_delta') {
      const state = blocks.get(event.index);
      const delta = event.delta || {};
      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        if (state) state.thinking += delta.thinking;
        if (delta.thinking) {
          providerIdle?.progress();
          onPhase?.({ phase: 'thinking' });
          hasOutput = true;
          await emit(responseChunk([{ text: delta.thinking, thought: true }]));
        }
      } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
        if (state) state.signature += delta.signature;
        if (delta.signature) providerIdle?.progress();
      } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        if (delta.text) {
          providerIdle?.progress();
          onPhase?.({ phase: 'streaming' });
          hasOutput = true;
          if (delta.text.trim()) hasVisibleOutput = true;
          await emit(responseChunk([{ text: delta.text }]));
        }
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        if (state) state.inputJson += delta.partial_json;
        if (delta.partial_json) {
          providerIdle?.progress();
          onPhase?.({ phase: 'tool-args', toolName: state?.name || undefined });
        }
      }
      continue;
    }
    if (type === 'content_block_stop') {
      const state = blocks.get(event.index);
      if (!state) continue;
      providerIdle?.progress();
      if (Number.isInteger(event.index)) {
        for (const priorIndex of [...blocks.keys()].filter(idx => idx < event.index && !finalizedBlocks.has(idx)).sort((a, b) => a - b)) {
          finalizeBlock(priorIndex, blocks.get(priorIndex));
        }
      }
      finalizeBlock(event.index, state);
      continue;
    }
    if (type === 'message_delta') {
      const report = observeUsage(event.usage);
      if (report) {
        latestUsage = report;
        if (report.advanced) providerIdle?.progress();
      }
      if (event.delta?.stop_reason) {
        stopReason = event.delta.stop_reason;
        providerIdle?.progress();
      }
      continue;
    }
    if (type === 'message_stop') {
      if (finished) throw new Error('The model returned multiple finish events');
      for (const index of [...blocks.keys()].sort((left, right) => left - right)) {
        finalizeBlock(index, blocks.get(index));
      }
      const finishReason = finishReasonFor(stopReason, hasOutput || toolParts.length > 0);
      const emptyStop = finishReason === 'STOP' && !hasVisibleOutput && !toolParts.length;
      if (emptyStop) throw emptyModelOutputError();
      await emit(responseChunk(finishReason === 'STOP' ? toolParts : [], finishReason));
      if (latestUsage) await emit({ usageMetadata: latestUsage.metadata });
      finished = true;
      return { cacheWriteTokens: latestUsage?.cacheWriteTokens };
    }
  }
  signal?.throwIfAborted();
  if (!finished) {
    const error = new Error('The model stream ended before a finish event');
    if (!sawDone) error.transientStream = true;
    throw error;
  }
  return { cacheWriteTokens: latestUsage?.cacheWriteTokens };
}

async function generateAnthropic({
  connection, request, signal, wire, onChunk, onPost, onTransportFailure, onResponseHeaders, onUsage, onPhase, reasoningEffort, cache,
  canRetryStream, streamRetries, streamRetryDelay,
}) {
  const url = anthropicUrl(connection?.baseUrl);
  const payload = requestFor(connection, request, reasoningEffort, cache);
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'anthropic-version': ANTHROPIC_VERSION,
    ...clientHeaders(connection, generationSession(connection, cache?.session)),
  };
  if (connection.apiKey) {
    headers['x-api-key'] = connection.apiKey;
    if (new URL(url).origin !== ANTHROPIC_ORIGIN) {
      headers.authorization = `Bearer ${connection.apiKey}`;
    }
  }
  let emitted = false;
  let lastStatus = 0;
  async function attempt(bodyPayload, handleChunk) {
    lastStatus = 0;
    return requestProviderStream(url, {
      method: 'POST', headers, body: wireBody(bodyPayload, headers, wire), signal, redirect: 'error',
    }, {
      apiKey: connection.apiKey, onPost, onTransportFailure, onChunk: handleChunk,
      onResponseHeaders: (resHeaders, status) => { lastStatus = status; onResponseHeaders?.(resHeaders, status); },
      canRetryStream, streamRetries, streamRetryDelay,
    }, (response, emitChunk, providerIdle) => {
      lastStatus = response.status;
      return readAnthropic(response, emitChunk, {
        onUsage, apiKey: connection.apiKey, onPhase, fallbackModel: connection.model, signal, providerIdle,
      });
    });
  }
  try {
    return await attempt(payload, (chunk) => {
      emitted = true;
      return onChunk(chunk);
    });
  } catch (error) {
    const fallback = !emitted && !signal?.aborted && isUnsupportedForcedToolChoiceError(lastStatus || error?.status || 0, error)
      ? withoutForcedToolChoice(payload) : null;
    if (!fallback) throw error;
    return await attempt(fallback, onChunk);
  }
}

module.exports = {
  ANTHROPIC_VERSION,
  addRollingCacheControl,
  anthropicBaseUrl,
  anthropicUrl,
  defaultMaxTokens,
  generateAnthropic,
  isClaude46,
  isGeminiModel,
  messagesForAnthropic,
  readAnthropic,
  requestFor,
  sanitizeToolId,
  sealUnsignedGeminiToolTurns,
  signatureFor,
  signatureFrom,
};
