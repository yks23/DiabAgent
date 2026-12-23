import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {createCliDeveloperAgent, parseStreamLine} from './cli-developer-agents.mjs';
import {developerRequest} from '../harness/src/developer-session-link.mjs';

function makeFakeSpawn(lines, exitCode = 0) {
  const calls = [];
  const spawnProcess = (bin, args, opts) => {
    calls.push({bin, args, opts});
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      for (const line of lines) child.stdout.write(line + '\n');
      child.stdout.end();
      child.emit('close', exitCode);
    });
    return child;
  };
  return {spawnProcess, calls};
}

test('parseStreamLine handles Claude stream-json and Antigravity NDJSON lines', () => {
  assert.deepEqual(
    parseStreamLine('claude', JSON.stringify({type: 'system', subtype: 'init', session_id: 'sid-1'})),
    {type: 'meta', sessionId: 'sid-1', subtype: 'init'},
  );
  assert.deepEqual(
    parseStreamLine('claude', JSON.stringify({type: 'stream_event', session_id: 'sid-1', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: 'hello'}}})),
    {type: 'text_delta', text: 'hello', sessionId: 'sid-1'},
  );
  assert.deepEqual(
    parseStreamLine('agy', JSON.stringify({type: 'result', conversation_id: 'conv-9', result: 'done'})),
    {type: 'result', text: 'done', error: null, sessionId: 'conv-9'},
  );
});

test('createCliDeveloperAgent creates, streams, persists and resumes a session', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cli-dev-agent-'));
  const fakeBin = path.join(tmp, 'fake-claude');
  await writeFile(fakeBin, '#!/bin/sh\n', {mode: 0o755});
  const {spawnProcess, calls} = makeFakeSpawn([
    JSON.stringify({type: 'system', subtype: 'init', session_id: 'ext-123'}),
    JSON.stringify({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: '你好'}}}),
    JSON.stringify({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: '世界'}}}),
    JSON.stringify({type: 'result', result: '你好世界'}),
  ]);
  const agent = createCliDeveloperAgent({
    id: 'claude',
    name: 'Claude Code',
    cwd: tmp,
    storageDir: path.join(tmp, 'store'),
    binaryCandidates: [fakeBin],
    defaultCatalog: {defaultProvider: 'anthropic', groups: []},
    probeAuth: async () => ({signedIn: true, statusText: '已登录'}),
    buildArgs: ({externalSessionId, text, selection}) => [
      '-p', ...(externalSessionId ? ['--resume', externalSessionId] : []),
      ...(selection?.model ? ['--model', selection.model] : []),
      text,
    ],
    spawnProcess,
  });

  try {
    const req1 = '11111111-1111-4111-8111-111111111111';
    const created = await agent.create({text: '检查代码', requestId: req1, selection: {provider: 'anthropic', model: 'sonnet', effort: 'high'}});
    assert.equal(created.accepted, true);
    assert.equal(created.session.agent, 'claude');
    await new Promise(r => setTimeout(r, 40));

    const detail = await agent.read(created.session.id);
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.messages[0].text, '检查代码');
    assert.equal(detail.messages[1].text, '你好世界');
    assert.equal(calls.length, 1);

    // Resume passes externalSessionId
    const req2 = '22222222-2222-4222-8222-222222222222';
    await agent.send(created.session.id, {text: '继续优化', requestId: req2});
    await new Promise(r => setTimeout(r, 40));
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes('--resume'));
    assert.ok(calls[1].args.includes('ext-123'));

    // Listing returns the persisted session
    const listed = await agent.list();
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].id, created.session.id);
  } finally {
    await agent.close();
    await rm(tmp, {recursive: true, force: true});
  }
});

test('developerRequest forwards agent query param and handles /agents route', async () => {
  const seen = [];
  const service = {
    agents: async () => ({defaultAgent: 'codex', agents: [{id: 'codex'}, {id: 'agy'}, {id: 'claude'}]}),
    list: async opts => { seen.push(['list', opts]); return {sessions: []}; },
    models: async opts => { seen.push(['models', opts]); return {groups: []}; },
  };
  const [stAgents, bodyAgents] = await developerRequest(service, '/api/developer/sessions/agents', 'GET', new URLSearchParams());
  assert.equal(stAgents, 200);
  assert.equal(bodyAgents.agents.length, 3);

  await developerRequest(service, '/api/developer/sessions', 'GET', new URLSearchParams({agent: 'agy'}));
  await developerRequest(service, '/api/developer/sessions/models', 'GET', new URLSearchParams({agent: 'claude'}));
  assert.deepEqual(seen, [
    ['list', {cursor: undefined, agent: 'agy'}],
    ['models', {agent: 'claude'}],
  ]);
});
