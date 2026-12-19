// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');
const {
  postStream, createIdleDeadline, reportTransportFailure, isTransientStreamError,
  STREAM_RETRIES, EMPTY_OUTPUT_RETRIES, RETRY_DELAY_MS,
} = require('./provider-transport.cjs');
const { withProviderDetails } = require('./model-provider-error.cjs');
const { sseData, responseFrames } = require('./provider-stream.cjs');
const { orderedJsonValue } = require('./canonical-json.cjs');

// Plain HTTP is accepted only for hosts that cannot be reached over the public internet: this
// machine, private and link-local addresses, and names that only a local resolver answers.
// URL parsing has already rewritten every IPv4 spelling as dotted decimal.
function isPrivateHost(hostname) {
  if (hostname.startsWith('[')) return /^\[(::1\]|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/.test(hostname);
  const address = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(hostname);
  if (!address) return !hostname.includes('.') || /\.(local|internal|home\.arpa)$/.test(hostname);
  const first = Number(address[1]);
  const second = Number(address[2]);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || (first === 169 && second === 254);
}

function normalizeBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
    throw new Error('接口地址需使用 HTTPS；未加密的 HTTP 仅限本机和内网地址。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The model endpoint must not contain credentials, a query, or a fragment');
  }
  return url.href.replace(/\/+$/, '');
}

// Gemini schemas encode 64-bit integer keywords as strings, which JSON Schema rejects.
const INTEGER_KEYWORDS = new Set([
  'minItems', 'maxItems', 'minLength', 'maxLength', 'minProperties', 'maxProperties',
]);
const SUBSCHEMA_KEYS = new Set([
  'items', 'additionalProperties', 'additionalItems', 'unevaluatedProperties', 'unevaluatedItems',
  'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'contentSchema',
]);
const SUBSCHEMA_ARRAY_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SUBSCHEMA_MAP_KEYS = new Set([
  'properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies',
]);

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// 仅转换 Gemini Schema 结构关键字，跳过 const/enum/default 等业务数据节点且保持属性名原样。
function schemaForOpenAI(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => {
    if (key === 'type' && typeof value === 'string') return [key, value.toLowerCase()];
    if (key === 'type' && Array.isArray(value)) {
      return [key, value.map((type) => typeof type === 'string' ? type.toLowerCase() : type)];
    }
    if (INTEGER_KEYWORDS.has(key) && typeof value === 'string' && /^\d+$/.test(value)) return [key, Number(value)];
    if ((key === 'items' || SUBSCHEMA_ARRAY_KEYS.has(key)) && Array.isArray(value)) {
      return [key, value.map(schemaForOpenAI)];
    }
    if (SUBSCHEMA_KEYS.has(key)) return [key, schemaForOpenAI(value)];
    if (SUBSCHEMA_MAP_KEYS.has(key) && isPlainObject(value)) {
      return [key, Object.fromEntries(Object.entries(value).map(([name, subschema]) => [name, schemaForOpenAI(subschema)]))];
    }
    return [key, value];
  }));
}

function contentParts(parts) {
  return parts.map((part) => {
    if (typeof part.text === 'string') return { type: 'text', text: part.text };
    if (part.inlineData?.mimeType?.startsWith('image/') && typeof part.inlineData.data === 'string') {
      return {
        type: 'image_url',
        image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` },
      };
    }
    throw new Error('The selected provider does not support this message attachment');
  });
}

function compactContent(parts) {
  if (parts.some((part) => part.type === 'image_url')) return parts;
  return parts.map((part) => part.text).join('');
}

const RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function baseMimeType(mime) {
  return String(mime || '').split(';', 1)[0].trim().toLowerCase();
}

function parseDataImageUrl(url) {
  if (typeof url !== 'string') return;
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(url);
  if (!match) return;
  const mime = baseMimeType(match[1]);
  if (!RASTER_IMAGE_MIMES.has(mime)) return;
  return { mimeType: mime, data: match[2] };
}

const toolSignatures = new WeakMap();
const toolResults = new WeakMap();
const unpairedToolNotes = new WeakSet();

function toolCallSignature(call) {
  return toolSignatures.get(call);
}

function toolResultRecord(message) {
  return toolResults.get(message);
}

function isUnpairedToolHistory(message) {
  return unpairedToolNotes.has(message);
}

function messagesFor(request, historyUpdates = [], updateRole = 'user', options = JSON.stringify) {
  const stringifyToolValue = typeof options === 'function' ? options : (options?.stringifyToolValue || JSON.stringify);
  const ignorePlainThoughts = typeof options === 'object' && options?.ignorePlainThoughts === true;
  const messages = [];
  const pendingCalls = [];
  const pendingUserParts = [];
  let callNumber = 0;
  if (request.systemInstruction?.parts?.length) {
    const parts = contentParts(request.systemInstruction.parts);
    if (parts.some((part) => part.type !== 'text')) {
      throw new Error('System instructions must contain text');
    }
    messages.push({ role: 'system', content: compactContent(parts) });
  }

  function addToolResult(result) {
    const position = pendingCalls.findIndex((call) =>
      result.id ? call.id === result.id : call.name === result.name);
    if (position < 0) throw new Error('A tool result has no matching call in the conversation');
    const [call] = pendingCalls.splice(position, 1);
    const value = result.response;
    const content = typeof value === 'string' ? value : stringifyToolValue(value ?? {});
    const message = { role: 'tool', tool_call_id: call.id, content };
    toolResults.set(message, { name: call.name, hostId: call.hostId ?? call.id, response: value ?? {} });
    messages.push(message);
    if (result.parts?.length) pendingUserParts.push(...contentParts(result.parts));
  }

  function flushUserParts() {
    if (pendingCalls.length || !pendingUserParts.length) return;
    messages.push({ role: 'user', content: compactContent(pendingUserParts.splice(0)) });
  }

  const contents = request.contents || [];
  let nextUpdate = 0;
  for (let index = 0; index <= contents.length; index++) {
    // Each insertion follows a complete host request, including all pending tool results.
    const update = historyUpdates[nextUpdate];
    if (update?.after === index) {
      messages.push({ role: updateRole, content: update.text });
      nextUpdate++;
    }
    if (index === contents.length) break;
    const item = contents[index];
    if (item.role && item.role !== 'user' && item.role !== 'model') {
      throw new Error(`Unsupported message role: ${item.role}`);
    }
    // The AGY language server sends tool results in model-role contents; Gemini pairs them by
    // call, not by role, so results are matched wherever they appear.
    const parts = [];
    for (const part of item.parts || []) {
      if (part.functionResponse) addToolResult(part.functionResponse);
      else parts.push(part);
    }
    if (item.role === 'model') {
      // The provider requires every tool result before a user message with its attachments.
      flushUserParts();
      if (!parts.length) continue;
      if (pendingCalls.length) throw new Error('The conversation has unfinished tool results');
      const calls = [];
      const text = [];
      const thought = [];
      for (const part of parts) {
        if (part.functionCall) {
          const { name, args, id } = part.functionCall;
          if (!name) throw new Error('A tool call in the conversation has no name');
          const callId = id || `call_history_${++callNumber}`;
          const wireCall = { id: callId, type: 'function', function: { name, arguments: stringifyToolValue(args ?? {}) } };
          if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) {
            toolSignatures.set(wireCall, part.thoughtSignature);
          }
          calls.push(wireCall);
          pendingCalls.push({ id: callId, hostId: id, name });
        } else if (part.thought && typeof part.text === 'string') {
          if (!ignorePlainThoughts) thought.push(part.text);
        } else if ((part.thought || typeof part.thoughtSignature === 'string') &&
                   Object.keys(part).every(key => key === 'thought' || key === 'thoughtSignature')) {
          // Gemini may emit a redacted thought or standalone thoughtSignature part without text.
        } else {
          text.push(...contentParts([part]));
        }
      }
      const content = compactContent(text);
      if (!content && !calls.length && !thought.length) continue;
      const message = { role: 'assistant', content: content || null };
      if (thought.length) message.reasoning_content = thought.join('');
      if (calls.length) message.tool_calls = calls;
      messages.push(message);
      continue;
    }
    for (const part of parts) pendingUserParts.push(...contentParts([part]));
    flushUserParts();
  }
  if (pendingCalls.length) throw new Error('The conversation has unfinished tool results');
  return messages;
}

function toolParametersFor(declaration) {
  const raw = declaration.parametersJsonSchema ?? (
    declaration.parameters == null ? { type: 'object', properties: {} } : schemaForOpenAI(declaration.parameters)
  );
  // OpenAI-compatible gateways (including Gemini) require top-level object tool schemas to include `properties`.
  if (isPlainObject(raw) && raw.type === 'object' && !isPlainObject(raw.properties)) {
    return { ...raw, properties: {} };
  }
  return raw;
}

function toolsFor(request) {
  const declarations = [];
  for (const group of request.tools || []) {
    if (!Array.isArray(group.functionDeclarations)) {
      throw new Error('The selected provider does not support a requested tool');
    }
    for (const declaration of group.functionDeclarations) {
      if (!declaration.name) throw new Error('A requested tool has no name');
      declarations.push({
        type: 'function',
        function: {
          name: declaration.name,
          ...(declaration.description ? { description: declaration.description } : {}),
          parameters: orderedJsonValue(toolParametersFor(declaration)),
        },
      });
    }
  }
  return declarations;
}

const MAX_ERROR_BODY_BYTES = 16 * 1024;
const ERROR_BODY_TIMEOUT_MS = 750;

async function shortErrorBody(body, signal) {
  if (!body) return '';
  const reader = body.getReader();
  const chunks = [];
  let bytes = 0;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    void reader.cancel().catch(() => {});
  };
  const timer = setTimeout(cancel, ERROR_BODY_TIMEOUT_MS);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return cancelled ? '' : Buffer.concat(chunks, bytes).toString('utf8').trim();
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BODY_BYTES) {
        cancel();
        return '';
      }
      chunks.push(value);
    }
  } catch {
    // A failed error-body read still leaves the HTTP status and request ID.
    return '';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function plainTextProblem(value) {
  const message = value.trim();
  return message && !'<{['.includes(message[0]) ? { message } : undefined;
}

async function readHttpProblem(response, signal) {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
    void response.body?.cancel().catch(() => {});
    return undefined;
  }
  const text = await shortErrorBody(response.body, signal);
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return contentType === 'text/plain' ? plainTextProblem(text) : undefined;
  }
}

// Keeps a bounded provider explanation and selected fields, regardless of response framing.
async function httpError(response, apiKey, formatError, signal) {
  const body = await readHttpProblem(response, signal);
  const error = formatError
    ? formatError(body, response.status)
    : new Error(`Model provider returned HTTP ${response.status}`);
  const problem = typeof body === 'string' ? plainTextProblem(body) : body;
  return withProviderDetails(error, response, problem, apiKey);
}

async function requestProviderStream(url, init, {
  apiKey, formatError, onTransportFailure, onResponseHeaders, onChunk, canRetryStream, onPost,
  streamRetries = STREAM_RETRIES, emptyOutputRetries = EMPTY_OUTPUT_RETRIES, streamRetryDelay = RETRY_DELAY_MS, ...transport
}, consume) {
  // Losing the headers and losing the response body can both follow a billable generation.
  const retryBudget = { postSend: 0 };
  let emptyRetries = 0;
  let emitted = false;
  async function emitChunk(chunk) {
    emitted = true;
    try {
      return await onChunk(chunk);
    } catch (error) {
      if (error && typeof error === 'object') error.downstreamFailure = true;
      throw error;
    }
  }
  for (;;) {
    let providerIdle;
    const response = await postStream(url, init, {
      ...transport, delay: streamRetryDelay, onTransportFailure, canRetryStream, retryBudget, postSendRetriesLimit: streamRetries,
      onPost() {
        providerIdle = createIdleDeadline();
        onPost?.();
      },
    });
    onResponseHeaders?.(response.headers, response.status);
    const started = performance.now();
    if (!response.ok) {
      const error = await httpError(response, apiKey, formatError, init.signal);
      init.signal?.throwIfAborted();
      reportTransportFailure(onTransportFailure, { stage: 'http_response', started, httpStatus: response.status });
      throw error;
    }
    try {
      if (!response.body) {
        throw Object.assign(new Error('The model provider returned an empty response · format=empty · end=EOF'), { transientStream: true });
      }
      return await consume(response, emitChunk, providerIdle);
    } catch (error) {
      await Promise.resolve().then(() => response.body?.cancel?.()).catch(() => {});
      init.signal?.throwIfAborted();
      const emptyOutput = error?.downstreamFailure !== true && error?.code === 'MODEL_OUTPUT_EMPTY';
      const transient = !emptyOutput && isTransientStreamError(error) &&
        !isUnsupportedForcedToolChoiceError(response.status, error);
      const canRetry = retryBudget.postSend < streamRetries && (canRetryStream?.() ?? !emitted);
      let retry;
      if (canRetry && transient) retry = 'stream_reset';
      else if (canRetry && emptyOutput && emptyRetries < emptyOutputRetries) retry = 'empty_output';
      if (!error?.downstreamFailure) {
        reportTransportFailure(onTransportFailure, { stage: 'response_stream', started, error, httpStatus: response.status, retry });
      }
      if (!retry) {
        const failure = withProviderDetails(error, response, undefined, apiKey);
        if (transient) failure.transientStreamFailure = true;
        throw failure;
      }
      if (emptyOutput) emptyRetries++;
      const attempt = ++retryBudget.postSend;
      console.error(`[agy-lab] Model stream failed before output; retry=${retry} attempt=${attempt}.`);
      await sleep(streamRetryDelay * 2 ** (attempt - 1), undefined, { signal: init.signal });
    }
  }
}

const XAI_ORIGIN = 'https://api.x.ai';
const OPENCODE_HOST = 'opencode.ai';
const OPENROUTER_HOST = 'openrouter.ai';
// Gateways that pool accounts, such as Magpie, name the caller by the first word of its
// User-Agent; Node's own ("node") read as an unnamed script.
const USER_AGENT = 'agy-lab';

function isHttpsHost(baseUrl, domain) {
  if (!baseUrl) return false;
  try {
    const url = baseUrl instanceof URL ? baseUrl : new URL(baseUrl);
    return url.protocol === 'https:' &&
      (url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function isOpencodeUrl(baseUrl) {
  return isHttpsHost(baseUrl, OPENCODE_HOST);
}

function isOpenRouterUrl(baseUrl) {
  return isHttpsHost(baseUrl, OPENROUTER_HOST);
}

// Headers that say who calls and which conversation a call belongs to. `session` is a hash,
// never the language server's own session ID.
function clientHeaders(connection, session) {
  if (connection.authType === 'siwc') return session ? { 'session-id': session } : {};
  const headers = { 'user-agent': USER_AGENT };
  if (!session) return headers;
  headers['x-session-id'] = session;
  if (connection.wireApi === 'responses') headers['session-id'] = session;
  let url;
  try { url = new URL(connection.baseUrl); } catch {}
  if (url?.origin === XAI_ORIGIN) headers['x-grok-conv-id'] = session;
  if (url && isOpencodeUrl(url)) {
    headers['x-opencode-session'] = session;
    headers['x-session-affinity'] = session;
  }
  return headers;
}

// OpenCode Go rejects conversation requests without `x-opencode-session` (400 MissingSessionID).
function generationSession(connection, session) {
  if (session) return session;
  if (connection?.authType !== 'siwc' && isOpencodeUrl(connection?.baseUrl)) {
    return `agy-lab-${randomUUID()}`;
  }
  return undefined;
}

function responseChunk(parts, finishReason) {
  const candidate = { index: 0, content: { role: 'model', parts } };
  if (finishReason) candidate.finishReason = finishReason;
  return { candidates: [candidate] };
}

// Only an explicit HTTP rejection of forced tool choice permits one auto-mode fallback.
function isUnsupportedForcedToolChoiceError(status, error) {
  const message = String(error?.message || '');
  const allowedStatus = status === 400 || status === 422 ||
    (status === 200 && /\bend=provider_error\b|reported a (?:response|stream) error/i.test(message));
  if (!allowedStatus) return false;
  return /\btool[_ ]?choice\b|\bforced\s+tool/i.test(message) &&
    /(?:does not support|not support(?:ed)?|unsupported|cannot|may not|must be|only supports?|use\s+['"`]?auto\b|invalid.*\b(?:required|any|forced)\b|forces?\s+tool)/i.test(message);
}

// Return a new payload while retaining the approved tool restrictions.
function withoutForcedToolChoice(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const choice = payload.tool_choice;
  if (choice === 'required' || choice?.type === 'any') {
    const { tool_choice, ...fallback } = payload;
    return fallback;
  }
  if (choice?.type === 'allowed_tools' && choice.mode === 'required') {
    const { tool_choice, ...fallback } = payload;
    const allowedNames = new Set((choice.tools || []).map(tool => tool?.name).filter(Boolean));
    if (Array.isArray(payload.tools) && allowedNames.size) {
      const tools = payload.tools.filter(tool => allowedNames.has(tool.name ?? tool.function?.name));
      if (tools.length) fallback.tools = tools;
    }
    return fallback;
  }
  const name = choice?.name ?? choice?.function?.name;
  if ((choice?.type === 'function' || choice?.type === 'tool') && name) {
    const { tool_choice, ...fallback } = payload;
    if (Array.isArray(payload.tools)) {
      const tools = payload.tools.filter(tool => (tool.name ?? tool.function?.name) === name);
      if (tools.length) fallback.tools = tools;
    }
    return fallback;
  }
  return null;
}

function cleanResponseField(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

// Tracks the upstream model name and response ID across a stream so the language server records
// them in gen_metadata (responseModel / response_id) instead of leaving them blank.
function responseMetadataTracker(fallbackModel) {
  let modelVersion = cleanResponseField(fallbackModel);
  let responseId;
  return {
    observe(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return;
      const model = cleanResponseField(snapshot.model);
      if (model) modelVersion = model;
      const id = cleanResponseField(snapshot.id);
      if (id) responseId = id;
    },
    attach(chunk) {
      if (!modelVersion && !responseId) return chunk;
      return {
        ...chunk,
        ...(modelVersion ? { modelVersion } : {}),
        ...(responseId ? { responseId } : {}),
      };
    },
  };
}

module.exports = {
  isUnsupportedForcedToolChoiceError, withoutForcedToolChoice,
  normalizeBaseUrl, messagesFor, toolsFor, sseData, responseFrames, responseChunk, responseMetadataTracker,
  httpError, postStream, requestProviderStream, clientHeaders, generationSession, isOpenRouterUrl, isOpencodeUrl,
  isPlainObject, parseDataImageUrl, toolCallSignature, toolResultRecord, isUnpairedToolHistory,
};
