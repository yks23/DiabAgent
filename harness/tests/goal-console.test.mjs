import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import http from 'node:http';
import {createGoalConsole} from '../src/goal-console.mjs';
import {parseInstanceConfig, profileForSnapshot} from '../src/goal-instance-config.mjs';
import {updateWriteBinding} from '../src/goal-relay-allowlist.mjs';

const accessKey = 'a'.repeat(64);
const SIMULATOR = 'https://relay.example/simulation';
const VIRTUAL_DEVICE = 'fixture-virtual-device';
const config = {
  objective: 'Always use fresh data', intervalMinutes: 35, patient: {ageYears: 32, weightKg: 65, heightCm: 170},
  model: {baseUrl: 'https://model.example/v1', model: 'fixture', apiKey: 'private-model', contextWindow: 65536, maxTokens: 8192},
  nightscout: {url: 'https://nightscout.example', authType: 'access_token', apiToken: 'private-ns'},
  relay: {mode: 'read', baseUrl: SIMULATOR, deviceId: VIRTUAL_DEVICE, aiKey: 'private-relay'},
};

test('validates manual profile and strips source credentials from config transitions', () => {
  const profile = {name: 'Fixture', timezone: 'Asia/Shanghai', units: 'mg/dL', dia: 5,
    rows: [{time: '00:00', basal: 0.5, sens: 40, ratio: 10, low: 90, high: 130}]};
  const parsed = parseInstanceConfig({...config, profile});
  assert.equal(profileForSnapshot(parsed.profile, '2026-11-18T00:00:00Z').store.Fixture.basal[0].timeAsSeconds, 0);
  assert.throws(() => parseInstanceConfig({...config, profile: {...profile, rows: [{...profile.rows[0], time: '01:00'}]}}));
  assert.throws(() => parseInstanceConfig({...config, model: {...config.model, baseUrl: 'https://other.example', apiKey: ''}}, parsed));
  assert.equal(parseInstanceConfig({...config, nightscout: {...config.nightscout, url: 'https://other.example', apiToken: ''}}, parsed).nightscout.apiToken, '');
  assert.equal(parseInstanceConfig({...config, nightscout: {...config.nightscout, url: 'https://5386.ns.example/'}}).nightscout.url, 'https://5386.ns.example');
  assert.throws(() => parseInstanceConfig({...config, nightscout: {...config.nightscout, url: 'https://127.0.0.1/'}}));
  assert.throws(() => parseInstanceConfig({...config, relay: {...config.relay, mode: 'write'}}));
});

test('private console imports legacy, creates, renames, isolates processes and masks secrets', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sweet-console-test-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const inactive = {state: 'inactive', enabled: false, pid: null};
  const live = {state: 'active', enabled: true, pid: 4321};
  const states = new Map([['legacy', live]]);
  const actions = [];
  const units = {status: async id => states.get(id) ?? inactive, async control(id, action) {
    actions.push([id, action]);
    states.set(id, action === 'start' ? live : inactive);
  }};
  const legacy = parseInstanceConfig({...config, relay: {...config.relay, mode: 'write'}}, undefined, {
    permits: relay => relay.baseUrl === SIMULATOR && relay.deviceId === VIRTUAL_DEVICE,
  });
  const allowlist = path.join(root, 'relay-write-bindings.json');
  await updateWriteBinding(allowlist, 'approve', legacy.relay);
  await writeFile(path.join(root, 'goal.json'), JSON.stringify(legacy), {mode: 0o600});
  await mkdir(path.join(root, 'state'));
  await writeFile(path.join(root, 'state', 'goal.json'), JSON.stringify({nextPeriodicAt: 200, runs: [
    {id: 'r1', status: 'failed', startedAt: 100, text: 'sensitive result',
      error: {kind: 'INVALID_WAKE', stage: 'goal_cycle', message: 'Invalid wake private-model private-relay private-ns'}},
  ]}));
  const server = createGoalConsole({root, accessKey, units, probeModel: async model => {
    if (model.apiKey === 'bad-model') throw Object.assign(Error('fixture rejected model credentials'), {status: 422});
  }, modelsFor: async () => ['fixture-model'], probeRelay: async relay => {
    if (relay.aiKey === 'bad-key') throw Object.assign(Error('fixture rejected credentials'), {status: 422});
    return {online: true};
  }});
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, opts = {}) => fetch(origin + '/api/' + route, {method: opts.method ?? 'POST', headers: {
    Origin: opts.origin ?? origin, 'X-Sweet-Console': '1', 'Content-Type': 'application/json', Cookie: opts.cookie ?? '',
  }, body: JSON.stringify(body)});
  assert.equal((await fetch(origin + '/api/agents')).status, 401);
  assert.equal((await post('login', {key: accessKey}, {origin: 'http://evil.example'})).status, 403);
  const login = await post('login', {key: accessKey});
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /Max-Age=2147483647/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const get = route => fetch(origin + '/api/' + route, {headers: {Cookie: cookie}});
  const current = await (await get('agents/legacy')).json();
  assert.match((await get('agents/legacy')).headers.get('set-cookie'), /Max-Age=2147483647/);
  assert.equal(current.runs[0].text, 'sensitive result');
  assert.equal(current.runs[0].error.kind, 'INVALID_WAKE');
  assert.match(current.runs[0].error.message, /Invalid wake/);
  assert.doesNotMatch(JSON.stringify(current.runs[0].error), /private-model|private-relay|private-ns/);
  assert.equal(current.system.pid, 4321);
  const approved = (await (await get('write-bindings')).json()).bindings;
  assert.equal(approved.length, 1);
  assert.equal(approved[0].deviceId, VIRTUAL_DEVICE);
  assert.equal(approved[0].aiKey, undefined);
  // The legacy console derives access from the current device binding. Exercise
  // read-only process isolation first, then the conflict after write access returns.
  await updateWriteBinding(allowlist, 'revoke', legacy.relay);
  const response = await post('agents', {name: 'New goal', config}, {cookie});
  assert.equal(response.status, 201);
  const created = await response.json();
  const id = created.id;
  assert.equal(created.system.state, 'inactive');
  assert.deepEqual(actions, []);
  assert.doesNotMatch(JSON.stringify(created), /private-model|private-ns|private-relay/);
  assert.equal(created.config.model.hasKey, true);
  assert.equal((await post('agents/' + id + '/start', {}, {cookie})).status, 200);
  const renamed = await (await post('agents/' + id + '/name', {name: 'Renamed'}, {cookie, method: 'PUT'})).json();
  assert.equal(renamed.name, 'Renamed');
  assert.deepEqual(actions, [[id, 'start']]);
  assert.equal((await post('agents/' + id + '/config', config, {cookie, method: 'PUT'})).status, 409);
  assert.equal((await post('agents/' + id + '/model', config.model, {cookie, method: 'PUT'})).status, 409);
  assert.equal((await post('agents/' + id + '/model-test', {...config.model, apiKey: ''}, {cookie})).status, 200);
  assert.deepEqual((await (await post('agents/' + id + '/model-list', {...config.model, apiKey: ''}, {cookie})).json()).models, ['fixture-model']);
  assert.equal((await post('agents/' + id + '/stop', {}, {cookie})).status, 200);
  assert.equal((await post('agents/' + id + '/model', {...config.model, apiKey: 'bad-model'}, {cookie, method: 'PUT'})).status, 422);
  const revised = {...config, model: {...config.model, apiKey: ''}, intervalMinutes: 120};
  assert.equal((await post('agents/' + id + '/config', revised, {cookie, method: 'PUT'})).status, 200);
  assert.equal((await post('agents/' + id + '/relay', {...config.relay, aiKey: 'bad-key'}, {cookie, method: 'PUT'})).status, 422);
  assert.equal((await (await get('agents/' + id)).json()).config.relay.mode, 'read');
  await updateWriteBinding(allowlist, 'approve', legacy.relay);
  assert.equal((await post('agents/' + id + '/relay', {...config.relay, aiKey: ''}, {cookie, method: 'PUT'})).status, 200);
  assert.equal((await post('agents/' + id + '/start', {}, {cookie})).status, 409);
  const saved = JSON.parse(await readFile(path.join(root, 'instances', id, 'goal.json'), 'utf8'));
  assert.equal(saved.model.apiKey, 'private-model');
  assert.equal(saved.intervalMinutes, 120);
  assert.equal((await (await get('agents/legacy')).json()).intervalMinutes, 35);
  const moved = {baseUrl: 'https://new-relay.example/proxy', deviceId: 'new-device', aiKey: 'fixture-new-key'};
  assert.equal((await (await post('agents/'+id+'/relay-test', moved, {cookie})).json()).mode, 'read');
  await updateWriteBinding(allowlist, 'approve', moved);
  const switched = await post('agents/'+id+'/relay', moved, {cookie, method: 'PUT'});
  assert.equal(switched.status, 200);
  assert.equal((await switched.json()).config.relay.mode, 'write');
  await updateWriteBinding(allowlist, 'revoke', moved);
  assert.equal((await (await get('agents/'+id)).json()).config.relay.mode, 'read');
});

test('console login persists across a server restart until explicit logout', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sweet-console-session-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const make = () => createGoalConsole({root, accessKey, units: {status: async () => ({state: 'inactive'})}});
  const first = make(); first.listen(0, '127.0.0.1'); await once(first, 'listening');
  const origin = 'http://127.0.0.1:' + first.address().port;
  const login = await fetch(origin + '/api/login', {method: 'POST', headers: {
    Origin: origin, 'X-Sweet-Console': '1', 'Content-Type': 'application/json'}, body: JSON.stringify({key: accessKey})});
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  await new Promise(resolve => first.close(resolve));
  const second = make(); second.listen(0, '127.0.0.1'); await once(second, 'listening');
  t.after(() => new Promise(resolve => second.close(resolve)));
  const origin2 = 'http://127.0.0.1:' + second.address().port;
  const authorized = await fetch(origin2 + '/api/agents', {headers: {Cookie: cookie}});
  assert.equal(authorized.status, 200);
  const logout = await fetch(origin2 + '/api/logout', {method: 'POST', headers: {
    Origin: origin2, 'X-Sweet-Console': '1', Cookie: cookie}});
  assert.equal(logout.status, 200);
  assert.equal((await fetch(origin2 + '/api/agents', {headers: {Cookie: cookie}})).status, 401);
});

test('prefixed HTTPS endpoint requires auth and same-origin mutation with a scoped secure cookie', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sweet-console-public-'));
  const host = 'console.example';
  const server = createGoalConsole({root, accessKey, publicHost: host, units: {status: async () => ({state: 'inactive'})}});
  t.after(async () => {server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(root, {recursive: true, force: true});});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const headers = {Host: host, 'X-Forwarded-Proto': 'https'};
  const request = (path, method, extra, body) => new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port: server.address().port, path, method,
      headers: {...headers, ...extra}}, res => {res.resume(); res.on('end', () => resolve(res));});
    req.on('error', reject);
    req.end(body);
  });
  const get = async path => (await request(path, 'GET')).statusCode;
  assert.equal(await get('/agent-console/'), 200);
  assert.equal(await get('/api/agents'), 404);
  assert.equal(await get('/agent-console/api/agents'), 401);
  const login = origin => request('/agent-console/api/login', 'POST', {
    Origin: origin, 'X-Sweet-Console': '1', 'Content-Type': 'application/json'}, JSON.stringify({key: accessKey}));
  assert.equal((await login('http://' + host)).statusCode, 403);
  const legit = await login('https://' + host);
  assert.equal(legit.statusCode, 200);
  assert.match(legit.headers['set-cookie'][0], /^__Secure-.*HttpOnly; SameSite=Strict; Path=\/agent-console\/; Secure;/);
});
