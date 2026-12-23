import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createGoalConsole} from '../src/goal-console.mjs';

test('glucose feedback uses the logged-in agent scope for capture, status, evidence, changes and retry', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'feedback-console-'));
  const accessKey = 'b'.repeat(64);
  const id = 'e'.repeat(32);
  const summary = {id, agentId: 'alpha', workspaceId: 'one', sessionId: 'session-demo', turnId: 5, itemId: 7, text: '说明不清楚'};
  const evidence = {events: [{sample: 'private source'}]};
  let notices = 0, retries = 0, loads = 0, processing = {status: 'queued'};
  let submitted; const target = crypto.randomUUID();
  const store = {
    async handoff(key, threadId, service) { assert.equal(key, id); assert.equal(threadId, target); assert.ok(service); return {threadId}; },
    async submit(agentId, input) {submitted = {agentId, input}; return summary;},
    async list(agentId) {return agentId === 'alpha' ? [summary] : [];},
    async listWorkspace(workspaceId) {return workspaceId === 'one' ? [summary] : [];},
    async summary(key) {assert.equal(key, id); return summary;},
    async get(key) {assert.equal(key, id); loads++; return {...summary, evidence};},
  };
  const worker = {
    notify() {notices++;},
    async retry(key) {assert.equal(key, id); retries++; return {status: 'queued'};},
    async status(key) {assert.equal(key, id); return processing;},
    async legacy() {},
    async goal(key) {assert.equal(key, id); return {objective: '验证报告', events: []};},
    async changes(key) {assert.equal(key, id); return [{path: 'prompt.yml', diff: 'example'}];},
  };
  const nativeAgents = {async workspace(id) {
    if (!['one', 'two'].includes(id)) throw Object.assign(Error('workspace missing'), {status: 404});
    return {id};
  }};
  const server = createGoalConsole({root, accessKey, nativeAgents, agentFeedback: {store, worker, developerSessions: {}}});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  let cookie;
  const request = (uri, data, origin = base) => fetch(base + uri, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {origin, 'X-Sweet-Console': '1', 'Content-Type': 'application/json', ...(cookie && {cookie})},
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const route = '/api/dsh/feedback', main = route + '?agent=alpha', report = route + '/' + id;
  const input = {sessionId: summary.sessionId, turnId: 5, itemId: 7, text: summary.text, requestId: crypto.randomUUID()};
  assert.equal((await request(main)).status, 401);
  assert.equal((await request(main, input)).status, 401);
  const workspaceRoute = id => '/api/native-workspaces/' + id + '/feedback';
  assert.equal((await request(workspaceRoute('one'))).status, 401);
  const login = await request('/api/login', {key: accessKey});
  cookie = login.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await request(route, input)).status, 400);
  assert.equal((await request(main, input, 'https://elsewhere.invalid')).status, 403);
  const created = await request(main, input);
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), {...summary, processing:{status:'saved'}});
  assert.deepEqual(submitted, {agentId: 'alpha', input});
  assert.equal(notices, 0);
  assert.deepEqual(await (await request(main)).json(), {items: [{...summary, processing:{status:"saved"}}]});
  assert.deepEqual(await (await request(workspaceRoute('one'))).json(), {items: [{...summary, processing:{status:"saved"}}]});
  assert.deepEqual(await (await request(workspaceRoute('two'))).json(), {items: []});
  assert.equal((await request(workspaceRoute('missing'))).status, 404);
  assert.deepEqual(await (await request(route + '?agent=beta')).json(), {items: []});
  const detail = await (await request(report + '?agent=alpha')).json();
  assert.deepEqual(detail.changes, []);
  assert.equal(detail.goal.objective, '验证报告');
  processing = {status: 'completed'};
  assert.equal((await (await request(report + '?agent=alpha')).json()).changes.length, 1);
  assert.equal(loads, 0);
  for (const action of ['', '/evidence', '/retry']) {
    assert.equal((await request(report + action + '?agent=beta', action === '/retry' ? {} : undefined)).status, 404);
  }
  assert.equal(retries, 0);
  assert.equal(loads, 0);
  assert.deepEqual((await (await request(report + '/evidence?agent=alpha')).json()).evidence, evidence);
  assert.equal((await request(report + '/retry?agent=alpha', {})).status, 410);
  assert.equal(retries, 0);
  assert.equal((await request(report + '/send?agent=beta', {threadId:target})).status, 404);
  assert.deepEqual(await (await request(report + '/send?agent=alpha', {threadId:target})).json(), {threadId:target});
});
