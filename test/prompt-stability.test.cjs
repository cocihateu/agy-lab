'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor } = require('../lab/responses.cjs');

const BASE = ['<identity>\nYou are AGY.', 'Follow the plan.', 'Mode: execute the steps.', 'Keep edits small.'];

function tool(name) {
  return { name, parameters: { type: 'OBJECT', properties: {} } };
}

function agyRequest(paragraphs, tools, extra = {}) {
  return {
    sessionId: 's1',
    systemInstruction: { parts: [{ text: paragraphs.join('\n\n') }] },
    tools: [{ functionDeclarations: tools.map(tool) }],
    contents: [{ role: 'user', parts: [{ text: 'Fix the bug.' }] }],
    ...extra,
  };
}

test('keeps the tool list and system prompt stable across a plan-mode switch', () => {
  const stability = new PromptStability();
  const execute = stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));
  const planParagraphs = [...BASE.slice(0, 2), 'Mode: write a plan first.', BASE[3]];
  const plan = stability.apply('c1', agyRequest(planParagraphs, ['read_file', 'exit_plan_mode']));
  const back = stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));

  const names = result => result.request.tools[0].functionDeclarations.map(declaration => declaration.name);
  assert.deepEqual(names(plan), ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
  assert.deepEqual(names(back), names(plan));
  assert.deepEqual(plan.allowedTools, ['read_file', 'exit_plan_mode']);
  assert.deepEqual(plan.request.systemInstruction, execute.request.systemInstruction);
  const wire = result => requestFor({ model: 'gpt-test' }, result.request, 'low', result).input;
  assert.match(wire(plan).at(-1).content,
    /no longer apply:\n\nMode: execute the steps\.\n\nThey are replaced by:\n\nMode: write a plan first\./);
  assert.deepEqual(wire(back), wire(execute));
});

test('starts a new base when the system prompt changes too much', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file']));
  const other = ['A different agent.', 'Other rules.', 'More rules.', 'Keep edits small.'];
  const result = stability.apply('c1', agyRequest(other, ['read_file']));
  assert.deepEqual(result.historyUpdates, []);
  assert.match(result.request.systemInstruction.parts[0].text, /^A different agent\./);
});

test('compares same-boundary retries to the last committed instructions', () => {
  const stability = new PromptStability();
  const first = [agyRequest(BASE, ['read_file']).contents[0]];
  const next = [...first, { role: 'model', parts: [{ text: 'Done.' }] },
    { role: 'user', parts: [{ text: 'Continue.' }] }];
  const send = (paragraphs, contents) => stability.apply('c1', agyRequest(paragraphs, ['read_file'], { contents }));
  const editA = [...BASE.slice(0, 1), 'Follow a different plan.', ...BASE.slice(2)];
  const editB = [...BASE.slice(0, 3), 'Ask before editing.'];
  const large = ['Different agent.', 'Other rules.', ...BASE.slice(2)];

  send(BASE, first);
  const originalEdit = send(editA, next);
  assert.equal(originalEdit.historyUpdates.length, 1);
  const replacement = send(editB, next);
  assert.equal(replacement.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.equal(replacement.historyUpdates.length, 1);
  assert.match(replacement.historyUpdates[0].text, /Ask before editing\./);
  assert.doesNotMatch(replacement.historyUpdates[0].text, /Follow a different plan\./);

  const reset = send(large, next);
  assert.equal(reset.request.systemInstruction.parts[0].text, large.join('\n\n'));
  assert.deepEqual(reset.historyUpdates, []);
});

test('keeps executor updates across auxiliary requests and discards them when the host replaces the history', () => {
  const stability = new PromptStability();
  const send = (instructions, tools, contents) => {
    const prepared = stability.apply('c1', agyRequest(instructions, tools, { contents }));
    return requestFor({ model: 'gpt-test' }, prepared.request, 'high', prepared).input;
  };
  const user = text => ({ role: 'user', parts: [{ text }] });
  const original = [user('Original task')];
  const planning = [...original, user('Review the next step')];
  const rule = ['Wait for approval on the original task.'];
  send(BASE, ['enter_plan_mode'], original);
  const previous = send(rule, ['exit_plan_mode'], planning);
  send(['Summarize the task.'], [], [user('Background request')]);
  const resumed = send(rule, ['exit_plan_mode'], [...planning, user('Continue')]);
  assert.deepEqual(resumed.slice(0, previous.length), previous);
  // Even an equal-length replacement with the same last message can belong to a new branch.
  const replacement = send(['Current instructions.'], ['exit_plan_mode'], [user('New task'), planning.at(-1)]);
  assert.match(replacement[0].content, /Current instructions/);
  assert.doesNotMatch(JSON.stringify(replacement), /original task|Mode: execute/i);
});

test('keeps the opening system prompt pinned across repeated rule changes and cancels transient boundary edits', () => {
  const stability = new PromptStability();
  const changed = [...BASE.slice(0, -1), 'Always ask before editing.'];
  const wire = (connection, paragraphs, extra = {}) => {
    const result = stability.apply(connection, agyRequest(paragraphs, ['read_file'], extra));
    return { result, input: requestFor({ model: 'gpt-test' }, result.request, 'low', result).input };
  };

  // At the same history boundary, a transient change is cancelled if the prompt reverts.
  const first = wire('first', BASE);
  assert.equal(first.result.historyUpdates.length, 0);
  const edited = wire('first', changed);
  assert.equal(edited.result.historyUpdates.length, 1);
  assert.equal(wire('first', BASE).result.historyUpdates.length, 0);
  assert.equal(wire('second', changed).result.historyUpdates.length, 0);

  // Across a growing conversation, repeated changed rules stay checkpointed without wiping the opening prefix.
  const turn1 = [agyRequest(BASE, ['read_file']).contents[0]];
  const turn2 = [...turn1, { role: 'model', parts: [{ text: 'ok 1' }] }, { role: 'user', parts: [{ text: 'next 2' }] }];
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'ok 2' }] }, { role: 'user', parts: [{ text: 'next 3' }] }];
  const turn4 = [...turn3, { role: 'model', parts: [{ text: 'ok 3' }] }, { role: 'user', parts: [{ text: 'next 4' }] }];

  const step1 = wire('growing', BASE, { contents: turn1 });
  const step2 = wire('growing', changed, { contents: turn2 });
  const step3 = wire('growing', changed, { contents: turn3 });
  const step4 = wire('growing', BASE, { contents: turn4 });

  assert.equal(step2.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.equal(step3.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(step3.input.slice(0, step2.input.length), step2.input);
  assert.equal(step4.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(step4.input.slice(0, step3.input.length), step3.input);
  assert.match(step4.input.at(-1).content, /Keep edits small\./);

  // A new session or compacted history starts cleanly with the latest instructions.
  const compacted = wire('growing', changed, { contents: [{ role: 'user', parts: [{ text: 'Compacted summary.' }] }] });
  assert.equal(compacted.result.historyUpdates.length, 0);
  assert.equal(compacted.result.request.systemInstruction.parts[0].text, changed.join('\n\n'));
});

test('keeps non-plan tool session updates intact across tool-less auxiliary calls on the same session ID', () => {
  const stability = new PromptStability();
  const changed = [...BASE.slice(0, -1), 'Always ask before editing.'];
  const send = (paragraphs, tools, contents) => {
    const result = stability.apply('c1', agyRequest(paragraphs, tools, { contents }));
    return requestFor({ model: 'gpt-6.2-sol' }, result.request, 'high', result).input;
  };
  const turn1 = [{ role: 'user', parts: [{ text: 'Inspect files.' }] }];
  const turn2 = [...turn1, { role: 'model', parts: [{ text: 'Read them.' }] }, { role: 'user', parts: [{ text: 'Continue.' }] }];
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'Done.' }] }, { role: 'user', parts: [{ text: 'Verify.' }] }];

  send(BASE, ['read_file'], turn1);
  const beforeAux = send(changed, ['read_file'], turn2);
  // Tool-less auxiliary call shares sessionId 's1' (e.g. title/summary on official OpenAI Responses).
  const aux = send(['Summarize the conversation.'], [], [{ role: 'user', parts: [{ text: 'Background request.' }] }]);
  assert.match(aux[0].content, /Summarize the conversation\./);
  const afterAux = send(changed, ['read_file'], turn3);

  assert.equal(afterAux[0].content, BASE.join('\n\n'));
  assert.deepEqual(afterAux.slice(0, beforeAux.length), beforeAux);
});

test('limits callable tools with allowed_tools and appends the update last', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));
  const stable = stability.apply('c1', agyRequest([...BASE.slice(0, 2), 'Mode: plan.', BASE[3]], ['read_file', 'exit_plan_mode'],
    { toolConfig: { functionCallingConfig: { mode: 'ANY' } } }));
  const payload = requestFor({ model: 'gpt-test' }, stable.request, 'low',
    { ...stable, key: 'k' });
  assert.deepEqual(payload.tools.map(item => item.name), ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
  assert.deepEqual(payload.tool_choice, {
    type: 'allowed_tools', mode: 'required',
    tools: [{ type: 'function', name: 'read_file' }, { type: 'function', name: 'exit_plan_mode' }],
  });
  assert.equal(payload.input[0].role, 'system');
  assert.deepEqual(payload.input.at(-1).role, 'developer');
  assert.match(payload.input.at(-1).content, /Mode: plan\./);
  assert.equal(payload.prompt_cache_key, 'k');

  const none = requestFor({ model: 'gpt-test' }, { ...stable.request, toolConfig: undefined }, 'low', { allowedTools: [] });
  assert.equal(none.tool_choice, 'none');
  assert.equal(none.tools.length, 3);
});

test('subagent model order alone keeps the wire prefix, but membership and defaults stay current', () => {
  for (const field of ['parameters', 'parametersJsonSchema']) {
    const stability = new PromptStability();
    function send(models, defaultModel = 'inherit') {
      const Model = { type: 'string', enum: models, default: defaultModel };
      const declaration = { name: 'invoke_subagent', [field]: { type: 'object', properties: { Model } } };
      const request = agyRequest(BASE, [], { tools: [{ functionDeclarations: [declaration] }] });
      const prepared = stability.apply('c1', request);
      return requestFor({ model: 'gpt-test' }, prepared.request, 'high', prepared).tools;
    }
    const first = send(['inherit', 'flash', 'pro']);
    const reordered = ['inherit', 'pro', 'flash'];
    assert.deepEqual(send(reordered), first);
    assert.deepEqual(reordered, ['inherit', 'pro', 'flash']);
    const changed = send(['inherit', 'new', 'flash']);
    assert.deepEqual(changed[0].parameters.properties.Model.enum, ['inherit', 'new', 'flash']);
    assert.notDeepEqual(send(['inherit', 'flash', 'new'], 'flash'), changed);
  }
});

test('freezes description-only tool tweaks mid-session while still applying parameter schema changes', () => {
  const stability = new PromptStability();
  const readV1 = { name: 'read_file', description: 'Read a file.', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } };
  const readV2 = { name: 'read_file', description: 'Read a file (plan mode note).', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } };
  const readV3 = { name: 'read_file', description: 'Read a file.', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' }, end: { type: 'INTEGER' } } } };
  const make = (declaration, sessionId = 's1') => ({
    sessionId,
    systemInstruction: { parts: [{ text: BASE.join('\n\n') }] },
    tools: [{ functionDeclarations: [declaration] }],
    contents: [{ role: 'user', parts: [{ text: 'Inspect.' }] }],
  });

  const first = stability.apply('c1', make(readV1), { describeUnavailable: true });
  const tweaked = stability.apply('c1', make(readV2), { describeUnavailable: true });
  assert.deepEqual(tweaked.request.tools[0].functionDeclarations[0], readV1);
  assert.deepEqual(tweaked.diagnostics, { contentsCount: 1, matchedPrefixCount: 1 });

  const schemaChanged = stability.apply('c1', make(readV3), { describeUnavailable: true });
  assert.deepEqual(schemaChanged.request.tools[0].functionDeclarations[0], readV3);

  // A new session picks up updated descriptions without mutating an already-warm session.
  const connFirst = stability.apply('shared', make(readV1, 's-a'));
  assert.equal(connFirst.request.tools[0].functionDeclarations[0].description, 'Read a file.');
  const connFresh = stability.apply('shared', make(readV2, 's-b'));
  assert.equal(connFresh.request.tools[0].functionDeclarations[0].description, 'Read a file (plan mode note).');
  const connMid = stability.apply('shared', make(readV2, 's-a'));
  assert.equal(connMid.request.tools[0].functionDeclarations[0].description, 'Read a file.');
});

test('uses current tool descriptions when the prompt or conversation history resets', () => {
  const make = (description, extra) => agyRequest(BASE, [], {
    tools: [{ functionDeclarations: [{ ...tool('read_file'), description }] }],
    ...extra,
  });
  for (const describeUnavailable of [true, false]) {
    for (const [changes, reason] of [
      [{ contents: [{ role: 'user', parts: [{ text: 'Compacted summary.' }] }] }, 'rewind_failed'],
      [{ systemInstruction: { parts: [{ text: 'A different agent.' }] } }, 'large_system_change'],
    ]) {
      const stability = new PromptStability();
      const options = { describeUnavailable };
      stability.apply('c1', make('Use the former workspace.'), options);
      const result = stability.apply('c1', make('Use the current workspace.', changes), options);
      assert.equal(result.diagnostics.stabilityResetReason, reason);
      const wire = requestFor({ model: 'gpt-test' }, result.request, 'low', result);
      assert.equal(wire.tools[0].description, 'Use the current workspace.');
    }
  }
});

test('a checkpoint sends every currently callable tool with its current schema', () => {
  const stability = new PromptStability();
  const original = tool('read_file');
  const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  const changed = { ...original, parametersJsonSchema: schema };
  const summarize = tool('emit_checkpoint_summary');
  const make = tools => agyRequest(BASE, [], {
    tools: [{ functionDeclarations: tools }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: tools.map(tool => tool.name) } },
  });
  stability.apply('c1', make([original]));
  for (const [tools, expectedNames] of [
    [[original, summarize], ['read_file', 'emit_checkpoint_summary']],
    [[changed], ['read_file']],
  ]) {
    const result = stability.apply('c1', make(tools), { requestType: 'checkpoint' });
    const wire = requestFor({ model: 'gpt-test' }, result.request, 'low', result);
    assert.deepEqual(wire.tools.map(tool => tool.name), expectedNames);
    assert.equal(wire.tool_choice, 'required');
    if (tools.includes(changed)) assert.deepEqual(wire.tools[0].parameters, schema);
  }
  const resumed = stability.apply('c1', make([original]));
  assert.deepEqual(resumed.request.tools[0].functionDeclarations, [original]);
});

test('checkpoint NONE ignores allowed function names on the Responses wire', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file']));
  for (const sessionId of ['s1', 'cold']) {
    const request = agyRequest(BASE, ['load_other'], {
      sessionId,
      toolConfig: { functionCallingConfig: { mode: 'NONE', allowedFunctionNames: ['load_other'] } },
    });
    const result = stability.apply('c1', request, { requestType: 'checkpoint' });
    const wire = requestFor({ model: 'gpt-test' }, result.request, 'low', result);
    assert.equal(wire.tool_choice, 'none');
    assert.deepEqual(wire.tools.map(tool => tool.name), [sessionId === 's1' ? 'read_file' : 'load_other']);
  }
});

test('preserves warm tools and opening prefix on checkpoint without mutating session state', () => {
  const stability = new PromptStability();
  const readExec = { name: 'read_file', description: 'Read file.', parameters: { type: 'OBJECT', properties: {} } };
  const readPlan = { ...readExec, description: 'Read file in plan mode.' };
  const enterPlan = tool('enter_plan_mode');
  const msg = (role, text) => ({ role, parts: [{ text }] });

  const openingContents = [msg('user', 'Start.'), msg('model', 'Step 1.'), msg('user', 'Keep going.')];
  const warmContents = [...openingContents, msg('model', 'Step 2.'), msg('user', 'Verify.')];
  const make = (paragraphs, tools, contents) => ({
    sessionId: 's1',
    systemInstruction: { parts: [{ text: paragraphs.join('\n\n') }] },
    tools: tools.length ? [{ functionDeclarations: tools }] : undefined,
    contents,
  });

  const turn1 = stability.apply('c1', make(BASE, [readExec, enterPlan], openingContents),
    { describeUnavailable: true, requestType: 'agent' });
  const turn2 = stability.apply('c1', make(BASE, [readExec, enterPlan], warmContents),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(turn2.diagnostics, { contentsCount: 5, matchedPrefixCount: 3 });

  // Checkpoint edits message index 2 before the opening mark and offers compatible tools.
  const planParagraphs = [...BASE.slice(0, 2), 'Mode: write a plan first.', BASE[3]];
  const checkpointContents = [openingContents[0], openingContents[1], msg('user', 'Trimmed checkpoint prompt.'), msg('user', 'Summarize.')];
  const checkpoint = stability.apply('c1', make(planParagraphs, [readPlan, enterPlan], checkpointContents),
    { describeUnavailable: true, requestType: 'checkpoint' });

  assert.deepEqual(checkpoint.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(checkpoint.allowedTools, ['read_file', 'enter_plan_mode']);
  assert.deepEqual(checkpoint.request.systemInstruction, turn1.request.systemInstruction);
  assert.equal(checkpoint.historyUpdates.length, 1);
  assert.equal(checkpoint.historyUpdates[0].after, 4);
  assert.match(checkpoint.historyUpdates[0].text, /Mode: write a plan first\./);
  assert.deepEqual(checkpoint.diagnostics, {
    contentsCount: 4, matchedPrefixCount: 2, stabilityResetReason: 'checkpoint_partial',
  });

  // Tool-less checkpoint on the same warm session reuses the warm tool table with mode NONE.
  const toolless = stability.apply('c1', make(BASE, [], warmContents),
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.deepEqual(toolless.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(toolless.allowedTools, []);
  assert.equal(toolless.request.toolConfig.functionCallingConfig.mode, 'NONE');
  assert.deepEqual(toolless.diagnostics, { contentsCount: 5, matchedPrefixCount: 5 });

  // Completely unrelated checkpoint falls back without mutating warm session state.
  const unrelated = stability.apply('c1', make(['Unrelated 1.', 'Unrelated 2.', 'Unrelated 3.', 'Unrelated 4.'], [readPlan, enterPlan],
    [msg('user', 'Totally different.')]), { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(unrelated.request.systemInstruction.parts[0].text, 'Unrelated 1.\n\nUnrelated 2.\n\nUnrelated 3.\n\nUnrelated 4.');
  assert.deepEqual(unrelated.diagnostics, {
    contentsCount: 1, matchedPrefixCount: 0, stabilityResetReason: 'checkpoint_reset',
  });

  // Resuming agent after checkpoint still has unmutated session history & tools.
  const resumed = stability.apply('c1', make(BASE, [readExec, enterPlan], [...warmContents, msg('model', 'Step 3.')]),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(resumed.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(resumed.request.systemInstruction, turn1.request.systemInstruction);
  assert.deepEqual(resumed.historyUpdates, []);
  assert.deepEqual(resumed.diagnostics, { contentsCount: 6, matchedPrefixCount: 5 });

  // Post-compaction agent call cleanly resets history and still keeps the clean 2-tool list.
  const postCompact = stability.apply('c1', make(BASE, [readExec, enterPlan], [msg('user', 'Compacted summary.')]),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(postCompact.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(postCompact.historyUpdates, []);
  assert.deepEqual(postCompact.diagnostics, {
    contentsCount: 1, matchedPrefixCount: 0, stabilityResetReason: 'rewind_failed',
  });

  // Cold tool-less checkpoint must not attach tools from another session (even when describeUnavailable is false).
  stability.apply('conn', make(BASE, [readExec], openingContents), { describeUnavailable: true, requestType: 'agent' });
  for (const describeUnavailable of [true, false]) {
    const coldToolless = stability.apply('conn', { ...make(BASE, [], [msg('user', 'Cold.')]), sessionId: `cold-${describeUnavailable}` },
      { describeUnavailable, requestType: 'checkpoint' });
    assert.equal(coldToolless.allowedTools, undefined);
    assert.equal(coldToolless.request.tools, undefined);
  }

  // Disjoint-tool checkpoint on a warm session stays stateless without mutating warm session tools.
  const compactOnly = tool('emit_checkpoint_summary');
  const warmDisjoint = stability.apply('c1', make(BASE, [compactOnly], warmContents),
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(warmDisjoint.allowedTools, undefined);
  assert.deepEqual(warmDisjoint.request.tools[0].functionDeclarations, [compactOnly]);
  const connDisjoint = stability.apply('conn', make(BASE, [compactOnly], openingContents),
    { describeUnavailable: false, requestType: 'checkpoint' });
  assert.equal(connDisjoint.allowedTools, undefined);
  const connResumed = stability.apply('conn', make(BASE, [readExec], [...openingContents, msg('model', 'Next.')]),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(connResumed.request.tools[0].functionDeclarations.map(item => item.name), ['read_file']);

  // Cold checkpoint with tools must not seed session history or tools for a subsequent agent turn.
  const coldWithTools = stability.apply('c1', { ...make(['Checkpoint system.'], [compactOnly], [msg('user', 'Old.')]), sessionId: 'cold-tools' },
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(coldWithTools.allowedTools, undefined);
  const firstRealTurn = stability.apply('c1', { ...make(BASE, [readExec], [msg('user', 'Real start.')]), sessionId: 'cold-tools' },
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(firstRealTurn.request.tools[0].functionDeclarations, [readExec]);
  assert.equal(firstRealTurn.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(firstRealTurn.historyUpdates, []);

  // A later, shorter plan request shares the same session ID and only its first message.
  const multiLane = new PromptStability();
  const planSys = ['Plan base.', 'Plan rule.'];
  const execSys = ['Exec base.', 'Exec rule.'];
  multiLane.apply('c2', { ...make(execSys, [readExec], warmContents), sessionId: 'shared' },
    { describeUnavailable: true, requestType: 'agent' });
  multiLane.apply('c2', { ...make(planSys, [readExec, enterPlan], warmContents.slice(0, 1)), sessionId: 'shared' },
    { describeUnavailable: true, requestType: 'agent' });
  const matchingCheckpoint = multiLane.apply('c2', { ...make(execSys, [], warmContents), sessionId: 'shared' },
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(matchingCheckpoint.request.systemInstruction.parts[0].text, execSys.join('\n\n'));
  assert.deepEqual(matchingCheckpoint.request.tools[0].functionDeclarations, [readExec]);
  assert.equal(matchingCheckpoint.diagnostics.matchedPrefixCount, warmContents.length);
});

test('unscoped requests with allowedFunctionNames narrow tools without emitting allowed_tools when describeUnavailable is set', () => {
  const stability = new PromptStability();
  const request = {
    systemInstruction: { parts: [{ text: BASE.join('\n\n') }] },
    tools: [{ functionDeclarations: [tool('read_file'), tool('write_file')] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } },
    contents: [{ role: 'user', parts: [{ text: 'Inspect.' }] }],
  };
  const prepared = stability.apply('c1', request, { describeUnavailable: true });
  assert.deepEqual(prepared.allowedTools, ['read_file']);
  assert.deepEqual([...prepared.offered], ['read_file']);
  const wire = requestFor({ model: 'gpt-test', wireApi: 'responses' }, prepared.request, 'low', prepared);
  assert.deepEqual(wire.tools.map(item => item.name), ['read_file']);
  assert.equal(wire.tool_choice, undefined);
});

test('a rejected tool declaration cannot poison later requests in the same session', () => {
  for (const describeUnavailable of [false, true]) {
    const stability = new PromptStability();
    const send = request => {
      const result = stability.apply('c1', request, { describeUnavailable });
      return requestFor({ model: 'gpt-test' }, result.request, 'low', result);
    };
    const first = send(agyRequest(BASE, ['read_file']));
    assert.throws(() => send(agyRequest(BASE, ['bad_batch', ''])), /tool has no name/);
    const next = send(agyRequest(BASE, ['read_file']));
    assert.deepEqual(next.tools, first.tools);
    assert.deepEqual(next.input, first.input);
  }
});
