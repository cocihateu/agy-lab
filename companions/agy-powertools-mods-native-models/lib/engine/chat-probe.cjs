// Derived from agy-lab; MIT, Copyright (c) 2026 Fanch-hui. See THIRD_PARTY_NOTICES.md.
'use strict';
const { generate } = require('./provider.cjs');
async function probeChat(connection, signal, { reasoningEffort } = {}) {
 let text = '';
 await generate({ connection, signal, reasoningEffort, request: { contents: [{role:'user',parts:[{text:'Reply with OK.'}]}] }, onChunk(chunk) { for (const part of chunk.candidates?.[0]?.content?.parts || []) if (part.text && !part.thought) text += part.text; } });
 if (!text.trim()) throw new Error('服务没有返回文本。');
 return text.trim().slice(0,200);
}
module.exports = { probeChat };
