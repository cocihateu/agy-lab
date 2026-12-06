'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generateResponses, requestFor } = require('../lab/responses.cjs');

async function serverFor(handler, context) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function sendEvents(response, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const bytes = Buffer.from(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''));
  for (let index = 0; index < bytes.length; index += 11) response.write(bytes.subarray(index, index + 11));
  response.end();
}

test('streams tool calls and replays encrypted reasoning with tool results', async context => {
  const received = [];
  const reasoning = { id: 'rs_test', type: 'reasoning', summary: [], encrypted_content: 'opaque' };
  const priorMessage = { id: 'msg_test', type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: '先读文件。', annotations: [] }] };
  const baseUrl = await serverFor(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    received.push({
      path: request.url,
      authorization: request.headers.authorization,
      googleKey: request.headers['x-goog-api-key'],
      payload: JSON.parse(Buffer.concat(body).toString()),
    });
    if (received.length === 1) {
      sendEvents(response, [{ type: 'response.output_text.delta', delta: '先读文件。' }, {
        type: 'response.completed',
        response: { status: 'completed', output: [reasoning, priorMessage, {
          id: 'fc_test', type: 'function_call', call_id: 'call_test', name: 'read_file',
          arguments: '{"path":"sample.txt"}',
        }] },
      }]);
      return;
    }
    sendEvents(response, [
      { type: 'response.output_text.delta', delta: '完成' },
      { type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] },
      ], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13,
        input_tokens_details: { cached_tokens: 8 } } } },
    ]);
  }, context);
  const connection = { baseUrl, model: 'gpt-6-luna', apiKey: 'provider-key' };
  const request = {
    systemInstruction: { parts: [{ text: 'Follow the plan.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Read the sample.' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: {
      type: 'OBJECT', properties: { path: { type: 'STRING' } },
    } }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY' } },
  };
  const chunks = [];
  await generateResponses({ connection, request, reasoningEffort: 'high', onChunk: chunk => chunks.push(chunk) });
  const call = chunks[1].candidates[0].content.parts[0];
  assert.deepEqual(call.functionCall, { id: 'call_test', name: 'read_file', args: { path: 'sample.txt' } });
  assert.equal(typeof call.thoughtSignature, 'string');

  // AGY preserves thoughtSignature, but strips IDs from calls and results.
  delete call.functionCall.id;
  const followUp = {
    ...request,
    contents: [...request.contents, { role: 'model', parts: [{ text: '先读文件。' }] },
      { role: 'model', parts: [call] }, { role: 'user', parts: [{
      functionResponse: { name: 'read_file', response: { content: 'sample text' } },
    }] }],
    toolConfig: { functionCallingConfig: { mode: 'NONE' } },
  };
  const followUpChunks = [];
  await generateResponses({
    connection, request: followUp, reasoningEffort: 'high', cache: { key: 'agy-lab-test' },
    onChunk: chunk => followUpChunks.push(chunk),
  });
  assert.equal(received[0].path, '/v1/responses');
  assert.equal(received[0].authorization, 'Bearer provider-key');
  assert.equal(received[0].googleKey, undefined);
  assert.deepEqual(received[0].payload.reasoning, { effort: 'high' });
  assert.equal(received[0].payload.store, false);
  assert.equal(received[0].payload.parallel_tool_calls, false);
  assert.equal(received[0].payload.tools[0].parameters.properties.path.type, 'string');
  assert.equal(received[0].payload.tool_choice, 'required');
  assert.deepEqual(received[1].payload.input.slice(-4), [
    reasoning,
    priorMessage,
    { id: 'fc_test', type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{"path":"sample.txt"}' },
    { type: 'function_call_output', call_id: 'call_test', output: '{"content":"sample text"}' },
  ]);
  assert.equal(received[1].payload.tool_choice, 'none');
  assert.equal(followUpChunks[0].candidates[0].content.parts[0].text, '完成');
  assert.equal(followUpChunks[1].candidates[0].finishReason, 'STOP');
  assert.equal(followUpChunks[2].usageMetadata.totalTokenCount, 13);
  assert.equal(followUpChunks[2].usageMetadata.cachedContentTokenCount, 8);
  assert.equal(received[0].payload.prompt_cache_key, undefined);
  assert.equal(received[1].payload.prompt_cache_key, 'agy-lab-test');
});

test('reports an unfinished response stream', async context => {
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    sendEvents(response, [{ type: 'response.output_text.delta', delta: 'partial' }]);
  }, context);
  await assert.rejects(generateResponses({
    connection: { baseUrl, model: 'gpt-6-luna' },
    request: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] },
    onChunk() {},
  }), /before a finish event/);
});

function mockSubscription(context, replies, onChunk = () => {}) {
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(JSON.parse(options.body).stream, true);
    return replies.shift();
  });
  return () => generateResponses({
    connection: { model: 'gpt-6.2-sol', authType: 'siwc' },
    request: {
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }],
    },
    onChunk,
  });
}

function subscriptionSse(body, contentType = 'text/event-stream') {
  return new Response(body, { headers: { 'content-type': contentType } });
}

function replyParts(chunks) {
  return chunks.flatMap(chunk => chunk.candidates?.[0].content.parts ?? []);
}

test('finishes at the Responses terminal event and preserves split usage without double counting reasoning', { timeout: 2000 }, async t => {
  const frames = [
    { type: 'response.in_progress', response: { usage: { input_tokens: 21117, output_tokens: 10,
      input_tokens_details: { cached_tokens: 11003, cache_write_tokens: 1000 } } } },
    { type: 'response.completed', response: { status: 'completed', output: [],
      usage: { output_tokens: 1702, total_tokens: 22819, output_tokens_details: { reasoning_tokens: 1301 } } } },
  ];
  let closed = false;
  let posts = 0;
  t.mock.method(globalThis, 'fetch', () => {
    posts++;
    return subscriptionSse(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')));
        // The server keeps the connection open after its complete terminal event.
      },
      cancel() { closed = true; },
    }));
  });
  const chunks = [];
  let reported;
  const outcome = await generateResponses({
    connection: { model: 'fixture', authType: 'siwc' }, request: { contents: [] },
    onChunk: chunk => chunks.push(chunk), onUsage: counts => { reported = counts; },
  });
  assert.equal(posts, 1);
  assert.equal(closed, true);
  assert.equal(chunks[0].candidates[0].finishReason, 'STOP');
  assert.deepEqual(chunks[1].usageMetadata, {
    promptTokenCount: 21117, cachedContentTokenCount: 11003, candidatesTokenCount: 401,
    thoughtsTokenCount: 1301, totalTokenCount: 22819,
  });
  assert.equal(reported.outputTokenCount, 1702);
  assert.equal(outcome.cacheWriteTokens, 1000);
});

test('keeps a resumed subscription prefix stable when the host reorders structured tool fields', async context => {
  const payloads = [];
  const privateReasoning = { type: 'reasoning', encrypted_content: 'fixture-reasoning', summary: [] };
  const providerCall = { type: 'function_call', call_id: 'call_sample', name: 'read_file', arguments: '{ "z": 1, "a": 2 }' };
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const sequence = payloads.push(JSON.parse(options.body));
    return Response.json({ status: 'completed', output: sequence === 1 ? [privateReasoning, providerCall] : [] });
  });
  const connection = { model: 'gpt-6.2-sol', authType: 'siwc' };
  const tools = [{ functionDeclarations: [{ name: 'read_file' }] }];
  const source = 'Code and notes.\n'.repeat(12_000);
  const arrayResult = [{ z: 1, a: 2 }, '  second item  '];
  const history = (args, response) => [
    { role: 'user', parts: [{ text: 'Review the file.' }] },
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args } }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response } }] },
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: arrayResult } }] },
    { role: 'user', parts: [{ text: source }] },
  ];
  const chunks = [];
  await generateResponses({ connection, request: { tools, contents: history(
    { z: 1, a: { path: 'sample.txt', limit: 20 } },
    { meta: { path: 'sample.txt', lines: 5 }, snippets: [{ z: 1, a: 2 }, '  unchanged text  '] },
  ) }, onChunk: chunk => chunks.push(chunk) });
  const [call] = replyParts(chunks);
  delete call.functionCall.id;
  const result = '{ "z": 1, "a": 2 }';
  await generateResponses({ connection, request: { tools, contents: [
    ...history({ a: { limit: 20, path: 'sample.txt' }, z: 1 },
      { snippets: [{ a: 2, z: 1 }, '  unchanged text  '], meta: { lines: 5, path: 'sample.txt' } }),
    { role: 'model', parts: [call] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: result } }] },
  ] }, onChunk() {} });
  const [first, next] = payloads.map(payload => payload.input);
  assert.ok(JSON.stringify(next.slice(0, first.length)) === JSON.stringify(first), 'old history is an identical wire prefix');
  assert.equal(first.at(-2).output, JSON.stringify(arrayResult));
  assert.deepEqual(next.slice(first.length), [
    privateReasoning, providerCall, { type: 'function_call_output', call_id: providerCall.call_id, output: result },
  ]);
});

test('delivers a complete subscription JSON response once, with its tool call and usage', async context => {
  const chunks = [];
  const reply = {
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: '先读文件。' },
      { type: 'refusal', refusal: '文件内容不便披露。' },
    ] }, { type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{}' }],
    usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
  };
  const send = mockSubscription(context, [Response.json(reply)], chunk => chunks.push(chunk));
  await send();
  const parts = replyParts(chunks);
  assert.deepEqual(parts.map(part => part.text).filter(Boolean), ['先读文件。', '文件内容不便披露。']);
  assert.deepEqual(parts.flatMap(part => part.functionCall ? [part.functionCall] : []), [
    { id: 'call_test', name: 'read_file', args: {} },
  ]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['STOP']);
  assert.deepEqual(chunks.flatMap(chunk => chunk.usageMetadata?.totalTokenCount ?? []), [13]);
});

test('preserves partial subscription JSON text and skips unfinished tool calls', async context => {
  const chunks = [];
  const reply = {
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partial' }] },
      { type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{' }],
  };
  const send = mockSubscription(context, [Response.json(reply)], chunk => chunks.push(chunk));
  await send();
  assert.deepEqual(replyParts(chunks), [{ text: 'Partial' }]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['MAX_TOKENS']);
});

test('uses the SSE event name when subscription data omits its type, with no repeated text', async context => {
  const chunks = [];
  const response = { status: 'completed', output: ['正在检查。', '已完成'].map(text => ({
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
  })) };
  const body = 'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"正在检查。"}\n\n' +
    `event: response.completed\ndata: ${JSON.stringify({ response })}`;
  const send = mockSubscription(context, [subscriptionSse(body, 'application/json')], chunk => chunks.push(chunk));
  await send();
  assert.deepEqual(replyParts(chunks), [{ text: '正在检查。' }, { text: '已完成' }]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['STOP']);
});

test('preserves explicit subscription failures in JSON and SSE with HTTP 200', async context => {
  const error = { code: 'model_not_found', message: 'Model retired', request_id: 'req_fixture', detailIgnored: 'private-detail' };
  const payload = { error, output: [{ text: 'private-output' }] };
  const replies = [
    Response.json(payload),
    subscriptionSse(`data: ${JSON.stringify(payload)}\n\n`),
    subscriptionSse(`event: error\ndata: ${JSON.stringify(error)}\n\n`),
  ];
  const send = mockSubscription(context, [...replies]);
  for (const reply of replies) {
    await assert.rejects(send(), failure => {
      assert.match(failure.message, /此模型不可用.*HTTP 200.*code=model_not_found.*request_id=req_fixture.*Model retired/);
      assert.doesNotMatch(failure.message, /private-|before a finish event/);
      return true;
    }, reply.headers.get('content-type'));
  }
});

test('distinguishes subscription stream EOF, the done sentinel, and a non-stream HTML response', async context => {
  const cases = [
    [subscriptionSse('data: {"type":"response.created","response":{"input":"private-prompt"}}\n\n'),
      [/before a finish event/, /format=SSE/, /last_event=response\.created/, /end=EOF/]],
    [subscriptionSse('data: {"type":"private-custom-event"}\n\n'), [/last_event=unknown/, /end=EOF/]],
    [subscriptionSse('data: [DONE]\n\n'),
      [/before a finish event/, /format=SSE/, /last_event=none/, /end=\[DONE\]/]],
    [new Response(''), [/format=empty/, /end=EOF/]],
    [new Response('<html><body>private-page</body></html>', { headers: { 'content-type': 'text/html' } }),
      [/format=HTML/]],
  ];
  const send = mockSubscription(context, cases.map(([reply]) => reply));
  for (const [, diagnostics] of cases) {
    await assert.rejects(send(), error => {
      for (const diagnostic of diagnostics) assert.match(error.message, diagnostic);
      assert.doesNotMatch(error.message, /private-/);
      return true;
    });
  }
});

test('does not execute a tool call from a token-limited incomplete response', async context => {
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    sendEvents(response, [{ type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{
        type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{}',
      }],
    } }]);
  }, context);
  const chunks = [];
  await generateResponses({
    connection: { baseUrl, model: 'gpt-6-luna' }, request: { contents: [] },
    onChunk: chunk => chunks.push(chunk),
  });
  assert.deepEqual(chunks[0].candidates[0].content.parts, []);
  assert.equal(chunks[0].candidates[0].finishReason, 'MAX_TOKENS');
});

test('sends compatible providers plain Responses requests and skips what cannot be replayed', async context => {
  const received = [];
  const baseUrl = await serverFor(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    received.push(JSON.parse(Buffer.concat(body).toString()));
    sendEvents(response, [
      { type: 'response.reasoning_text.delta', delta: '想一想' },
      { type: 'response.completed', response: { status: 'completed', output: [
        { id: 'rs_plain', type: 'reasoning', content: [{ type: 'reasoning_text', text: '想一想' }] },
        { id: 'ws_1', type: 'web_search_call', status: 'completed' },
        { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
      ] } },
    ]);
  }, context);
  const connection = { baseUrl, model: 'glm-5.3', apiKey: 'provider-key', wireApi: 'responses' };
  const request = {
    contents: [{ role: 'user', parts: [{ text: 'Read a.txt.' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }],
  };
  const chunks = [];
  await generateResponses({ connection, request, serviceTier: 'fast', cache: { key: 'agy-lab-test' },
    onChunk: chunk => chunks.push(chunk) });
  assert.equal(received[0].include, undefined);
  assert.equal(received[0].prompt_cache_key, undefined);
  assert.equal(received[0].service_tier, undefined);
  assert.equal(received[0].store, false);
  assert.deepEqual(chunks[0].candidates[0].content.parts[0], { text: '想一想', thought: true });
  const call = chunks[1].candidates[0].content.parts[0];
  assert.deepEqual(call.functionCall, { id: 'call_1', name: 'read_file', args: { path: 'a.txt' } });

  delete call.functionCall.id;
  await generateResponses({
    connection, onChunk: () => {},
    request: { ...request, contents: [...request.contents, { role: 'model', parts: [call] }, { role: 'user', parts: [{
      functionResponse: { name: 'read_file', response: { content: 'text' } },
    }] }] },
  });
  assert.deepEqual(received[1].input.slice(-2), [
    { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call_output', call_id: 'call_1', output: '{"content":"text"}' },
  ]);
});

test('states host updates to compatible providers as a user message', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  const update = { systemUpdate: 'Note from the host application.' };
  assert.equal(requestFor({ model: 'glm-5.3', wireApi: 'responses' }, request, undefined, update).input.at(-1).role, 'user');
  assert.equal(requestFor({ model: 'gpt-5.4' }, request, undefined, update).input.at(-1).role, 'developer');
});

test('replays a reply that continued after a rejected tool call and reached the host as one message', () => {
  const call = { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' };
  const prefix = [{ type: 'reasoning', encrypted_content: 'state' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reading instead.' }] }];
  const thoughtSignature = Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({ call, prefix })).toString('base64');
  const history = text => ({ contents: [
    { role: 'user', parts: [{ text: 'Go.' }] },
    { role: 'model', parts: [...text.map(part => ({ text: part })), { functionCall: { id: 'call_1', name: 'read_file', args: {} }, thoughtSignature }] },
    { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'read_file', response: {} } }] },
  ] });
  const connection = { model: 'gpt-6.2-sol', authType: 'siwc' };
  assert.deepEqual(requestFor(connection, history(['I will edit. ', 'Reading instead.']), 'low').input, [
    { role: 'user', content: 'Go.' }, { role: 'assistant', content: 'I will edit. ' },
    ...prefix, call, { type: 'function_call_output', call_id: 'call_1', output: '{}' },
  ]);
  assert.throws(() => requestFor(connection, history(['Something else.']), 'low'), /Cannot replay/);
});


const { isUnsupportedForcedToolChoiceError, withoutForcedToolChoice } = require('../lab/provider-wire.cjs');

test('forced choice helpers are pure and reject unrelated/nonforced failures', () => {
  const message = '林夕 CC: claude-opus-5-5 does not support forced tool_choice; use auto or none';
  assert.equal(isUnsupportedForcedToolChoiceError(400, new Error(message)), true);
  assert.equal(isUnsupportedForcedToolChoiceError(422, new Error(message)), true);
  for (const status of [401, 403, 429, 500]) assert.equal(isUnsupportedForcedToolChoiceError(status, new Error(message)), false);
  for (const message of ['unsupported response format', 'tool_choice failed', 'Invalid request body']) {
    assert.equal(isUnsupportedForcedToolChoiceError(400, new Error(message)), false);
  }
  for (const payload of [null, undefined, 42, 'required', true]) assert.equal(withoutForcedToolChoice(payload), null);
  for (const quote of ["'", '"', '`']) assert.equal(isUnsupportedForcedToolChoiceError(400, new Error(`tool_choice: use ${quote}auto${quote}`)), true);
  const tools = [{ type: 'function', name: 'read' }, { type: 'function', function: { name: 'write' } }];
  for (const choice of ['auto', 'none', undefined, { type: 'allowed_tools', mode: 'auto', tools: [] }]) {
    assert.equal(withoutForcedToolChoice({ tools, tool_choice: choice }), null);
  }
  for (const [choice, expected] of [
    ['required', tools],
    [{ type: 'allowed_tools', mode: 'required', tools: [{ name: 'write' }] }, [tools[1]]],
    [{ type: 'function', name: 'read' }, [tools[0]]],
    [{ type: 'function', function: { name: 'write' } }, [tools[1]]],
  ]) {
    const payload = { tools, tool_choice: choice, model: 'model', stream: true };
    const before = JSON.stringify(payload);
    const fallback = withoutForcedToolChoice(payload);
    assert.equal(JSON.stringify(payload), before);
    assert.notEqual(fallback, payload);
    assert.equal(Object.hasOwn(fallback, 'tool_choice'), false);
    assert.deepEqual(fallback.tools, expected);
    assert.equal(fallback.model, 'model');
    assert.equal(fallback.stream, true);
  }
});

for (const restricted of [false, true]) {
  test(`Responses forced choice fallback preserves ${restricted ? 'allowed tool restriction' : 'required tools'}`, async context => {
    const received = [], authorizations = [];
    let posts = 0;
    const baseUrl = await serverFor(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      received.push(JSON.parse(raw));
      authorizations.push(request.headers.authorization);
      if (received.length === 1) {
        response.writeHead(422, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'tool choice required is unsupported; use auto' } }));
      } else {
        sendEvents(response, [{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }] } }]);
      }
    }, context);
    const request = {
      contents: [{ role: 'user', parts: [{ text: 'read' }] }],
      tools: [{ functionDeclarations: [{ name: 'read' }, { name: 'write' }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', ...(restricted ? { allowedFunctionNames: ['read'] } : {}) } },
    };
    const before = JSON.stringify(request), chunks = [];
    await generateResponses({ connection: { baseUrl, model: 'claude-opus-5-5', wireApi: 'responses', apiKey: 'test-provider-key' }, request,
      signal: AbortSignal.timeout(5000), onPost: () => posts++, onChunk: value => chunks.push(value) });
    assert.equal(posts, 2);
    assert.equal(received.length, 2);
    assert.deepEqual(authorizations, ['Bearer test-provider-key', 'Bearer test-provider-key']);
    assert.equal(JSON.stringify(request), before);
    assert.equal(Object.hasOwn(received[1], 'tool_choice'), false);
    assert.deepEqual(received[1].tools.map(tool => tool.name), restricted ? ['read'] : ['read', 'write']);
    const { tool_choice, tools, ...initialRest } = received[0];
    const { tools: fallbackTools, ...fallbackRest } = received[1];
    assert.deepEqual(fallbackRest, initialRest);
    assert.match(JSON.stringify(chunks), /OK/);
    assert.equal(restricted ? received[0].tool_choice.mode : received[0].tool_choice, 'required');
  });
}

for (const [mode, message, expectedPosts] of [
  ['ANY', 'Invalid request body', 1],
  ['AUTO', 'tool_choice unsupported; use auto', 1],
  ['NONE', 'tool_choice unsupported; use auto', 1],
  ['ANY', 'tool_choice unsupported; use auto', 2],
]) {
  test(`Responses ${mode} HTTP 400 is bounded to ${expectedPosts} posts: ${message}`, async context => {
    let posts = 0;
    const baseUrl = await serverFor(async (request, response) => {
      for await (const chunk of request) {}
      posts++;
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message } }));
    }, context);
    await assert.rejects(generateResponses({ connection: { baseUrl, model: 'claude-opus-5-5', wireApi: 'responses' },
      request: { contents: [{ role: 'user', parts: [{ text: 'read' }] }], tools: [{ functionDeclarations: [{ name: 'read' }] }], toolConfig: { functionCallingConfig: { mode } } },
      signal: AbortSignal.timeout(5000), onChunk() {} }), /HTTP 400/);
    assert.equal(posts, expectedPosts);
  });
}


const forcedStreamProblem = '林夕 CC: claude-opus-5-5 does not support forced tool_choice; use auto or none (HTTP 400 invalid_request_error)';
function failedToolResponse(message = forcedStreamProblem, usage) {
  return { type: 'response.failed', response: { status: 'failed', output: [], error: { code: 'server_error', message }, ...(usage ? { usage } : {}) } };
}
function requiredStreamRequest(mode = 'ANY') {
  return { contents: [{ role: 'user', parts: [{ text: 'read' }] }], tools: [{ functionDeclarations: [{ name: 'read_sample' }] }], toolConfig: { functionCallingConfig: { mode } } };
}

test('HTTP 200 forced-choice helper requires an explicit provider stream failure marker', () => {
  assert.equal(isUnsupportedForcedToolChoiceError(200, new Error(forcedStreamProblem)), false);
  for (const marker of ['end=provider_error', 'reported a response error', 'reported a stream error']) {
    assert.equal(isUnsupportedForcedToolChoiceError(200, new Error(`${marker}: ${forcedStreamProblem}`)), true);
  }
  assert.equal(isUnsupportedForcedToolChoiceError(200, new Error('end=provider_error: concurrency limit exceeded')), false);
});

for (const format of ['SSE', 'JSON']) {
  test(`Responses ${format} HTTP 200 failed forced-choice probe falls back and echoes sample`, async context => {
    const received = [];
    const baseUrl = await serverFor(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const payload = JSON.parse(raw);
      received.push(payload);
      if (received.length === 1) {
        if (format === 'SSE') sendEvents(response, [failedToolResponse()]);
        else { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(failedToolResponse().response)); }
      } else if (received.length === 2) {
        sendEvents(response, [{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call', id: 'fc_stream_probe', call_id: 'call_stream_probe', name: 'read_sample', arguments: '{}' }] } }]);
      } else {
        const sample = JSON.parse(payload.input.find(item => item.type === 'function_call_output').output).content;
        sendEvents(response, [{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: sample }] }] } }]);
      }
    }, context);
    const { probeTools } = require('../lab/tool-probe.cjs');
    assert.equal((await probeTools({ baseUrl, model: 'claude-opus-5-5', wireApi: 'responses' }, AbortSignal.timeout(5000))).ok, true);
    assert.equal(received.length, 3);
    assert.equal(received[0].tool_choice, 'required');
    assert.equal(Object.hasOwn(received[1], 'tool_choice'), false);
    assert.deepEqual(received[1].tools, received[0].tools);
    assert.equal(received[2].tool_choice, 'none');
  });
}

for (const [scenario, message, emit, mode, expectedPosts] of [
  ['already emitted', forcedStreamProblem, true, 'ANY', 1],
  ['concurrency', 'Concurrency limit exceeded', false, 'ANY', 1],
  ['nonforced', forcedStreamProblem, false, 'AUTO', 1],
  ['second failure', forcedStreamProblem, false, 'ANY', 2],
]) {
  test(`Responses HTTP 200 ${scenario} is bounded to ${expectedPosts} posts`, async context => {
    const received = [], chunks = [], usages = [];
    let onPosts = 0;
    const baseUrl = await serverFor(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      received.push(JSON.parse(raw));
      sendEvents(response, [...(emit ? [{ type: 'response.output_text.delta', item_id: 'msg_partial', delta: 'Partial' }] : []),
        failedToolResponse(message, { input_tokens: 2, output_tokens: 1, total_tokens: 3 })]);
    }, context);
    await assert.rejects(generateResponses({ connection: { baseUrl, model: 'claude-opus-5-5', wireApi: 'responses' }, request: requiredStreamRequest(mode),
      signal: AbortSignal.timeout(5000), onPost: () => onPosts++, onUsage: value => usages.push(value), onChunk: value => chunks.push(value) }), /reported a response error/);
    assert.equal(received.length, expectedPosts);
    assert.equal(onPosts, expectedPosts);
    assert.equal(chunks.length > 0, emit);
    assert.equal(usages.length, expectedPosts);
    if (expectedPosts === 2) assert.equal(Object.hasOwn(received[1], 'tool_choice'), false);
  });
}

test('Responses HTTP 200 forced-choice failure never retries after cancellation', async context => {
  const controller = new AbortController();
  let posts = 0;
  const baseUrl = await serverFor(async (request, response) => {
    for await (const chunk of request) {}
    posts++;
    sendEvents(response, [failedToolResponse(forcedStreamProblem, { input_tokens: 2, output_tokens: 0, total_tokens: 2 })]);
  }, context);
  await assert.rejects(generateResponses({ connection: { baseUrl, model: 'claude-opus-5-5', wireApi: 'responses' }, request: requiredStreamRequest(),
    signal: controller.signal, onUsage: () => controller.abort(), onChunk() {} }));
  assert.equal(posts, 1);
  assert.equal(controller.signal.aborted, true);
});
