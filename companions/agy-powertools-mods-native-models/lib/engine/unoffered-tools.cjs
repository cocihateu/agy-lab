// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

// Providers other than OpenAI have no `allowed_tools`, so a request with the stable tool list
// lets the model call a tool AGY did not offer at this step. Such a call never reaches the
// language server: Lab answers it with an error and asks the model to continue, within the
// same generation request.

const { signatureFor, signatureFrom } = require('./responses-output.cjs');
const { signatureFor: anthropicSignatureFor, signatureFrom: anthropicSignatureFrom } = require('./anthropic.cjs');
const { geminiSignatureFor, geminiSignatureFrom } = require('./gemini-output.cjs');

function unavailableResult(part) {
  const { id, name } = part.functionCall;
  return { functionResponse: { id, name, response: { error: `Tool ${name} is not available at this step.` } } };
}

function rebaseSignature(partsValues) {
  const openai = [];
  const anthropic = [];
  let gemini;
  for (const signature of partsValues) {
    const openaiMeta = signatureFrom(signature);
    if (openaiMeta?.prefix?.length) openai.push(...openaiMeta.prefix);
    const anthropicMeta = anthropicSignatureFrom(signature);
    if (anthropicMeta?.blocks?.length) anthropic.push(...anthropicMeta.blocks);
    const geminiSig = geminiSignatureFrom(signature);
    if (geminiSig) gemini = geminiSig;
  }
  return { openai, anthropic, gemini };
}

// Preserves reasoning/message prefixes from dropped leading calls on the next kept call.
function filterOfferedParts(parts, permits) {
  const kept = [];
  const pending = { openai: [], anthropic: [], gemini: undefined };
  for (const part of parts) {
    if (part.functionCall && !permits(part.functionCall.name)) {
      const extra = rebaseSignature([part.thoughtSignature]);
      pending.openai.push(...extra.openai);
      pending.anthropic.push(...extra.anthropic);
      if (extra.gemini) pending.gemini = extra.gemini;
      continue;
    }
    if (part.functionCall && (pending.openai.length || pending.anthropic.length || pending.gemini)) {
      const metadata = signatureFrom(part.thoughtSignature);
      if (pending.openai.length && metadata) {
        const prefix = [...pending.openai, ...(metadata.prefix || [])];
        kept.push({ ...part, thoughtSignature: signatureFor(metadata.call, prefix) });
        pending.openai = [];
        continue;
      }
      if (pending.anthropic.length) {
        const anthropicMeta = anthropicSignatureFrom(part.thoughtSignature);
        kept.push({
          ...part,
          thoughtSignature: anthropicSignatureFor(
            [...pending.anthropic, ...(anthropicMeta?.blocks || [])],
            anthropicMeta?.callId ?? part.functionCall.id,
          ),
        });
        pending.anthropic = [];
        continue;
      }
      if (pending.gemini) {
        const sig = geminiSignatureFrom(part.thoughtSignature);
        kept.push({ ...part, thoughtSignature: geminiSignatureFor(sig || pending.gemini) });
        pending.gemini = undefined;
        continue;
      }
    }
    kept.push(part);
  }
  return kept;
}

// Screens one reply stream. `screen` returns the chunk to forward, or undefined to hold it.
function screenReply(offered) {
  const permits = name => !offered || offered.has(name);
  const said = [];
  const rejected = [];
  return {
    rejected,
    screen(chunk) {
      const candidate = chunk.candidates?.[0];
      if (!offered || !candidate) return chunk;
      const parts = candidate.content?.parts || [];
      const unoffered = parts.filter(part => part.functionCall && !permits(part.functionCall.name));
      const kept = parts.filter(part => !unoffered.includes(part));
      if (!unoffered.length || kept.some(part => part.functionCall)) {
        const nextKept = unoffered.length ? filterOfferedParts(parts, permits) : kept;
        said.push(...structuredClone(nextKept.filter(part => !part.functionCall)));
        if (!unoffered.length) return chunk;
        return { ...chunk, candidates: [{ ...candidate, content: { ...candidate.content, parts: nextKept } }] };
      }
      // Only unoffered calls: the reply goes on after Lab's answer, so its finish is held.
      said.push(...structuredClone(kept));
      rejected.push(...structuredClone(unoffered));
      return undefined;
    },
    // The request that continues the reply after the unoffered calls were answered.
    continued(request) {
      return {
        ...request,
        contents: [
          ...(request.contents || []),
          { role: 'model', parts: [...said, ...rejected] },
          { role: 'user', parts: rejected.map(unavailableResult) },
        ],
      };
    },
  };
}

module.exports = { screenReply, filterOfferedParts };
