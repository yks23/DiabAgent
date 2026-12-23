import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnoseWorkspace} from '../src/workspace-diagnostics.mjs';

const now = Date.parse('2026-12-05T12:00:00Z');
const iso = delta => new Date(now + delta).toISOString();
const relay = {baseUrl: 'https://relay.example.test/custom', deviceId: 'test-device', aiKey: 'test-relay-secret'};
const envelope = data => ({status: 'ok', data: {device_id: relay.deviceId, ...data}});
const tools = ['aaps_bolus', 'aaps_extended_bolus', 'aaps_temp_basal_absolute', 'aaps_temp_basal_percent'];
const status = {bg: 105, pump_connected: true, offline: false, status_received_at: iso(-5000)};
const log = (command, action, minutes, detail) => ({command_id: command, action, timestamp: iso(-minutes * 60000), detail});
const created = cmd => 'AI 创建命令 ' + cmd + ' (confidence=0.91)';
function run({responses = {}, agents = [], items = [], ns, history, failStatus} = {}) {
  const calls = [];
  const fetcher = async (input, options) => {
    const url = new URL(input);
    const endpoint = url.pathname.split('/').at(-1);
    calls.push({url, headers: new Headers(options.headers), method: options.method, redirect: options.redirect});
    if (endpoint === 'status' && failStatus) throw failStatus;
    const defaults = {
      status: envelope(status), glucose: envelope({entries: []}), audit: envelope({logs: []}),
      capabilities: Response.json({detail: 'Not Found'}, {status: 404}),
      'openapi.json': {paths: {'/api/v1/device/{device_id}/commands': {post: {}}}},
    };
    const body = responses[endpoint] ?? defaults[endpoint];
    if (body === undefined) throw Error('unexpected path: ' + endpoint);
    return body instanceof Response ? body : Response.json(body);
  };
  const report = diagnoseWorkspace({workspace: {id: 'example', relay, monitoring: ns ? {nightscout: ns} : {}},
    writeTools: tools, allowedTools: tools.slice(0, 3), agents, history: history ?? (async () => ({items})), fetcher, now});
  return {report, calls};
}
const checksOf = report => Object.fromEntries(report.checks.map(row => [row.id, row]));

test('checks both data sources, keeps their credentials separate and never submits an operation', async () => {
  const {report, calls} = run({ns: {url: 'https://cgm.example.test/ns', apiToken: 'test-cgm-token', authType: 'access_token'},
    responses: {
      'entries.json': [{sgv: 91, date: now - 20000}, {sgv: 212, date: now, isValid: false}],
      glucose: envelope({entries: [{value: 109, time: '2026-12-05T11:59:58'}]}),
    }});
  const result = await report, checks = checksOf(result);
  assert.equal(result.workspaceId, 'example');
  assert.equal(result.checkedAt, iso(0));
  assert.equal(checks.relay.status, 'ok');
  assert.equal(checks.pump.status, 'ok');
  assert.deepEqual(checks['glucose-relay'].reading, {value: 109, unit: 'mg/dL'});
  assert.match(checks['glucose-relay'].detail, /中转上报时间/);
  assert.equal(checks['glucose-relay'].at, iso(-2000));
  assert.deepEqual(checks['glucose-nightscout'].reading, {value: 91, unit: 'mg/dL'});
  assert.match(checks['glucose-nightscout'].detail, /采样时间/);
  assert.match(checks['command-interface'].detail, /v1/);
  assert.equal(checks['command-interface'].status, 'ok');
  assert.equal(calls.length, 6);
  for (const {method, headers, url, redirect} of calls) {
    assert.equal(method, 'GET');
    assert.equal(redirect, 'error');
    if (url.hostname === 'cgm.example.test') {
      assert.equal(headers.get('api-secret'), 'test-cgm-token');
      assert.equal(headers.has('X-AI-Key'), false);
    } else {
      assert.equal(url.hostname, 'relay.example.test');
      assert.equal(headers.has('api-secret'), false);
      assert.equal(headers.get('X-AI-Key'), url.pathname.endsWith('/openapi.json') ? null : relay.aiKey);
    }
  }
  assert.doesNotMatch(JSON.stringify(result), /test-relay-secret|test-cgm-token|https:\/\//);
});

test('denied, unknown or mismatched relay identity prevents dependent probes and credentials stay out of errors', async () => {
  for (const variant of [
    {responses: {status: Response.json({detail: relay.aiKey}, {status: 403})}},
    {responses: {status: envelope({device_id: 'other-device'})}},
    {failStatus: Error('transport for secret ' + relay.aiKey)},
  ]) {
    const {report, calls} = run(variant);
    const result = await report, checks = checksOf(result);
    assert.equal(calls.length, 1);
    assert.equal(checks.relay.status, 'error');
    assert.equal(checks['glucose-relay'].status, 'unknown');
    assert.equal(checks.pump.status, 'unknown');
    assert.equal(checks.receipts.status, 'unknown');
    assert.doesNotMatch(JSON.stringify(result), /test-relay-secret/);
  }
});

test('matches terminal acknowledgements to the exact command, separating grants and submission from execution', async () => {
  const {report} = run({agents: [{id: 'one', name: 'First', enabled: false, deviceTools: ['aaps_bolus'], availableDeviceTools: tools.slice(0, 3)}],
    items: [{operationId: 'exact', tool: 'aaps_temp_basal_absolute', status: 'pending', at: now - 1000},
      {operationId: 'local-success', tool: 'aaps_extended_bolus', status: 'succeeded', at: now - 600000}],
    responses: {audit: envelope({logs: [
      log('bolus-one', 'executed', 9, 'private receipt'), log('bolus-one', 'created', 10, created('BOLUS 0.5')),
      log('bolus-two', 'created', 1, created('BOLUS 0.5')), log('exact', 'failed', 2, 'private receipt'),
      log('unknown-basal', 'created', 3, created('BASAL 50 30')), log('unknown-basal', 'executed', 2, 'private receipt'),
      log('unrelated', 'executed', 0, 'private receipt'), log('older', 'executed', 24 * 60 + 2, 'private receipt'),
    ]})}});
  const result = await report;
  const [bolus, extended, absolute, percent] = result.operations;
  assert.deepEqual(bolus.authorizedAgents, [{id: 'one', name: 'First', enabled: false}]);
  assert.equal(bolus.receipt.status, 'pending');
  assert.equal(bolus.lastSuccessAt, iso(-9 * 60000));
  assert.equal(absolute.receipt.status, 'failed');
  assert.equal(absolute.receipt.timeKind, 'reported');
  assert.equal(absolute.lastSuccessAt, null);
  assert.equal(percent.receipt, null);
  assert.equal(percent.allowed, false);
  assert.equal(extended.receipt.timeKind, 'submitted');
  assert.equal(extended.receipt.status, 'succeeded');
  assert.equal(extended.lastSuccessAt, null);
  assert.doesNotMatch(JSON.stringify(result), /private receipt|BOLUS 0\.5/);
});

test('stale sample takes precedence over a fresh upload and stale pump and channel reports remain visible', async () => {
  const {report} = run({responses: {
    status: envelope({...status, status_received_at: iso(-12 * 60000), command_channel_online: false,
      source_timestamps: {bg: iso(-23 * 60000)}}),
    glucose: envelope({entries: [{value: 105, time: iso(-1000)}]}),
  }});
  const checks = checksOf(await report);
  assert.equal(checks['glucose-relay'].at, iso(-23 * 60000));
  assert.equal(checks['glucose-relay'].status, 'warning');
  assert.match(checks['glucose-relay'].detail, /采样时间/);
  assert.equal(checks.pump.status, 'warning');
  assert.match(checks.pump.detail, /超过 5 分钟/);
  assert.equal(checks['command-interface'].status, 'warning');
});

test('invalid protocol and wrong history identity do not produce positive evidence, even with a current heartbeat', async () => {
  const {report} = run({responses: {
    status: envelope({offline: false, last_seen: iso(0), pump_connected: true}),
    glucose: envelope({device_id: 'foreign', entries: [{value: 180, time: iso(0)}]}),
    audit: envelope({device_id: 'foreign', logs: []}),
    capabilities: envelope({protocol_version: 2}),
  }});
  const checks = checksOf(await report);
  assert.equal(checks.pump.status, 'warning');
  assert.ok(!checks.pump.at);
  assert.equal(checks['glucose-relay'].status, 'error');
  assert.ok(!checks['glucose-relay'].reading);
  assert.equal(checks.receipts.status, 'error');
  assert.equal(checks['command-interface'].status, 'error');
});
