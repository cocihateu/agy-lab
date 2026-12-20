// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

// Serves language-server generation requests for external models. The request is rebuilt
// from the inner Gemini-format body only: the Cloud Code wrapper (project, labels, user agent)
// and every incoming header are dropped, and the provider is called with its own credential.
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { MODEL_PREFIX, injectCatalogue, resolveVariant } = require('./native-models.cjs');
const { prefixShape, digest } = require('./prefix-shape.cjs');
const { usesResponses, usesAnthropic, usesGemini, isOfficialOpenAI } = require('./reasoning.cjs');
const { screenReply } = require('./unoffered-tools.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { cacheSample } = require('./provider-usage.cjs');
const { normalizeBaseUrl } = require('./provider-wire.cjs');

const MAX_HOST_STREAM_RETRIES = 2;
const HOST_RETRY_WINDOW_MS = 120_000;
const MAX_TRACKED_RETRY_KEYS = 256;

// Public slots can outlive an account or endpoint change. Scope private state to
// the resolved provider while keeping subscription state stable across token refreshes.
function connectionScope(connection) {
  if (connection.authType === 'siwc') {
    return connection.siwcAccountId ? `siwc:${connection.id}:${connection.siwcAccountId}` : connection.id;
  }
  const identity = [connection.id, normalizeBaseUrl(connection.baseUrl), connection.model, connection.apiKey || ''];
  if (usesAnthropic(connection) || usesGemini(connection)) identity.push(connection.wireApi);
  return `api:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

function errorBody(status, message) {
  return JSON.stringify({ error: { code: status, message, status: 'FAILED_PRECONDITION' } });
}

function writeError(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(errorBody(status, message));
}

// The provider caches by prompt prefix and routes requests by this key. AGY's system prompt
// and tools are largely the same across conversations and subagents, so one key per
// connection and model lets a new conversation reuse the prefix an earlier one cached.
function cacheKeyFor(connection, scopeId = connection.id) {
  const identity = usesAnthropic(connection) || usesGemini(connection)
    ? [scopeId, connection.model, connection.wireApi]
    : [scopeId, connection.model];
  return `agy-lab-${digest(...identity)}`;
}

function addReportedUsage(result, usage) {
  if (!usage) return;
  result.usageReports++;
  const totals = result.usage ??= {};
  for (const [field, value] of Object.entries(usage)) {
    if (Number.isFinite(value)) totals[field] = (totals[field] ?? 0) + value;
  }
  const sample = cacheSample(usage);
  if (sample) {
    result.cacheUsage.promptTokens += sample.promptTokens;
    result.cacheUsage.cachedTokens += sample.cachedTokens;
  }
}

async function generateWithOfferedTools(generate, options, offered, forward, result) {
  // Each correction replays the conversation and can consume subscription quota.
  const maxGenerations = 3;
  let request = options.request;
  for (;;) {
    options.signal.throwIfAborted();
    const reply = screenReply(offered);
    let usage, cacheWriteTokens;
    result.generations++;
    try {
      const outcome = await generate({
        ...options, request,
        onPost: () => { result.postAttempts++; },
        onUsage: (report, written) => {
          usage = report;
          cacheWriteTokens = written;
        },
        onChunk: async chunk => {
          const screened = reply.screen(chunk);
          if (screened) await forward(screened);
        },
      });
      if (outcome?.serviceTier) result.serviceTier = outcome.serviceTier;
    } finally {
      // Stream usage is cumulative within a generation; count its last report once.
      addReportedUsage(result, usage);
      if (Number.isFinite(cacheWriteTokens)) {
        result.cacheWriteTokens = (result.cacheWriteTokens ?? 0) + cacheWriteTokens;
      }
    }
    if (!reply.rejected.length) return;
    result.unofferedCalls = (result.unofferedCalls || 0) + reply.rejected.length;
    if (result.generations >= maxGenerations) throw new Error('模型多次调用本轮未提供的工具，已停止自动续写。');
    request = reply.continued(request);
  }
}

// Sends a stable tool list and system prompt, stating changes after the history. The official
// OpenAI Responses API limits the callable tools with `allowed_tools`; other providers are
// told which tools are unavailable, and `offered` lets the route screen calls to them.
// The subscription uses the local tool check during plan-mode workflows.
async function cacheFor(connection, request, effort, stability, cacheScope, stabilityId, sessionId) {
  const key = cacheKeyFor(connection, cacheScope);
  // Some providers route a conversation's calls to one cache only by a session header
  // (`provider-wire.clientHeaders`); the prompt cache key alone lands them on random servers.
  const session = sessionId ? `agy-lab-${digest(cacheScope, connection.model, sessionId)}` : undefined;
  const plain = { request, cache: { key, session } };
  if (!stability) return plain;
  const serverLimitsTools = isOfficialOpenAI(connection) && usesResponses(connection, request, effort);
  const ignorePlainThoughts = usesResponses(connection, request, effort) || usesAnthropic(connection) || usesGemini(connection);
  // A request without tools would be handed the whole list with nothing to restrict it.
  if (!serverLimitsTools && !request.tools?.length) return plain;
  const stable = await stability.apply(stabilityId, request, {
    sessionId, describeUnavailable: !serverLimitsTools, planOnly: false, ignorePlainThoughts,
  });
  if (!stable.allowedTools) return plain;
  return {
    request: stable.request,
    cache: { key, session, allowedTools: serverLimitsTools ? stable.allowedTools : undefined,
      systemUpdate: stable.systemUpdate, historyUpdates: stable.historyUpdates },
    offered: stable.offered,
  };
}

function createNativeRoute({
  listConnections, getConnection, generate, slotTable, signatures, stability,
  onCatalogueSkipped, includeOrchestratorExec = false,
}) {
  const hostStreamRetries = new Map();

  function allowHostStreamRetry(fingerprint) {
    const now = performance.now();
    for (const [key, record] of hostStreamRetries) {
      if (record.expiresAt <= now) hostStreamRetries.delete(key);
    }
    const record = hostStreamRetries.get(fingerprint);
    if (record) {
      if (record.count >= MAX_HOST_STREAM_RETRIES) return false;
      record.count++;
      return true;
    }
    if (hostStreamRetries.size >= MAX_TRACKED_RETRY_KEYS) return false;
    hostStreamRetries.set(fingerprint, { count: 1, expiresAt: now + HOST_RETRY_WINDOW_MS });
    return true;
  }

  function matches(model) {
    // The host keeps its catalogue until restart. Removed Lab IDs still belong to this route.
    return typeof model === 'string' && model.startsWith(MODEL_PREFIX);
  }

  // Resolves with the provider's token usage and the shape of the cacheable prefix, for diagnosis.
  async function handle(envelope, response, { geminiRest = false, cacheSessionId } = {}) {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    let variant, connection, connectionId;
    try {
      variant = resolveVariant(envelope.model, listConnections());
      if (!variant) throw new Error('该模型选项已不可用，请重新选择模型。');
      connection = await getConnection(variant.connectionId, controller.signal);
      connectionId = connectionScope(connection);
    } catch (error) {
      const reason = modelFailureMessage(error, connection?.apiKey);
      writeError(response, 400, variant ? `外部模型 ${variant.label} 无法连接：${reason}` : reason);
      return;
    }
    const provider = connection.label || connection.model;
    const original = structuredClone(envelope.request || {});
    const sessionId = geminiRest ? cacheSessionId : original.sessionId;
    // CLI and desktop expose different tool sets even when they use the same connection.
    // Hidden Orchestrator executor companions also get their own stability/cache scope.
    const cacheScope = variant.orchestratorExec && includeOrchestratorExec ? `executor:${connectionId}` : connectionId;
    const stabilityId = geminiRest ? `cli:${connectionId}` : cacheScope;
    const retryFingerprint = () => digest(stabilityId, connection.model, variant.effort || '',
      variant.serviceTier || '', sessionId || '', original.contents || []);
    let signatureContext, prepared;
    try {
      signatureContext = await signatures.track({
        connectionId, sessionId: original.sessionId, cliReferences: geminiRest,
      }, original.contents);
      prepared = await cacheFor(connection, original, variant.effort, stability, cacheScope, stabilityId, sessionId);
    } catch (error) {
      const reason = error instanceof SyntaxError ? '状态文件不是有效的 JSON' : modelFailureMessage(error, connection.apiKey);
      writeError(response, 500, `无法读取本机模型状态：${reason}`);
      return;
    }
    const { request, cache, offered } = prepared;
    const result = {
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      providerModel: connection.model,
      reasoningEffort: variant.effort,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      shape: prefixShape(request),
      systemUpdate: Boolean(cache.systemUpdate || cache.historyUpdates?.at(-1)?.after === (request.contents?.length ?? 0)),
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 },
    };
    async function forward(chunk) {
      for (const candidate of chunk.candidates || []) {
        const parts = candidate.content?.parts || [];
        await signatureContext.conceal(parts);
        if (geminiRest) {
          for (const part of parts) {
            if (part.thoughtSignature) part.thoughtSignature = Buffer.from(part.thoughtSignature).toString('base64');
          }
        }
      }
      if (!response.headersSent) {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      }
      const payload = geminiRest ? chunk : { response: chunk };
      if (!response.write(`data: ${JSON.stringify(payload)}\r\n\r\n`)) {
        await once(response, 'drain', { signal: controller.signal });
      }
    }
    try {
      await generateWithOfferedTools(generate, {
        connection, request, reasoningEffort: variant.effort, serviceTier: variant.serviceTier,
        signal: controller.signal, cache, canRetryStream: () => !response.headersSent,
      }, offered, forward, result);
      response.end();
    } catch (error) {
      if (controller.signal.aborted) {
        result.cancelled = true;
        return result;
      }
      result.failed = true;
      const message = `外部模型 ${provider} 调用失败：${modelFailureMessage(error, connection.apiKey)}`;
      const retryableStream = error?.transientStreamFailure === true &&
        allowHostStreamRetry(retryFingerprint());
      // A non-retryable status keeps the language server from repeating a billed request.
      if (!response.headersSent) writeError(response, retryableStream ? 503 : 400, message);
      else {
        // Gemini REST reads an SSE data error; resetting the socket makes the CLI resend the POST.
        // Cloud Code reads its JSON error block outside the SSE data field.
        const prefix = geminiRest ? 'data: ' : '';
        response.end(prefix + errorBody(retryableStream ? 503 : 400, message) + '\r\n\r\n');
      }
    }
    return result;
  }

  function rewriteCatalogue(catalogue) {
    const result = injectCatalogue(catalogue, listConnections(), slotTable, { includeOrchestratorExec });
    onCatalogueSkipped?.(result.skipped);
    return result.catalogue;
  }

  return { matches, handle, rewriteCatalogue };
}

module.exports = { createNativeRoute, connectionScope, MAX_HOST_STREAM_RETRIES };
