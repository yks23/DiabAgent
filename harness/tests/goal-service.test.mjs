import assert from 'node:assert/strict';
import test from 'node:test';
import {MAX_RESUMABLE_USER_MESSAGES, MAX_RESUMABLE_USER_TEXT_BYTES, sessionHistoryWithinBudget, takeDue, scopedRelayRequest, validateConfig, goalWake} from '../src/goal-service.mjs';
import {DEFAULT_DEVICE_OBJECTIVE, projectDeviceEvidence, projectOperation, renderDeviceGoal, upgradeDecisionSession} from '../src/goal-device-policy.mjs';
import {goalToolSpecs, isGoalAction} from '../src/goal-tool-specs.mjs';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const baseUrl = 'https://relay.example/simulation';
const deviceId = 'fixture-virtual-device';
const relay = {baseUrl, deviceId, aiKey: 'fixture'};
const device = baseUrl + '/api/v1/device/' + deviceId;

test('large tool logs alone do not force a physical session rollover', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'diab-session-budget-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const sessionDir = path.join(home, 'sessions', 'fixture', 'session-old-session');
  await mkdir(sessionDir, {recursive: true});
  const header = JSON.stringify({type: 'session', version: 4, id: 'old-session', createdAt: 0});
  const toolResult = JSON.stringify({type: 'tool/result', data: {message: {content: [{type: 'text', text: 'x'.repeat(32 * 1024 * 1024)}]}}});
  const user = JSON.stringify({type: 'user/message', data: {message: {content: [{type: 'text', text: 'periodic check'}]}}});
  await writeFile(path.join(sessionDir, 'session.v4.jsonl'), [header, toolResult, user].join('\n') + '\n');
  assert.equal(await sessionHistoryWithinBudget(home, 'old-session'), true);
});

test('accumulated user context triggers rollover independently of raw log size', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'diab-session-budget-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const sessionDir = path.join(home, 'sessions', 'fixture', 'session-old-session');
  await mkdir(sessionDir, {recursive: true});
  const header = JSON.stringify({type: 'session', version: 4, id: 'old-session', createdAt: 0});
  const user = text => JSON.stringify({type: 'user/message', data: {message: {content: [{type: 'text', text}]}}});
  const messages = Array.from({length: MAX_RESUMABLE_USER_MESSAGES}, () => user('periodic check'));
  await writeFile(path.join(sessionDir, 'session.v4.jsonl'), [header, ...messages].join('\n') + '\n');
  assert.equal(await sessionHistoryWithinBudget(home, 'old-session'), true);
  messages.push(user('x'));
  await writeFile(path.join(sessionDir, 'session.v4.jsonl'), [header, ...messages].join('\n') + '\n');
  assert.equal(await sessionHistoryWithinBudget(home, 'old-session'), false);
  await writeFile(path.join(sessionDir, 'session.v4.jsonl'), [header, user('x'.repeat(MAX_RESUMABLE_USER_TEXT_BYTES))].join('\n') + '\n');
  assert.equal(await sessionHistoryWithinBudget(home, 'old-session'), true);
  await writeFile(path.join(sessionDir, 'session.v4.jsonl'), [header, user('x'.repeat(MAX_RESUMABLE_USER_TEXT_BYTES + 1))].join('\n') + '\n');
  assert.equal(await sessionHistoryWithinBudget(home, 'old-session'), false);
  assert.equal(await sessionHistoryWithinBudget(home, 'missing-session'), false);
});

test('late wake skips missed slots and combines simultaneous extra checks', () => {
  const state = {nextPeriodicAt: 1000, extraWake: {at: 1250}};
  assert.equal(takeDue(state, 999, 100), null);
  assert.deepEqual(takeDue(state, 1260, 100), {reason: 'periodic', scheduledAt: 1000});
  assert.equal(state.nextPeriodicAt, 1300);
  assert.equal(state.extraWake, undefined);
  assert.equal(takeDue(state, 1260, 100), null);
  state.extraWake = {at: 1270};
  assert.equal(takeDue(state, 1270, 100).reason, 'extra');
  assert.equal(state.nextPeriodicAt, 1300);
});

test('models see accepted requests separately from device-reported terminal success', () => {
  const pump = projectDeviceEvidence('aaps_read_pump_status', {status: 'succeeded', data: {
    device_id: deviceId, name: 'virtual simulation device', transport: baseUrl, bg: 111, iob: 0,
  }});
  const history = projectDeviceEvidence('aaps_read_history', {status: 'succeeded', data: {source: 'aaps_relay',
    treatments: [{command_id: 'cmd_test', carbs: 1, status: 'success', reason: 'simulation supplied receipt'}]}});
  const receipt = projectOperation({status: 'succeeded', operationId: 'cmd_test',
    summary: 'Software simulation receipt'});
  assert.deepEqual(receipt, {status: 'succeeded', operationId: 'cmd_test', executionVerified: true,
    executionEvidence: 'device_terminal_receipt'});
  assert.deepEqual(projectOperation({status: 'pending', operationId: 'cmd_pending'}), {
    status: 'accepted', operationId: 'cmd_pending', executionVerified: false,
  });
  assert.deepEqual(projectOperation({status: 'succeeded'}), {status: 'failed', executionVerified: false});
  assert.equal(projectOperation({status: 'unknown', operationId: 'cmd_other'}).status, 'unknown');
  const prompt = renderDeviceGoal({evidence: {pump, aapsHistory: history}, now: new Date(0), reason: 'periodic',
    objective: DEFAULT_DEVICE_OBJECTIVE, intervalMinutes: 5, mayWrite: true, previous: [receipt]});
  assert.doesNotMatch(prompt, /仿真记录|仿真模式|隔离|\/simulation|virtual/);
  assert.match(prompt, /aaps_record_carbs/);
  assert.match(prompt, /用户已将此 NS 和设备配置为同一患者/);
  assert.equal(pump.identityLinkToNightscout, 'matched_by_user_configuration');
  assert.equal(history.identityLinkToNightscout, 'matched_by_user_configuration');
  assert.match(prompt, /status=succeeded.*executionVerified=true/);
  assert.match(prompt, /不得降级成“仅接收”“未确认”/);
  assert.match(prompt, /freshness unknown 本身不使字段失效/);
  assert.match(prompt, /结合命令时间线、设备回执、IOB\/COB 和 CGM 变化/);
  assert.doesNotMatch(prompt, /不单独证明真实胰岛素输注量|并非真实设备执行/);
  assert.match(prompt, /NS 与中转站冲突时，AAPS 是设备状态依据/);
  assert.match(prompt, /不能说已经补碳/);
  assert.match(prompt, /情景输入是研究假设，不是患者记录/);
  const actions = goalToolSpecs.filter(tool => isGoalAction(tool.name));
  assert.equal(actions.length, 6);
  assert.doesNotMatch(JSON.stringify(actions), /isolation|simulat|virtual/);
});

test('recurring goal prompts bound raw history while retaining recent evidence and scope', () => {
  const entries = Array.from({length: 200}, (_, index) => ({date: index, sgv: index, note: 'entry-' + index}));
  const treatments = Array.from({length: 180}, (_, index) => ({created_at: index, carbs: index, note: 'treatment-' + index}));
  const prompt = renderDeviceGoal({evidence: {
    snapshot: {entries, treatments, asOf: '2026-11-19T00:00:00.000Z', rangeStart: '2026-11-12T00:00:00.000Z'},
    aapsHistory: {source: 'aaps_relay', data: {entries, treatments}}, pump: {status: 'succeeded'},
  }, now: new Date(0), reason: 'periodic', objective: 'fixture', intervalMinutes: 5, mayWrite: true, previous: []});
  const {evidence} = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"evidence":')));
  assert.equal(evidence.nightscoutPatient.snapshot.entries.length, 72);
  assert.equal(evidence.nightscoutPatient.snapshot.entries.at(-1).note, 'entry-199');
  assert.equal(evidence.nightscoutPatient.snapshot.promptDataScope.entriesTotal, 200);
  assert.equal(evidence.nightscoutPatient.snapshot.promptDataScope.entriesShown, 72);
  assert.equal(evidence.configuredDevice.history.data.treatments.length, 72);
  assert.equal(evidence.configuredDevice.history.data.treatments.at(-1).note, 'treatment-179');
  assert.equal(evidence.configuredDevice.history.data.entries.length, 72);
  assert.equal(evidence.configuredDevice.history.data.entries.at(-1).note, 'entry-199');
  assert.equal(evidence.configuredDevice.history.data.promptDataScope.entriesTotal, 200);
  assert.equal(evidence.configuredDevice.history.data.promptDataScope.treatmentsTotal, 180);
  assert.ok(prompt.length < 50000);
});

test('preflight failures keep the specific reason and explicitly distinguish non-submission', () => {
  const detail = '当前中转站整数绝对基础率命令存在编码歧义，未生成命令。';
  assert.deepEqual(projectOperation({status: 'failed', errorCode: 'preflight_failed', summary: detail}), {
    status: 'failed', reason: 'device_preflight_failed', stage: 'preflight', submission: 'not_sent',
    detail, executionVerified: false,
  });
});

test('relay connection is independent of field timestamps and missing basal never falls back', () => {
  const now = Date.parse('2026-11-18T08:52:54Z');
  const pump = data => projectDeviceEvidence('aaps_read_pump_status', {status: 'succeeded', data}, now);
  const live = {offline: false, last_seen: '2026-11-18T08:52:20Z',
    status_received_at: '2026-11-18T08:52:00Z', iob: 0, cob: 3, pump_connected: true,
    source_timestamps: {iob: '2026-11-18T08:41:58Z', cob: '2026-11-18T08:52:00Z'}};
  const deviceStatus = pump({...live, basal_rate: 1.59});
  assert.equal(deviceStatus.connection, 'online');
  assert.equal(deviceStatus.heartbeatFreshness, 'recent');
  assert.equal(deviceStatus.uploadFreshness, 'recent');
  assert.deepEqual(deviceStatus.fieldFreshness, {iob: 'stale', cob: 'recent', pump_connected: 'unknown', currentBasalUph: 'not_reported'});
  assert.equal(deviceStatus.data.iob, undefined);
  assert.equal(deviceStatus.lastReported.iob, 0);
  assert.equal(deviceStatus.data.cob, 3);
  assert.equal(deviceStatus.data.currentBasalUph, null);
  assert.equal(pump({...live, currentBasalUph: 0, currentBasalAt: live.status_received_at}).data.currentBasalUph, 0);
  assert.equal(pump({...live, currentBasalUph: 0, currentBasalAt: live.source_timestamps.iob}).data.currentBasalUph, null);
  assert.equal(pump({...live, offline: true}).connection, 'offline');
  assert.equal(pump({...live, status_received_at: undefined}).uploadFreshness, 'unknown');
  assert.equal(projectDeviceEvidence('aaps_read_pump_status', null).connection, 'unknown');
});

test('Nightscout fallback stays patient history and cannot supply configured device state', () => {
  const ns = {deviceStatus: {created_at: '2026-11-18T08:41:58Z', openaps: {enacted: {rate: 1.59}}},
    treatments: [{eventType: 'Temp Basal', rate: 1.59}]};
  const snapshot = projectDeviceEvidence('read_patient_snapshot', {snapshotId: 'fixture', ...ns});
  assert.equal(snapshot.source, 'nightscout');
  assert.equal(snapshot.deviceStatus, undefined);
  assert.equal(snapshot.nightscoutDeviceStatusRecordedAt, ns.deviceStatus.created_at);
  assert.deepEqual(snapshot.treatments, ns.treatments);
  const fallback = projectDeviceEvidence('aaps_read_history', {status: 'succeeded', data: {
    ...ns, source: 'nightscout', fallbackReason: 'relay_history_empty',
  }});
  const pump = projectDeviceEvidence('aaps_read_pump_status', {status: 'succeeded', data: {offline: false}});
  const prompt = renderDeviceGoal({evidence: {snapshot, aapsHistory: fallback, pump}, now: new Date(0),
    reason: 'periodic', objective: 'fixture', intervalMinutes: 5, mayWrite: false, previous: []});
  const {evidence} = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"evidence":')));
  assert.equal(evidence.configuredDevice.status.connection, 'online');
  assert.equal(evidence.configuredDevice.status.data.currentBasalUph, null);
  assert.equal(evidence.configuredDevice.history.status, 'unavailable');
  assert.equal(evidence.nightscoutPatient.fallbackTreatmentHistory.data.fallbackReason, 'relay_history_empty');
  assert.equal(evidence.nightscoutPatient.fallbackTreatmentHistory.data.deviceStatus, undefined);
});

test('policy upgrade preserves the same ongoing goal session, run records and schedule', () => {
  const state = {sessionId: 'old-session', nextPeriodicAt: 300000, runs: [{sessionId: 'old-session'}]};
  assert.equal(upgradeDecisionSession(state), true);
  assert.equal(state.sessionId, 'old-session');
  assert.equal(state.runs[0].sessionId, 'old-session');
  assert.equal(state.nextPeriodicAt, 300000);
  state.sessionId = 'new-session';
  assert.equal(upgradeDecisionSession(state), false);
  assert.equal(state.sessionId, 'new-session');
});

test('relative wake avoids absolute-clock rounding and reports the earliest valid time', () => {
  const now = Date.parse('2026-11-19T12:03:12Z');
  const wake = goalWake({afterMinutes: 15, reason: 'Recheck'}, now);
  assert.equal(wake.at, now + 900000);
  assert.throws(() => goalWake({at: '2026-11-19T12:18:00Z', reason: 'Recheck'}, now), error =>
    error.code === 'INVALID_WAKE' && error.earliestAt === '2026-11-19T12:18:12.000Z');
  assert.throws(() => goalWake({at: '2026-11-19T12:19:00Z', afterMinutes: 15, reason: 'Recheck'}, now));
  assert.throws(() => goalWake({afterMinutes: 10081, reason: 'Recheck'}, now));
});

test('periodic wake coalesces a nearby scheduled check without changing the cadence', () => {
  const state = {nextPeriodicAt: 1000000, extraWake: {at: 1006000}};
  assert.equal(takeDue(state, 1000000, 300000).reason, 'periodic');
  assert.equal(state.nextPeriodicAt, 1300000);
  assert.equal(state.extraWake, undefined);
  assert.equal(takeDue(state, 1006000, 300000), null);
});

test('server scope rejects main relay, other devices, credential changes and unowned writes', async () => {
  const config = {intervalMinutes: 5, objective: 'test', nightscout: {url: 'https://example.invalid'}, relay};
  const allowFixture = target => target.baseUrl === baseUrl && target.deviceId === deviceId;
  assert.throws(() => validateConfig(config), /Unapproved simulator binding/);
  assert.doesNotThrow(() => validateConfig(config, false, allowFixture));
  assert.throws(() => validateConfig({...config, relay: {...relay, baseUrl: baseUrl.replace('/simulation', '')}}, false, allowFixture));
  const seen = [];
  const controller = new AbortController();
  const request = scopedRelayRequest('run', relay, controller.signal, () => {}, async (url, opts) => {
    seen.push(String(url));
    assert.equal(opts.redirect, 'error');
    return new Response('{}');
  });
  const headers = JSON.stringify({'X-AI-Key': 'fixture'});
  await request('run', 'GET', device + '/status', headers);
  await assert.rejects(request('run', 'GET', device.replace('/simulation', '') + '/status', headers));
  await assert.rejects(request('run', 'GET', device.replace(deviceId, 'some-other-device') + '/status', headers));
  await assert.rejects(request('run', 'GET', device + '/status', '{}'));
  await assert.rejects(request('run', 'POST', device + '/commands', headers, '{}'));
  controller.abort();
  await assert.rejects(request('run', 'GET', device + '/status', headers));
  assert.deepEqual(seen, [device + '/status']);
});
