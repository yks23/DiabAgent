import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {WebSocketServer} from '../harness/node_modules/ws/wrapper.mjs';
import {openCodexDevelopment} from './codex-development.mjs';

test('continues scoped threads with native permissions, paginates history and recovers lost acknowledgements', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-web-'));
  const options = {cwd: '/work/project', socketPath: path.join(dir, 'rpc.sock'), receiptDir: path.join(dir, 'requests')};
  const id = randomUUID(), away = randomUUID(), child = randomUUID();
  const selectedModel = {provider: 'test-provider', model: 'test-model', effort: 'xhigh'};
  const base = {id, modelProvider: selectedModel.provider, cwd: options.cwd, name: 'Existing session', source: 'vscode', status: {type: 'notLoaded'},
    updatedAt: 1700000000, parentThreadId: null};
  const turns = [{id: randomUUID(), items: [{id: 'old', type: 'agentMessage', text: 'initial result'}], status: 'completed'}];
  const fixtures = [base, {...base, id: away, cwd: '/different/project'}, {...base, id: child, parentThreadId: id}];
  const events = [], approvals = [];
  let loseResponse = false, ws;
  const server = createServer();
  const sockets = new WebSocketServer({server});
  sockets.on('connection', client => {
    ws = client;
    client.on('message', bytes => {
      const {method, params, id: call, result} = JSON.parse(bytes);
      if (!method) { approvals.push({id: call, result}); return; }
      events.push(method);
      const reply = data => client.send(JSON.stringify({id: call, result: data}));
      switch (method) {
        case 'initialize': return reply({});
        case 'initialized': return;
        case 'modelProvider/list': return reply({data: [{id: selectedModel.provider, name: 'Test API'}], defaultProviderId: selectedModel.provider});
        case 'model/list':
          assert.equal(params.modelProvider, selectedModel.provider);
          return reply({data: [{model: selectedModel.model, displayName: 'Test Model', supportedReasoningEfforts: [{reasoningEffort: 'xhigh'}], defaultReasoningEffort: 'xhigh'}]});
        case 'thread/list':
          assert.equal(params.cwd, options.cwd);
          return reply({data: fixtures.filter(f => !params.includedThreadIds || params.includedThreadIds.includes(f.id)),
            nextCursor: null}); // Return unfiltered metadata to exercise the second project check as well.
        case 'thread/turns/list':
          assert.equal(params.threadId, id);
          return reply({data: params.cursor ? turns.slice(-1) : turns, nextCursor: params.cursor ? null : 'older'});
        case 'thread/items/list':
          return reply({data: [{turnId: turns[0].id, item: {id: 'progress', type: 'agentMessage', text: 'working'}}]});
        case 'thread/items/read':
          return reply({data: [{item: {type: 'fileChange', id: params.itemIds[0], changes: [
            {kind: {type: 'add'}, path: '/work/project/report', diff: '+example'},
          ]}}]});
        case 'thread/resume':
          assert.deepEqual(params, {threadId: id, excludeTurns: true});
          return reply({thread: base});
        case 'turn/start': {
          if (params.model) {
            assert.equal(params.model, selectedModel.model);
            assert.equal(params.effort, selectedModel.effort);
          } else assert.deepEqual(Object.keys(params).sort(), ['clientUserMessageId', 'input', 'threadId']);
          assert.equal(params.threadId, id);
          const turn = {id: randomUUID(), status: 'inProgress', items: [{type: 'userMessage', id: randomUUID(),
            clientId: params.clientUserMessageId, content: params.input}]};
          turns.unshift(turn);
          base.status = {type: 'active', activeFlags: []};
          if (loseResponse) { loseResponse = false; client.terminate(); return; }
          return reply({turn});
        }
        default: throw Error('unexpected RPC ' + method);
      }
    });
  });
  server.listen(options.socketPath);
  await once(server, 'listening');
  let service = openCodexDevelopment(options);
  t.after(async () => {
    service.close();
    for (const c of sockets.clients) c.terminate();
    sockets.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive: true, force: true});
  });
  assert.deepEqual((await service.list()).sessions.map(row => row.id), [id]);
  const history = await service.read(id);
  assert.equal(history.messages[0].text, 'initial result');
  await service.read(id, {cursor: history.nextCursor});
  for (const foreign of [away, child]) {
    await assert.rejects(service.read(foreign), {status: 404});
    await assert.rejects(service.send(foreign, {requestId: randomUUID(), text: 'no'}), {status: 404});
  }
  assert.equal(events.includes('thread/resume'), false);
  const message = {requestId: randomUUID(), text: 'edit the report'};
  const [first, again] = await Promise.all([service.send(id, message), service.send(id, message)]);
  assert.deepEqual(first, again);
  assert.deepEqual(await service.send(id, message), first);
  await assert.rejects(service.send(id, {...message, text: 'changed'}), {status: 409});
  await assert.rejects(service.send(id, {...message, requestId: randomUUID()}), {status: 409});

  function notify(approval, threadId, turnId, additional = {}) {
    ws.send(JSON.stringify({id: approval, method: 'item/commandExecution/requestApproval',
      params: {threadId, turnId, itemId: 'cmd', command: 'node --test', cwd: options.cwd, ...additional}}));
  }
  notify(300, away, first.turnId);
  notify(301, id, randomUUID());
  notify(302, id, first.turnId, {availableDecisions: ['acceptForSession', 'decline']});
  notify(303, id, first.turnId);
  ws.send(JSON.stringify({id: 304, method: 'item/fileChange/requestApproval', params: {threadId: id, turnId: first.turnId, itemId: 'edit'}}));
  ws.send(JSON.stringify({id: 305, method: 'item/tool/requestUserInput', params: {threadId: id, turnId: first.turnId,
    questions: [
      {id: 'mode', header: '模式', question: 'Choose a mode', isOther: false, isSecret: false, options: [{label: 'auto', description: 'Automatic'}]},
      {id: 'name', header: '名称', question: 'Choose a title', isOther: true, isSecret: false, options: null},
    ]}}));
  const active = await service.read(id);
  assert.equal(active.busy, true);
  assert.equal(active.messages.at(-1).text, 'working');
  assert.equal(active.pendingRequests.length, 3);
  assert.match(active.pendingRequests[1].detail, /report/);
  const requestId = active.pendingRequests[0].id;
  await assert.rejects(service.respond(away, {requestId, decision: 'approve'}), {status: 404});
  await service.respond(id, {requestId, decision: 'approve'});
  await service.respond(id, {requestId: active.pendingRequests[1].id, decision: 'decline'});
  await assert.rejects(service.respond(id, {requestId, decision: 'approve'}), {status: 409});
  const question = active.pendingRequests.find(request => request.kind === 'question');
  await assert.rejects(service.respond(id, {requestId: question.id, decision: 'approve'}), {status: 409});
  await assert.rejects(service.answer(id, {requestId: question.id, answers: {mode: 'x', name: 'y'}}), {status: 400});
  await assert.rejects(service.answer(id, {requestId: question.id, answers: {mode: 'auto', other: 'y'}}), {status: 400});
  await service.answer(id, {requestId: question.id, answers: {mode: 'auto', name: 'report'}});
  await service.read(id); // wait for preceding websocket messages to reach the fixture
  assert.deepEqual(approvals, [{id: 303, result: {decision: 'accept'}}, {id: 304, result: {decision: 'decline'}},
    {id: 305, result: {answers: {mode: {answers: ['auto']}, name: {answers: ['report']}}}}]);

  base.status = {type: 'idle'};
  turns[0].status = 'completed';
  service.close();
  service = openCodexDevelopment(options);
  assert.deepEqual(await service.send(id, message), first);
  assert.deepEqual((await service.models()).groups[0].models[0].efforts, ['xhigh']);
  await assert.rejects(service.send(id, {requestId: randomUUID(), text: 'invalid', selection: {...selectedModel, effort: 'bogus'}}), {status: 400});
  await assert.rejects(service.send(id, {requestId: randomUUID(), text: 'steer', selection: selectedModel, mode: 'steer'}), {status: 409});
  const lost = {requestId: randomUUID(), text: 'next change', selection: selectedModel};
  loseResponse = true;
  await assert.rejects(service.send(id, lost), {status: 503});
  assert.equal((await service.send(id, lost)).turnId, turns[0].id);
  await assert.rejects(service.send(id, {...lost, selection: undefined}), {status: 409});
  assert.equal(events.filter(method => method === 'turn/start').length, 2);
});
