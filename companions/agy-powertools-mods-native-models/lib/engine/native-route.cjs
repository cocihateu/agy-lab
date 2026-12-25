// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

// Serves language-server generation requests for external models. The request is rebuilt
// from the inner Gemini-format body only: the Cloud Code wrapper (project, labels, user agent)
// and every incoming header are dropped, and the provider is called with its own credential.
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { MODEL_PREFIX, injectCatalogue, resolveVariant } = require('./native-models.cjs');
const { createWireCacheObserver } = require('./wire-cache-observer.cjs');
const { prefixShape, digest } = require('./prefix-shape.cjs');
const { usesResponses, usesAnthropic, usesGemini, isOfficialOpenAI } = require('./reasoning.cjs');
const { screenReply, isPlanningTurn, restrictPlanningTools } = require('./unoffered-tools.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { cacheSample } = require('./provider-usage.cjs');
const { normalizeBaseUrl } = require('./provider-wire.cjs');
const { createDeepSeekToolHistory } = require('./deepseek-tool-history.cjs');
const { adaptHistoryAttachments } = require('./history-attachments.cjs');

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

function declaredToolNames(request) {
  const names = new Set();
  for (const group of request?.tools || []) {
    for (const declaration of group?.functionDeclarations || []) {
      if (typeof declaration?.name === 'string' && declaration.name) names.add(declaration.name);
    }
  }
  return names;
}

function callableToolNames(request) {
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.mode === 'NONE') return new Set();
  if (request.tools == null && !calling?.allowedFunctionNames?.length) return undefined;
  const names = declaredToolNames(request);
  if (!calling?.allowedFunctionNames?.length) return names;
  const requested = new Set(calling.allowedFunctionNames);
  return new Set([...names].filter(name => requested.has(name)));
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

async function generateWithOfferedTools(generate, options, createReply, forward, result, history) {
  // Each correction replays the conversation and can consume subscription quota.
  const maxGenerations = 3;
  let request = history?.request ?? options.request;
  for (;;) {
    options.signal.throwIfAborted();
    let reply = createReply();
    let usage, cacheWriteTokens, status;
    const flushAttemptUsage = () => {
      addReportedUsage(result, usage);
      if (Number.isFinite(cacheWriteTokens)) {
        result.cacheWriteTokens = (result.cacheWriteTokens ?? 0) + cacheWriteTokens;
      }
      usage = undefined;
      cacheWriteTokens = undefined;
    };
    const baseCanRetry = options.canRetryStream;
    result.generations++;
    try {
      const outcome = await generate({
        ...options, request,
        canRetryStream: () => !reply.blocked && (baseCanRetry ? baseCanRetry() : true),
        onPost: () => {
          status = undefined;
          flushAttemptUsage();
          result.postAttempts++;
          options.wire?.post();
          // A failed attempt may have held an unoffered tool call without forwarding it.
          if (reply.rejected.length || reply.dropped) reply = createReply();
        },
        onTransportFailure: info => {
          if (info?.stage === 'http_response') status = info.httpStatus;
          options.onTransportFailure?.(info);
        },
        onUsage: (report, written) => {
          usage = report;
          cacheWriteTokens = written;
        },
        onChunk: async chunk => {
          options.wire?.chunk(chunk);
          const screened = reply.screen(chunk);
          if (!screened) return;
          await forward(screened);
          history?.remember(screened);
        },
      });
      if (outcome?.serviceTier) result.serviceTier = outcome.serviceTier;
    } catch (error) {
      const recovery = history?.recover(request, error, status ?? error?.httpStatus ?? error?.status);
      const canRetry = baseCanRetry ? baseCanRetry() : true;
      if (!recovery || !canRetry || options.signal.aborted) throw error;
      request = recovery;
      continue;
    } finally {
      // Stream usage is cumulative within a POST; count its last report once.
      flushAttemptUsage();
      const unoffered = reply.rejected.length + reply.dropped;
      if (unoffered) result.unofferedCalls = (result.unofferedCalls || 0) + unoffered;
    }
    if (reply.blocked) throw new Error('模型只返回了本轮未提供的工具，已停止执行。');
    if (!reply.rejected.length) return;
    if (result.generations >= maxGenerations) throw new Error('模型多次调用本轮未提供的工具，已停止自动续写。');
    request = reply.continued(request);
  }
}

// Sends a stable per-session tool list and system prompt, stating changes after the history.
// Official OpenAI Responses limits callable tools with `allowed_tools`; other providers are
// told which tools are unavailable, and `offered` lets the route screen calls to them.
async function cacheFor(connection, request, effort, stability, scope, requestType) {
  const { connectionId, stabilityId, sessionId } = scope;
  // Some providers route a conversation's calls to one cache only by a session header
  // (`provider-wire.clientHeaders`); scoping `prompt_cache_key` to the session as well avoids
  // single-key spillover on OpenAI and single-account pinning on relay pools.
  const session = sessionId ? `agy-lab-${digest(connectionId, connection.model, sessionId)}` : undefined;
  const key = session ?? `agy-lab-${digest(connectionId, connection.model)}`;
  const plain = { request, cache: { key, session } };
  if (!stability) return plain;
  const responses = usesResponses(connection, request, effort);
  const ignorePlainThoughts = responses || usesAnthropic(connection) || usesGemini(connection);
  const serverLimitsTools = isOfficialOpenAI(connection) && responses;
  // A request without tools would be handed the whole list with nothing to restrict it,
  // unless a warm checkpoint reuses the active session's tool table with mode NONE.
  if (!serverLimitsTools && !request.tools?.length && requestType !== 'checkpoint') return plain;
  const stable = await stability.apply(stabilityId, request, {
    sessionId, requestType, describeUnavailable: !serverLimitsTools, ignorePlainThoughts,
  });
  if (!stable.allowedTools) return plain;
  return {
    request: stable.request,
    cache: { key, session, allowedTools: serverLimitsTools ? stable.allowedTools : undefined,
      historyUpdates: stable.historyUpdates },
    offered: stable.offered,
    diagnostics: stable.diagnostics,
  };
}

function createNativeRoute({
  listConnections, getConnection, generate, slotTable, signatures, stability,
  onCatalogueSkipped, includeOrchestratorExec = false,
}) {
  const observeWire = createWireCacheObserver();
  const hostStreamRetries = new Map();
  const deepSeekHistory = createDeepSeekToolHistory();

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
    const hostRequest = structuredClone(envelope.request || {});
    const hostTools = callableToolNames(hostRequest);
    const planning = isPlanningTurn(hostRequest, hostTools);
    const original = planning ? restrictPlanningTools(hostRequest, hostTools) : hostRequest;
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
        connectionId, sessionId: geminiRest ? original.sessionId : sessionId, cliReferences: geminiRest,
      }, original.contents);
      adaptHistoryAttachments(original.contents, variant.supportsImages === true);
      prepared = await cacheFor(connection, original, variant.effort, stability,
        { connectionId: cacheScope, stabilityId, sessionId }, envelope.requestType);
    } catch (error) {
      const reason = error instanceof SyntaxError ? '状态文件不是有效的 JSON' : modelFailureMessage(error, connection.apiKey);
      writeError(response, 500, `无法读取本机模型状态：${reason}`);
      return;
    }
    const { request, cache, offered, diagnostics } = prepared;
    const lastUpdate = cache.historyUpdates?.at(-1);
    const systemUpdate = lastUpdate?.after === (request.contents?.length ?? 0);
    const result = {
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      providerModel: connection.model,
      reasoningEffort: variant.effort,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      contentsCount: diagnostics?.contentsCount ?? (original.contents?.length ?? 0),
      ...(diagnostics?.matchedPrefixCount !== undefined ? { matchedPrefixCount: diagnostics.matchedPrefixCount } : {}),
      ...(diagnostics?.stabilityResetReason ? { stabilityResetReason: diagnostics.stabilityResetReason } : {}),
      shape: prefixShape(request),
      systemUpdate,
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 },
    };
    const allowed = offered ?? (planning ? callableToolNames(original) : hostTools);
    const phaseTools = {};
    const createReply = () => screenReply(allowed, { mayCorrect: Boolean(offered), phaseTools, planning });
    const wire = observeWire(result, sessionId ? digest(stabilityId, sessionId, connection.model) : undefined);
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
        signal: controller.signal, cache, wire, canRetryStream: () => !response.headersSent,
        onResponseHeaders: headers => { wire.headers(headers); },
      }, createReply, forward, result, deepSeekHistory(connection, request, variant.effort,
        [stabilityId, cacheScope, sessionId || original.sessionId, variant.effort]));
      response.end();
      if (hostStreamRetries.size) hostStreamRetries.delete(retryFingerprint());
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
    } finally {
      if (Object.keys(phaseTools).length) result.phaseTools = phaseTools;
    }
    return result;
  }

  function rewriteCatalogue(catalogue) {
    const result = injectCatalogue(catalogue, listConnections(), slotTable, { includeOrchestratorExec });
    onCatalogueSkipped?.(result.skipped);
    return result.catalogue;
  }

  return { matches, handle, rewriteCatalogue, modelPrefix: MODEL_PREFIX };
}

module.exports = { createNativeRoute, connectionScope, MAX_HOST_STREAM_RETRIES };
