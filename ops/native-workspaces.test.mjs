import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {openNativeAgents} from './native-agents.mjs';
import {createGoalConsole} from '../harness/src/goal-console.mjs';

const original = {baseUrl: 'https://example.org/relay', deviceId: 'device', aiKey: 'old', mode: 'read'};
const replacement = {...original, baseUrl: 'https://other.example.org/relay', aiKey: 'new'};

async function fixture(t, withAgent = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'console-workspaces-'));
  const home = path.join(root, 'fixed');
  const runtime = path.join(root, 'runtime');
  const write = (file, value) => writeFile(path.join(root, file), JSON.stringify(value));
  const read = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));
  const probes = [];
  const deployment = {workspaces: [{id: 'existing', name: '初始工作区', home: 'fixed'}],
    agents: withAgent ? [{id: 'external', name: '原有 Agent', workspaceId: 'existing', home: 'fixed'}] : []};
  await mkdir(home);
  await mkdir(path.join(runtime, 'src'), {recursive: true});
  await write('fixed/glucose.json', {relay: original, nightscout: {url: 'https://old.example.org'},
    glucose: {unit: 'mmol/L', min: 5, max: 7}, deviceTools: []});
  await writeFile(path.join(runtime, 'src/goal-tool-specs.mjs'), 'export const goalToolSpecs = []; export const isGoalAction = () => false;');
  await writeFile(path.join(runtime, 'src/dsh-goal-config.mjs'), [
    'export const managedDeviceWriteMode = () => null;',
    'export const grantedDeviceTools = config => config.deviceTools ?? [];',
    'export const validateGoalConfig = config => config;',
  ].join('\n'));
  const open = () => openNativeAgents(root, home, runtime, async relay => {
    probes.push(relay);
    if (relay.aiKey === 'invalid') throw Error('连接验证失败');
  }, deployment);
  t.after(() => rm(root, {recursive: true, force: true}));
  return {root, open, read, write, probes};
}

test('workspace edits persist across restart, including legacy names, profile field clearing and configured removal', async t => {
  const {root, open, write, probes} = await fixture(t);
  let api = await open();
  await write('private/managed-native/names.json', {workspaces: {existing: '旧版重命名'}});
  const legacyId = 'a'.repeat(32);
  await write('private/managed-native/workspaces/' + legacyId + '.json', {name: '旧版连接', relay: replacement});
  api = await open();
  assert.equal((await api.workspaces()).find(w => w.id === 'existing').name, '旧版重命名');
  const added = await api.connect({name: '新连接', relay: {...original, deviceId: 'another'},
    deviceProfile: {displayName: ' 小泵 ', kind: 'pump'}});
  assert.deepEqual(added.deviceProfile, {displayName: '小泵', kind: 'pump'});
  assert.equal(JSON.stringify(added).includes('aiKey'), false);
  await Promise.all([api.updateWorkspace(added.id, {deviceProfile: {cgmModel: '传感器'}}), api.renameWorkspace(added.id, {name: '另一名称'})]);
  await api.updateWorkspace(added.id, {deviceProfile: {displayName: '', kind: ''}});
  await assert.rejects(api.updateWorkspace(added.id, {deviceProfile: {kind: 'invalid'}}), {status: 400});
  await assert.rejects(api.updateWorkspace(added.id, {deviceProfile: {pumpModel: 'x'.repeat(81)}}), {status: 400});
  await assert.rejects(api.updateWorkspace(added.id, {deviceProfile: {madeUp: 'test'}}), {status: 400});
  await assert.rejects(api.connect({name: '重复', relay: replacement}), {status: 409});
  await assert.rejects(api.updateWorkspace(legacyId, {relay: {...original, deviceId: 'changed', aiKey: ''}}), {status: 400});
  await assert.rejects(api.updateWorkspace(legacyId, {name: '不能部分保存', relay: {...original, deviceId: 'changed', aiKey: 'invalid'}}), /连接验证失败/);
  await api.updateWorkspace('existing', {name: '新名', deviceProfile: {loopSystem: '自定义系统'}});
  api = await open();
  let rows = await api.workspaces();
  assert.equal(rows.find(w => w.id === legacyId).name, '旧版连接');
  assert.equal(rows.find(w => w.id === legacyId).baseUrl, replacement.baseUrl);
  assert.deepEqual(rows.find(w => w.id === added.id).deviceProfile, {cgmModel: '传感器'});
  assert.equal(rows.find(w => w.id === added.id).name, '另一名称');
  assert.equal(rows.find(w => w.id === 'existing').name, '新名');
  assert.equal(rows.find(w => w.id === 'existing').deviceProfile.loopSystem, '自定义系统');
  await api.deleteWorkspace('existing');
  await api.deleteWorkspace(added.id);
  api = await open();
  rows = await api.workspaces();
  assert.deepEqual(rows.map(w => w.id), [legacyId]);
  await assert.rejects(api.updateWorkspace('existing', {name: '已删除'}), {status: 404});
  assert.deepEqual(probes.map(item => item.aiKey), ['old', 'invalid']);
  assert.equal(JSON.parse(await readFile(path.join(root, 'fixed/glucose.json'), 'utf8')).relay.aiKey, 'old');
});

test('workspace binding preserves device history by URL and ID when rebinding an empty workspace', async t => {
  const {root, open, write, read} = await fixture(t);
  const api = await open();
  const archive = 'private/deleted-native/archived';
  await mkdir(path.join(root, archive, 'glucose/relay-requests'), {recursive: true});
  await write(archive + '/agent.json', {name: '归档 Agent', workspaceId: 'existing'});
  await write(archive + '/glucose/relay-requests/11111111-1111-1111-1111-111111111111.json',
    {audit: {at: 1, deviceId: original.deviceId, tool: 'example'}});
  assert.equal((await api.writeHistory('existing')).items.length, 1);
  await api.updateWorkspace('existing', {relay: replacement});
  assert.equal((await api.writeHistory('existing')).items.length, 0);
  assert.deepEqual((await read(archive + '/agent.json')).connection, {baseUrl: original.baseUrl, deviceId: original.deviceId});
  await api.updateWorkspace('existing', {relay: original});
  assert.equal((await api.writeHistory('existing')).items.length, 1);
});

test('a new Agent on a different device receives its workspace connection and its own monitoring defaults', async t => {
  const {root, open, write, read} = await fixture(t);
  await mkdir(path.join(root, 'runtime/scripts'));
  await writeFile(path.join(root, 'runtime/scripts/dsh-native-launch.mjs'), '');
  for (const file of ['model.json', 'network.json']) await write('fixed/' + file, {});
  const api = await open();
  try {
    await api.updateWorkspace('existing', {relay: replacement});
    const agent = await api.create({name: '示例', workspaceId: 'existing', deviceTools: []});
    const config = await read('private/managed-native/' + agent.id + '/glucose.json');
    assert.equal(config.relay.baseUrl, replacement.baseUrl);
    assert.equal(config.relay.aiKey, replacement.aiKey);
    assert.equal(config.nightscout, undefined);
    assert.equal(config.glucose, undefined);
    assert.equal(config.dailyReview, undefined);
  } finally { await api.close(); }
});

test('key rotation keeps Agent permissions and uses the new key on the next start', async t => {
  const {open, read, write, probes} = await fixture(t, true);
  let api = await open();
  await api.updateWorkspace('existing', {relay: {...original, aiKey: ''}});
  assert.equal(probes.length, 0);
  await assert.rejects(api.updateWorkspace('existing', {relay: {...original, aiKey: 'rotated'}}), {status: 409});
  await write('fixed/agent-lifecycle.json', {action: 'stop'});
  await assert.rejects(api.updateWorkspace('existing', {relay: replacement}), {status: 409});
  await assert.rejects(api.deleteWorkspace('existing'), {status: 409});
  await api.updateWorkspace('existing', {relay: {...original, aiKey: 'rotated'}});
  api = await open();
  await api.control('external', 'start');
  const config = await read('fixed/glucose.json');
  assert.equal(config.relay.aiKey, 'rotated');
  assert.deepEqual(config.deviceTools, []);
  assert.equal(config.relay.mode, original.mode);
});

test('diagnoses saved and draft connections through the authenticated console without starting an Agent or persisting a draft', async t => {
  const {open, root} = await fixture(t);
  const nativeAgents = await open();
  const accessKey = 'a'.repeat(64);
  const proxy = createGoalConsole({root, accessKey, nativeAgents});
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await nativeAgents.close();
  });
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  const clientFetch = globalThis.fetch;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const endpoint = url.pathname.split('/').at(-1);
    const headers = new Headers(options.headers);
    calls.push({endpoint, host: url.host, aiKey: headers.get('X-AI-Key'), method: options.method});
    if (endpoint === 'entries.json') return Response.json([]);
    if (endpoint === 'openapi.json' || endpoint === 'capabilities') return Response.json({}, {status: 404});
    const data = {device_id: 'device', ...({audit: {logs: []}, glucose: {entries: []}}[endpoint])};
    return Response.json({status: 'ok', data});
  });
  let cookie = '';
  const post = (route, body, from = origin) => clientFetch(origin + '/api/' + route, {method: 'POST',
    headers: {cookie, origin: from, 'X-Sweet-Console': '1', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const saved = 'native-workspaces/existing/diagnostics', draft = 'native-workspaces/diagnostics';
  assert.equal((await post(saved, {})).status, 401);
  const login = await post('login', {key: accessKey});
  cookie = login.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await post(saved, {}, 'https://foreign.example')).status, 403);
  assert.equal((await post(saved, {relay: replacement})).status, 400);
  assert.equal((await post(draft, {relay: {...replacement, aiKey: ''}})).status, 400);
  assert.equal(calls.length, 0);
  const first = await post(saved, {});
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.equal(result.workspaceId, 'existing');
  assert.ok(result.checks.some(row => row.id === 'glucose-nightscout'));
  assert.equal(calls.find(c => c.endpoint === 'status')?.aiKey, original.aiKey);
  calls.length = 0;
  const unsaved = await post(draft, {relay: replacement});
  assert.equal(unsaved.status, 200);
  const report = await unsaved.json();
  assert.equal(report.workspaceId, null);
  assert.ok(!report.checks.some(row => row.id === 'glucose-nightscout'));
  assert.ok(calls.every(call => call.host === 'other.example.org' && call.method === 'GET'));
  assert.equal(calls.find(c => c.endpoint === 'status')?.aiKey, replacement.aiKey);
  assert.deepEqual((await nativeAgents.workspaces()).map(w => w.baseUrl), [original.baseUrl]);
  assert.deepEqual(await nativeAgents.list(), []);
});

test('the workspace chart shares device reads without an Agent and discards responses after a connection change', async t => {
  const {open, root} = await fixture(t);
  await writeFile(path.join(root, 'runtime/src/workspace-device-overview.mjs'), `
    export async function readWorkspaceDeviceOverview({relay}) {
      const response = await fetch(relay.baseUrl, {headers:{'X-AI-Key':relay.aiKey}});
      return response.json();
    }
  `);
  const nativeAgents = await open();
  const key = 'c'.repeat(64);
  const proxy = createGoalConsole({root, accessKey:key, nativeAgents});
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await nativeAgents.close();
  });
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  const clientFetch = globalThis.fetch;
  const calls = [];
  let release, arrived;
  const firstRequest = new Promise(resolve => { arrived = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, {headers}) => {
    calls.push([url, headers['X-AI-Key']]);
    if (url === original.baseUrl) { arrived(); await pending; }
    return Response.json({trend:{points:[{at:1000, mmolL:5.2}]}});
  });
  const route = origin + '/api/native-workspaces/existing/device';
  assert.equal((await clientFetch(route)).status,401);
  const login = await clientFetch(origin + '/api/login', {method:'POST',
    headers:{origin, 'X-Sweet-Console':'1', 'Content-Type':'application/json'}, body:JSON.stringify({key})});
  const headers = {cookie:login.headers.getSetCookie()[0].split(';')[0]};
  assert.deepEqual(await nativeAgents.list(), []);
  const oldRead = clientFetch(route,{headers});
  await firstRequest;
  await nativeAgents.updateWorkspace('existing', {relay:replacement});
  release();
  assert.equal((await oldRead).status,409);
  const reads = await Promise.all([clientFetch(route,{headers}), clientFetch(route,{headers})]);
  for (const read of reads) {
    assert.equal(read.status,200);
    assert.deepEqual((await read.json()).trend.points,[{at:1000,mmolL:5.2}]);
  }
  assert.deepEqual(calls, [[original.baseUrl,original.aiKey],[replacement.baseUrl,replacement.aiKey]]);
  assert.equal((await clientFetch(origin + '/api/native-workspaces/missing/device',{headers})).status,404);
});

test('manual requests belong to the workspace and survive agent changes, retries and restarts', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workspace-actors-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = path.join(root, 'fixed');
  await mkdir(home);
  const relay = {baseUrl: 'https://fixture.invalid/aapssim', deviceId: 'virtual-simulation-test', aiKey: 'fixture', mode: 'virtual-write'};
  await writeFile(path.join(home, 'glucose.json'), JSON.stringify({relay}));
  const runtime = path.resolve(import.meta.dirname, '../private/native-runtime');
  const open = () => openNativeAgents(root, home, runtime, async () => {},
    {workspaces: [{id: 'room', name: '工作区', home: 'fixed'}]});
  let registry = await open();
  t.after(() => registry.close());
  let submissions = 0, auditAvailable = true;
  const operationId = 'cmd_synthetic';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const address = new URL(url);
    assert.equal(address.origin, 'https://fixture.invalid');
    const endpoint = address.pathname.split('/').at(-1);
    let data;
    if (endpoint === 'capabilities') return Response.json({}, {status: 404});
    if (endpoint === 'commands') {
      assert.equal(options.method, 'POST');
      assert.equal(JSON.parse(options.body).skip_safety, false);
      submissions++;
      data = {command_id: operationId, status: 'approved'};
    } else if (endpoint === 'status') data = {device_id: relay.deviceId};
    else if (endpoint === 'audit') data = {device_id: relay.deviceId, logs: auditAvailable ? [{command_id: operationId, action: 'executed', timestamp: '2026-01-01T00:00:01Z'}] : []};
    else assert.fail('unexpected fixture route');
    return Response.json({status: 'ok', data});
  });
  const workspace = await registry.workspace('room');
  const operator = {id: 'user1', displayName: '测试人员'};
  const request = {tool: 'aaps_record_carbs', args: {carbsG: 1}, binding: workspace.binding,
    requestId: '00000000-0000-0000-0000-000000000001'};
  await assert.rejects(registry.workspaceManual('room', {...request, binding: 'old'}, operator), {status: 409});
  await assert.rejects(registry.workspaceManual('room', {...request, args: {}}, operator), {status: 400});
  const result = await registry.workspaceManual('room', request, operator);
  assert.equal(result.status, 'pending');
  await registry.close();
  registry = await open();
  assert.deepEqual(await registry.workspaceManual('room', request, operator), result);
  await assert.rejects(registry.workspaceManual('room', {...request, args: {carbsG: 2}}, operator), {status: 409});
  assert.equal(submissions, 1);
  const receipt = await registry.workspaceManual('room', {operationId, binding: workspace.binding}, operator, true);
  assert.equal(receipt.status, 'succeeded');
  auditAvailable = false;
  await registry.close();
  registry = await open();
  const manual = await registry.writeHistory('room', null, 'manual');
  assert.equal(manual.items.length, 1);
  assert.deepEqual(manual.items[0].operator, {id: 'user1', name: '测试人员'});
  assert.equal(manual.items[0].agentId, null);
  assert.equal(manual.items[0].sessionId, null);
  assert.equal(manual.items[0].status, 'succeeded');
  assert.equal(manual.items[0].receiptAt, Date.parse('2026-01-01T00:00:01Z'));
  assert.equal(manual.items[0].clientRequestId, result.clientRequestId);
  const ids = ['a'.repeat(32), 'b'.repeat(32)];
  for (const [index, id] of ids.entries()) {
    const dir = registry.home(id);
    const journal = path.join(dir, 'glucose', 'relay-requests');
    await mkdir(journal, {recursive: true});
    await writeFile(path.join(dir, 'agent.json'), JSON.stringify({name: '同名助手', workspaceId: 'room'}));
    await writeFile(path.join(dir, 'glucose.json'), JSON.stringify({relay: {...relay, mode: 'read'}, deviceTools: []}));
    const key = '00000000-0000-0000-0000-00000000000' + (index + 2);
    await writeFile(path.join(journal, key + '.json'), JSON.stringify({audit: {at: index + 1, sessionId: 's' + index, toolCallId: 'call-' + index, turn: index + 1,
      deviceId: relay.deviceId, source: 'agent', tool: 'aaps_cancel_temp_basal', parameters: {}}, receipt: {status: 'unverified'}}));
  }
  const first = await registry.writeHistory('room');
  assert.deepEqual(first.items.map(row => row.agentId), [null, ids[1], ids[0]]);
  assert.equal(first.actors.length, 2);
  await registry.renameAgent(ids[0], {name: '已更名'});
  await registry.control(ids[0], 'delete');
  const archived = await registry.writeHistory('room', null, 'agent:' + ids[0]);
  assert.equal(archived.items.length, 1);
  assert.equal(archived.items[0].sessionId, 's0');
  assert.equal(archived.items[0].turn, 1);
  assert.equal(archived.items[0].toolCallId, 'call-0');
  assert.equal(archived.items[0].agent, '已更名');
  await registry.control(ids[1], 'delete');
  assert.equal((await registry.writeHistory('room')).items.length, 3);
  await registry.updateWorkspace('room', {manualToolNames: []});
  await assert.rejects(registry.workspaceManual('room', request, operator), {status: 403});
  assert.equal((await registry.workspaceManual('room', {operationId, binding: workspace.binding}, operator, true)).status, 'succeeded');
  assert.equal(submissions, 1);
  const rebound = await registry.updateWorkspace('room', {relay: {...relay, baseUrl: 'https://other.invalid/aapssim'}});
  assert.notEqual(rebound.binding, workspace.binding);
  assert.equal((await registry.writeHistory('room')).items.length, 0);
  // Exercise the native agent writer as well as the HTTP operator entry point.
  const {openGoalData} = await import('../private/native-runtime/src/dsh-goal-data.mjs');
  const dir = path.join(root, 'isolated-agent');
  const signal = new AbortController().signal;
  const writer = openGoalData({relay, deviceTools: ['aaps_record_carbs']}, dir, 'test-session', signal);
  try {
    const written = await writer.submitDeviceAction('aaps_record_carbs', {carbsG: 1}, {signal, callId: 'call-fixture', turn: 7});
    const filename = path.join(dir, 'relay-requests', written.clientRequestId + '.json');
    const {audit} = JSON.parse(await readFile(filename, 'utf8'));
    assert.equal(audit.source, 'agent');
    assert.equal(audit.sessionId, 'test-session');
    assert.equal(audit.toolCallId, 'call-fixture');
    assert.equal(audit.turn, 7);
    assert.equal(audit.operator, undefined);
  } finally { writer.close(); }

});

test('a workspace with no agents can store the original meal photo, list it and read it again', async t => {
  const {open, root} = await fixture(t);
  const registry = await open();
  const key = 'a'.repeat(64);
  const server = createGoalConsole({root, accessKey: key, nativeAgents: registry});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await registry.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = {origin, 'X-Sweet-Console':'1', 'Content-Type':'application/json'};
  const post = (route, body) => fetch(origin + '/api/' + route, {method:'POST', headers, body:JSON.stringify(body)});
  const route = 'native-workspaces/existing/meals';
  const requestId = '00000000-0000-0000-0000-000000000001';
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEgQGA60e6kgAAAABJRU5ErkJggg==','base64');
  const body = {requestId, uploadedAt:new Date().toISOString(), image:{name:'午餐', mediaType:'image/png', data:bytes.toString('base64')}};
  assert.equal((await post(route, body)).status, 401);
  const login = await post('login', {key});
  headers.cookie = login.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await post(route, body)).status, 201);
  assert.equal((await post(route, body)).status, 201);
  const rows = await (await fetch(origin + '/api/' + route, {headers})).json();
  assert.deepEqual(rows.map(row => row.id), [requestId]);
  const img = await fetch(origin + '/api/' + route + '/' + requestId + '/photo', {headers});
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), bytes);
  assert.deepEqual(await registry.list(), []);
});
