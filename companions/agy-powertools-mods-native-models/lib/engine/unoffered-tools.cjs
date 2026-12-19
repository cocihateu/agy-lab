// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';

// Providers other than OpenAI have no `allowed_tools`, so a request with the stable tool list
// lets the model call a tool AGY did not offer at this step. Such a call never reaches the
// language server: Lab answers it with an error and asks the model to continue, within the
// same generation request.

const { signatureFor: anthropicSignatureFor, signatureFrom: anthropicSignatureFrom } = require('./anthropic.cjs');
const { geminiSignatureFor, geminiSignatureFrom } = require('./gemini-output.cjs');

const RESPONSES_SIGNATURE_PREFIX = 'agy-openai-reasoning-v1:';

function isResponsesSignature(signature) {
  if (!signature || typeof signature !== 'string') return false;
  try {
    return Buffer.from(signature, 'base64').toString('utf8').startsWith(RESPONSES_SIGNATURE_PREFIX);
  } catch {
    return false;
  }
}

function carryForwardSignature(parts, kept, unoffered) {
  const droppedIdx = parts.findIndex((part) =>
    unoffered.includes(part) && part.thoughtSignature && !isResponsesSignature(part.thoughtSignature));
  if (droppedIdx < 0) return kept;
  const firstKeptCallPos = kept.findIndex((part) => part.functionCall);
  if (firstKeptCallPos < 0) return kept;
  const firstKeptIdx = parts.indexOf(kept[firstKeptCallPos]);
  if (firstKeptIdx < droppedIdx) return kept;

  const droppedSig = parts[droppedIdx].thoughtSignature;
  const keptPart = kept[firstKeptCallPos];
  const droppedAnth = anthropicSignatureFrom(droppedSig);
  const keptAnth = anthropicSignatureFrom(keptPart.thoughtSignature);
  const droppedGem = geminiSignatureFrom(droppedSig);
  const keptGem = geminiSignatureFrom(keptPart.thoughtSignature);
  let nextSig;
  if (droppedAnth && keptAnth) {
    if (droppedAnth.blocks.length > 0 && keptAnth.blocks.length === 0) {
      nextSig = anthropicSignatureFor(droppedAnth.blocks, keptAnth.callId);
    }
  } else if (droppedGem) {
    nextSig = geminiSignatureFor(keptGem || droppedGem);
  } else if (!keptPart.thoughtSignature) {
    nextSig = droppedSig;
  }
  if (!nextSig) return kept;
  const nextKept = [...kept];
  nextKept[firstKeptCallPos] = { ...keptPart, thoughtSignature: nextSig };
  return nextKept;
}

function unavailableResult(part) {
  const { id, name } = part.functionCall;
  return { functionResponse: { id, name, response: { error: `Tool ${name} is not available at this step.` } } };
}

// Screens one reply stream. `screen` returns the chunk to forward, or undefined to hold it.
function screenReply(offered) {
  const said = [];
  const rejected = [];
  return {
    rejected,
    screen(chunk) {
      const candidate = chunk.candidates?.[0];
      if (!offered || !candidate) return chunk;
      const parts = candidate.content?.parts || [];
      const unoffered = parts.filter(part => part.functionCall && !offered.has(part.functionCall.name));
      const kept = parts.filter(part => !unoffered.includes(part));
      if (!unoffered.length || kept.some(part => part.functionCall)) {
        const nextKept = unoffered.length ? carryForwardSignature(parts, kept, unoffered) : kept;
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

module.exports = { screenReply };
