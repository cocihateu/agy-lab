'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { probeTools } = require('../lab/tool-probe.cjs');

async function serverFor(handler, context) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function readPayload(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

function reply(response, delta, finishReason) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = { choices: [{ index: 0, delta, finish_reason: finishReason }] };
  response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
}

test('checks that a model calls the read-only tool and receives its result', async (context) => {
  const requests = [];
  const sessions = [];
  const baseUrl = await serverFor(async (request, response) => {
    sessions.push(request.headers['x-session-id']);
    const payload = await readPayload(request);
    requests.push(payload);
    if (requests.length === 1) {
      reply(response, { tool_calls: [{
        index: 0, id: 'test-call', function: { name: 'read_sample', arguments: '{}' },
      }] }, 'tool_calls');
    } else {
      const toolResult = payload.messages.find((message) => message.role === 'tool');
      const sample = JSON.parse(toolResult.content).content;
      reply(response, { content: `The result is ${sample}` }, 'stop');
    }
  }, context);

  const result = await probeTools({ baseUrl, model: 'gpt-6-luna' });
  assert.deepEqual(result, { ok: true, message: '工具调用和结果回传成功。' });
  assert.equal(requests.length, 2);
  assert.match(sessions[0], /^agy-lab-probe-[0-9a-f-]{36}$/);
  assert.equal(sessions[1], sessions[0]);
  assert.equal(requests[0].reasoning_effort, 'none');
  assert.equal(requests[1].reasoning_effort, 'none');
  assert.equal(requests[0].tool_choice, 'required');
  assert.equal(requests[0].tools.length, 1);
  assert.equal(requests[0].tools[0].function.name, 'read_sample');
  assert.equal(requests[1].tool_choice, 'none');
  const toolResult = requests[1].messages.find((message) => message.role === 'tool');
  assert.equal(toolResult.tool_call_id, 'test-call');
  const sample = JSON.parse(toolResult.content).content;
  assert.match(sample, /^agy-probe-[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(requests[0]).includes(sample), false);
});

test('reports unsupported or unexpected tool calls without executing them', async (context) => {
  let count = 0;
  const baseUrl = await serverFor(async (request, response) => {
    await readPayload(request);
    count++;
    if (count === 1) {
      reply(response, { content: 'I cannot use tools.' }, 'stop');
    } else {
      reply(response, { tool_calls: [{
        index: 0, id: 'unexpected', function: { name: 'write_file', arguments: '{}' },
      }] }, 'tool_calls');
    }
  }, context);

  const connection = { baseUrl, model: 'model' };
  assert.deepEqual(await probeTools(connection), { ok: false, message: '模型未正确调用测试工具。' });
  assert.deepEqual(await probeTools(connection), { ok: false, message: '模型未正确调用测试工具。' });
  assert.equal(count, 2);
});

test('reports a model that does not use the returned tool result', async (context) => {
  let count = 0;
  const baseUrl = await serverFor(async (request, response) => {
    await readPayload(request);
    count++;
    if (count === 1) {
      reply(response, { tool_calls: [{
        index: 0, id: 'test-call', function: { name: 'read_sample', arguments: '{}' },
      }] }, 'tool_calls');
    } else {
      reply(response, { content: 'Done.' }, 'stop');
    }
  }, context);
  assert.deepEqual(await probeTools({ baseUrl, model: 'model' }), {
    ok: false,
    message: '模型未正确接收测试工具的结果。',
  });
});


test('tool probe retries explicit forced choice rejection once and preserves the result round trip', async context => {
  const received = [];
  const baseUrl = await serverFor(async (request, response) => {
    const payload = await readPayload(request);
    received.push(payload);
    if (received.length === 1) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '林夕 CC: claude-opus-5-5 does not support forced tool_choice; use auto or none' } }));
    } else if (received.length === 2) {
      reply(response, { tool_calls: [{ index: 0, id: 'fallback-call', function: { name: 'read_sample', arguments: '{}' } }] }, 'tool_calls');
    } else {
      reply(response, { content: JSON.parse(payload.messages.find(message => message.role === 'tool').content).content }, 'stop');
    }
  }, context);
  assert.equal((await probeTools({ baseUrl, model: 'claude-opus-5-5' }, AbortSignal.timeout(5000))).ok, true);
  assert.equal(received.length, 3);
  assert.equal(received[0].tool_choice, 'required');
  assert.equal(Object.hasOwn(received[1], 'tool_choice'), false);
  assert.deepEqual(received[1].tools, received[0].tools);
  assert.equal(received[2].tool_choice, 'none');
});

for (const [status, message, expectedPosts] of [
  [400, 'Invalid request body', 1],
  [401, 'tool_choice unsupported; use auto', 1],
  [429, 'tool_choice unsupported; use auto', 1],
  [422, 'tool_choice required is unsupported', 2],
]) {
  test(`chat error ${status} only retries explicit forced choice once (${expectedPosts} posts)`, async context => {
    let posts = 0;
    const baseUrl = await serverFor(async (request, response) => {
      await readPayload(request);
      posts++;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message } }));
    }, context);
    await assert.rejects(probeTools({ baseUrl, model: 'claude-opus-5-5' }, AbortSignal.timeout(5000)), new RegExp(`HTTP ${status}`));
    assert.equal(posts, expectedPosts);
  });
}


const chatForcedStreamProblem = '林夕 CC: claude-opus-5-5 does not support forced tool_choice; use auto or none (HTTP 400 invalid_request_error)';
function chatStreamFailure(response, message = chatForcedStreamProblem, emit = false) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const prefix = emit ? `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Partial' } }] })}\n\n` : '';
  response.end(prefix + `data: ${JSON.stringify({ error: { code: 'server_error', message } })}\n\n`);
}

test('chat HTTP 200 stream forced-choice probe falls back before output and echoes sample', async context => {
  const received = [];
  const baseUrl = await serverFor(async (request, response) => {
    const payload = await readPayload(request);
    received.push(payload);
    if (received.length === 1) chatStreamFailure(response);
    else if (received.length === 2) reply(response, { tool_calls: [{ index: 0, id: 'call_stream_probe', function: { name: 'read_sample', arguments: '{}' } }] }, 'tool_calls');
    else reply(response, { content: JSON.parse(payload.messages.find(item => item.role === 'tool').content).content }, 'stop');
  }, context);
  assert.equal((await probeTools({ baseUrl, model: 'claude-opus-5-5' }, AbortSignal.timeout(5000))).ok, true);
  assert.equal(received.length, 3);
  assert.equal(received[0].tool_choice, 'required');
  assert.equal(Object.hasOwn(received[1], 'tool_choice'), false);
  assert.deepEqual(received[1].tools, received[0].tools);
  assert.equal(received[2].tool_choice, 'none');
});

for (const [scenario, message, emit, expectedPosts] of [
  ['after delta', chatForcedStreamProblem, true, 1],
  ['concurrency', 'Concurrency limit exceeded', false, 1],
  ['second failure', chatForcedStreamProblem, false, 2],
]) {
  test(`chat HTTP 200 ${scenario} is bounded to ${expectedPosts} posts`, async context => {
    const received = [], chunks = [];
    let onPosts = 0;
    const baseUrl = await serverFor(async (request, response) => {
      received.push(await readPayload(request));
      chatStreamFailure(response, message, emit);
    }, context);
    const { generate } = require('../lab/provider.cjs');
    await assert.rejects(generate({ connection: { baseUrl, model: 'claude-opus-5-5' }, request: {
      contents: [{ role: 'user', parts: [{ text: 'read' }] }], tools: [{ functionDeclarations: [{ name: 'read_sample' }] }], toolConfig: { functionCallingConfig: { mode: 'ANY' } },
    }, signal: AbortSignal.timeout(5000), streamRetries: 0, onPost: () => onPosts++, onChunk: value => chunks.push(value) }), /reported a stream error/);
    assert.equal(received.length, expectedPosts);
    assert.equal(onPosts, expectedPosts);
    assert.equal(chunks.length > 0, emit);
    if (expectedPosts === 2) assert.equal(Object.hasOwn(received[1], 'tool_choice'), false);
  });
}
