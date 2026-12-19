// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

// Tool definitions keep their first-seen order across calls; the host still controls which
// tools can be called on each step. Instruction changes belong to the individual conversation.
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { prepareInstructions } = require('./prompt-history.cjs');

const TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TOOL_SEEN_WRITE_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 100;

function updateTools(catalog, declarations, now, persistSeen = false) {
  let changed = false;
  for (const declaration of declarations) {
    const entry = catalog.find(item => item.declaration.name === declaration.name);
    if (!entry) {
      catalog.push({ declaration, seenAt: now });
      changed = true;
      continue;
    }
    // Shared catalogues are reloaded on each call. Renew active tools before another
    // terminal expires them, even if their definition has not changed.
    if (persistSeen && now - entry.seenAt >= TOOL_SEEN_WRITE_INTERVAL) changed = true;
    if (!isDeepStrictEqual(entry.declaration, declaration)) {
      entry.declaration = declaration;
      changed = true;
    }
    entry.seenAt = now;
  }
  const entries = catalog.filter(item => now - item.seenAt <= TOOL_TTL_MS);
  return { entries, changed: changed || entries.length !== catalog.length };
}

class PromptStability {
  constructor(file, withLock) {
    this.file = file;
    this.withLock = withLock;
    this.catalogs = this.readCatalogs();
    this.sessions = new Map();
  }

  readCatalogs() {
    return this.file && fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  // Returns the stable tool list for a connection after merging the tools of this request.
  stableTools(connectionId, declarations, now = Date.now()) {
    const { entries, changed } = updateTools(this.catalogs[connectionId] || [], declarations, now, this.withLock);
    this.catalogs[connectionId] = entries;
    if (changed) this.save();
    return entries.map(item => item.declaration);
  }

  // Rewrites a Gemini-format request for OpenAI's cache and returns what the provider
  // request needs: the tool names AGY offered and the optional system update.
  apply(connectionId, request, options = {}) {
    if (!this.withLock || options.planOnly) return this.applyRequest(connectionId, request, options);
    return this.withLock(this.file, () => {
      // Separate terminal processes share tool order, but each keeps its own live conversations.
      this.catalogs = this.readCatalogs();
      return this.applyRequest(connectionId, request, options);
    });
  }

  applyRequest(connectionId, request, { describeUnavailable = false, planOnly = false, ignorePlainThoughts = false, sessionId = request.sessionId }) {
    const offered = (request.tools || []).flatMap(group => group.functionDeclarations || []);
    if ((request.tools || []).some(group => !Array.isArray(group.functionDeclarations))) return { request };
    const planTools = offered.some(tool => tool.name === 'enter_plan_mode' || tool.name === 'exit_plan_mode');
    if (planOnly && !(sessionId && planTools)) return { request };
    const calling = request.toolConfig?.functionCallingConfig;
    let allowedTools = offered.map(tool => tool.name);
    let toolConfig = request.toolConfig;
    if (describeUnavailable && calling?.allowedFunctionNames?.length) {
      allowedTools = allowedTools.filter(name => calling.allowedFunctionNames.includes(name));
      if (!allowedTools.length) return { request };
      // Lab enforces this intersection locally. Forwarding the list as well would filter
      // Chat's definitions a second time or send an unsupported allowed_tools to a gateway.
      const { allowedFunctionNames, ...rest } = calling;
      toolConfig = { ...toolConfig, functionCallingConfig: rest };
    }
    if (describeUnavailable && calling?.mode === 'NONE') allowedTools = [];
    // Auxiliary generations can share an executor's session ID and omit both mode tools.
    const session = this.sessionFor(connectionId, sessionId, planTools);
    let tools;
    if (planOnly) {
      // A subscription must not replay tool definitions from another conversation.
      // Keep them in the same bounded session state as the matching instructions.
      const { entries } = updateTools(session.tools || [], offered, Date.now());
      session.tools = entries;
      tools = entries.map(item => item.declaration);
    } else {
      tools = this.stableTools(connectionId, offered);
    }
    const allowed = new Set(allowedTools);
    const unavailable = describeUnavailable ? tools.map(tool => tool.name).filter(name => !allowed.has(name)) : [];
    const stable = prepareInstructions(session, request, { planTools, unavailable, normalizeToolJson: planOnly, ignorePlainThoughts });
    return {
      request: {
        ...request, systemInstruction: stable.systemInstruction, toolConfig,
        tools: tools.length ? [{ functionDeclarations: tools }] : undefined,
      },
      allowedTools, systemUpdate: stable.update, historyUpdates: stable.historyUpdates,
      offered: describeUnavailable && (planTools || unavailable.length) ? allowed : undefined,
    };
  }

  sessionFor(connectionId, sessionId, planTools) {
    if (!sessionId) return;
    const key = JSON.stringify([connectionId, sessionId, planTools]);
    const session = this.sessions.get(key) || {};
    this.sessions.delete(key);
    this.sessions.set(key, session);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    return session;
  }

  save() {
    if (!this.file) return;
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.catalogs) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      // The catalogue only improves caching; a failed write must not interrupt the request.
      console.error('无法保存外部模型工具目录：', error.message);
    }
  }
}

module.exports = { PromptStability };
