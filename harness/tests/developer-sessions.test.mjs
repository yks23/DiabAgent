import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createGoalConsole} from '../src/goal-console.mjs';
import {openDeveloperSessionClient, publishDeveloperEvents} from '../src/developer-session-link.mjs';

const thread = '019bbbee-1111-7111-aaaa-0123456789ab';
const requestId = '00000000-1111-4111-8888-123456789abc';
const api = '/api/developer/sessions';
const key = 'a'.repeat(64);

async function consoleFixture(t, options) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'developer-console-'));
  const server = createGoalConsole({root, accessKey: key, ...options});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  const get = route => fetch(base + route, {headers: {cookie}});
  const post = (route, data, origin = base) => fetch(base + route, {method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Sweet-Console': '1', origin, cookie},
    body: JSON.stringify(data)});
  const login = async () => {
    const response = await post('/api/login', {key});
    assert.equal(response.status, 200);
    cookie = response.headers.getSetCookie()[0].split(';')[0];
  };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, {recursive: true, force: true});
  });
  return {get, post, login};
}

test('developer sessions share platform auth, validate requests and keep the project adapter narrow', async t => {
  const calls = [];
  const modelCatalog = {groups: [{id: 'p', models: [{id: 'm', efforts: ['high']}]}]};
  const developerSessions = {
    models: async () => modelCatalog,
    list: async options => ({sessions: [], cursor: options.cursor}),
    read: async id => ({id, messages: []}),
    send: async (id, input) => { calls.push({id, input}); return {accepted: true}; },
    respond: async (id, input) => { calls.push({id, input}); return {ok: true}; },
    answer: async (id, input) => { calls.push({id, input}); return {ok: true}; },
  };
  const {get, post, login} = await consoleFixture(t, {developerSessions});
  const message = api + '/' + thread + '/messages';
  const approval = api + '/' + thread + '/approval';
  assert.equal((await get(api)).status, 401);
  assert.equal((await get(api + '/models')).status, 401);
  assert.equal((await post(message, {requestId, text: 'hello'})).status, 401);
  await login();
  assert.deepEqual(await (await get(api + '/models')).json(), modelCatalog);
  assert.deepEqual(await (await get(api + '?cursor=page2')).json(), {sessions: [], cursor: 'page2'});
  assert.deepEqual(await (await get(api + '/' + thread)).json(), {id: thread, messages: []});
  assert.equal((await post(message, {requestId, text: 'hi'}, 'https://unrelated.example')).status, 403);
  assert.equal((await post(message, {requestId: '', text: 'hi'})).status, 400);
  assert.equal((await post(approval, {requestId: 'q', decision: 'approveAlways'})).status, 400);
  assert.equal((await get(api + '/' + thread + '/tools')).status, 404);
  assert.equal((await post(message, {requestId, text: '修改界面', cwd: '/elsewhere'})).status, 202);
  assert.equal((await post(approval, {requestId: 'q', decision: 'decline'})).status, 200);
  assert.equal((await post(api + '/' + thread + '/input', {requestId: 'x', answers: {choice: '继续'}})).status, 200);
  const selection = {provider: 'p', model: 'm', effort: 'high'};
  assert.equal((await post(message, {requestId, text: '配置', selection: {...selection, baseUrl: 'private'}})).status, 202);
  assert.equal((await post(message, {requestId, text: '配置', selection: {model: 'm'}})).status, 400);
  assert.deepEqual(calls, [{id: thread, input: {requestId, text: '修改界面'}},
    {id: thread, input: {requestId: 'q', decision: 'decline'}},
    {id: thread, input: {requestId: 'x', answers: {choice: '继续'}}}, {id: thread, input: {requestId, text: '配置', selection}}]);
});

test('the separate device console has no development endpoint, and an offline adapter reports an error', async t => {
  const standalone = await consoleFixture(t, {workspaceOnly: true});
  await standalone.login();
  assert.equal((await standalone.get(api)).status, 404);
  const client = openDeveloperSessionClient(path.join(os.tmpdir(), 'missing-sweet-codex-' + process.pid + '.sock'));
  await assert.rejects(client.list({}), {status: 503});
});

test('new, fork and additional context accept only project-scoped input', async t => {
  const calls = [];
  const adapter = Object.fromEntries(['create', 'fork', 'send'].map(method => [method, async (...args) => {
    calls.push([method, ...args]);
    return {session: {id: thread}};
  }]));
  const {post, login} = await consoleFixture(t, {developerSessions: adapter});
  const fork = api + '/' + thread + '/fork', messages = api + '/' + thread + '/messages';
  const body = {requestId, text: '继续测试', cwd: '/other', grantRoot: true};
  assert.equal((await post(api, body)).status, 401);
  assert.equal((await post(fork, body)).status, 401);
  await login();
  assert.equal((await post(api, body)).status, 201);
  assert.equal((await post(fork, body)).status, 201);
  assert.equal((await post(messages, {...body, mode: 'steer', retryFailed: true})).status, 202);
  assert.equal((await post(messages, {...body, mode: 'shell'})).status, 400);
  assert.deepEqual(calls, [['create', {requestId, text: body.text}], ['fork', thread, {requestId}],
    ['send', thread, {requestId, text: body.text, mode: 'steer', retryFailed: true}]]);
});

test('incremental private events reach authenticated clients, stay thread-scoped and close on logout', {timeout: 10000}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'developer-events-'));
  const socket = path.join(root, 'bridge.sock');
  let emit, closed;
  const unsubscribed = new Promise(resolve => { closed = resolve; });
  const bridge = http.createServer((req, res) => {
    assert.equal(req.url, api + '/' + thread + '/events');
    void publishDeveloperEvents({subscribe: async (id, notify) => {
      emit = notify;
      notify({threadId: id, type: 'reset'});
      return closed;
    }}, thread, res);
  });
  bridge.listen(socket);
  await once(bridge, 'listening');
  t.after(async () => {
    bridge.closeAllConnections();
    await new Promise(resolve => bridge.close(resolve));
    await rm(root, {recursive: true, force: true});
  });
  const {get, post, login} = await consoleFixture(t, {developerSessions: openDeveloperSessionClient(socket)});
  const route = api + '/' + thread + '/events';
  assert.equal((await get(route)).status, 401);
  await login();
  const response = await get(route);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  let output = '';
  async function until(match) {
    while (!output.includes(match)) {
      const {done, value} = await reader.read();
      assert.equal(done, false);
      output += Buffer.from(value).toString();
    }
  }
  await until('"type":"reset"');
  emit({threadId: requestId, type: 'message', message: {text: 'wrong-thread'}});
  emit({threadId: thread, type: 'message', message: {text: 'first-delta'}});
  await until('first-delta');
  assert.equal((await post('/api/logout', {})).status, 200);
  emit({threadId: thread, type: 'message', message: {text: 'private-after-logout'}});
  await until('signed-out');
  assert.doesNotMatch(output, /wrong-thread|private-after-logout/);
  assert.equal((await reader.read()).done, true);
  await unsubscribed;
});
