import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runGoal} from '../src/goal-service.mjs';

for (const mode of ['read', 'write']) test(`scheduled Harness separates conflicting NS and relay data with ${mode} permissions`, {timeout: 90000}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'diab-goal-run-'));
  const {snapshot} = JSON.parse(await readFile(new URL(
    '../skill-source/skills/blood-glucose-management/runtime/tests/fixtures/source-app-golden.json', import.meta.url,
  ), 'utf8'));
  const anchor = snapshot.entries.at(-1).date;
  const point = (minutes, sgv) => {
    const date = anchor + minutes * 60000;
    return {date, dateString: new Date(date).toISOString(), sgv, type: 'sgv'};
  };
  const entries = [point(-15, 81), point(-10, 91), point(-5, 101), point(0, 111)];
  const collections = new Set();
  const relayReads = [];
  const deviceId = 'fixture-device';
  const receivedAt = new Date().toISOString();
  const staleNsStatus = {...snapshot.deviceStatus, openaps: {...snapshot.deviceStatus.openaps,
    suggested: {timestamp: new Date(anchor).toISOString(), eventualBG: 135,
      insulinReq: 0.5, predBGs: {IOB: [111, 120], ZT: [111, 121]}},
    enacted: {timestamp: new Date(anchor - 600000).toISOString(), rate: 1.59, received: false,
      requested: {smb: 0.1}, fixtureMarker: 'stale-ns-device-status'}}};
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    assert.notEqual(init.method, 'POST');
    if (url.origin === 'https://relay.example') {
      relayReads.push(url.pathname.split('/').at(-1));
      const data = url.pathname.endsWith('/status')
        ? {offline: false, device_id: deviceId, last_seen: receivedAt, status_received_at: receivedAt,
          iob: 0, loop_mode: 'open'}
        : {device_id: deviceId, treatments: [{eventType: 'Temp Basal', rate: 0.4, command_id: 'cmd_fixture'},
          {type: 'temp_basal', value: 0, unit: '%', time: receivedAt, note: 'fixture request'}]};
      return Response.json({status: 'ok', data});
    }
    assert.equal(url.origin, 'https://ns.example');
    const collection = url.pathname.split('/').at(-1).replace('.json', '');
    collections.add(collection);
    const payload = {
      entries, treatments: [],
      profile: [snapshot.profile], devicestatus: [staleNsStatus],
    };
    return Response.json(payload[collection] ?? []);
  });
  const modelRequests = [];
  const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    modelRequests.push(body);
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    const frame = choice => res.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{index: 0, ...choice}],
    }) + '\n\n');
    const toolCount = body.messages.slice(body.messages.findLastIndex(message => message.role === 'user') + 1)
      .filter(message => message.role === 'tool').length;
    const call = [
      {name: 'read_glucose_skill', arguments: '{"path":"SKILL.md","limit":1600}'},
      {name: 'aaps_read_state', arguments: '{}'},
      {name: 'read_glucose_skill', arguments: '{"path":"references/scheduled-trend-review.md"}'},
      {name: 'read_glucose_skill', arguments: '{"path":"references/scheduled-decision-evidence.md"}'},
      {name: 'check_goal_conditions', arguments: JSON.stringify({expiresAt: new Date(Date.now() + 3600000).toISOString(),
        changeReason: 'Fixture overlapping ranges', conditions: [
          {glucoseMax: 108, response: 'Evaluate reduction', priority: 1},
          {glucoseMin: 105, glucoseMax: 120, response: 'Observe', priority: 1},
        ]})},
      {name: 'schedule_goal_wake', arguments: '{"afterMinutes":15,"reason":"Fixture follow-up"}'},
    ][toolCount];
    if (call) {
      frame({delta: {role: 'assistant', tool_calls: [{index: 0, id: 'fixture-call-' + toolCount, type: 'function',
        function: call}]}, finish_reason: null});
      frame({delta: {}, finish_reason: 'tool_calls'});
    } else {
      frame({delta: {role: 'assistant', content: 'Fixture decision complete: observe only.'}, finish_reason: null});
      frame({delta: {}, finish_reason: 'stop'});
    }
    res.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  t.after(async () => {
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
    await rm(directory, {recursive: true, force: true});
  });
  await once(model, 'listening');
  const state = {runs: [{simulationActions: [{tool: 'aaps_temp_basal_absolute',
    receipt: {status: 'failed', errorCode: 'preflight_failed', summary: 'fixture preflight stopped before submission'}}]}]};
  const run = {id: 'scheduled-fixture', reason: 'periodic', startedAt: anchor};
  const input = {
    config: {intervalMinutes: 45, objective: 'Observe fixture data',
      model: {baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', model: 'fixture', apiKey: 'fixture'},
      nightscout: {url: 'https://ns.example'},
      relay: {mode, baseUrl: 'https://relay.example/simulation', deviceId, aiKey: 'fixture-key'}},
    directory, state, save: async () => {}, observe: () => {},
    allowsWrite: target => mode === 'write' && target.baseUrl === 'https://relay.example/simulation' && target.deviceId === deviceId,
  };
  await runGoal({...input, run, signal: AbortSignal.timeout(45000)});
  assert.equal(run.text, 'Fixture decision complete: observe only.');
  assert.ok(run.sessionId);
  assert.equal(state.sessionId, run.sessionId);
  assert.deepEqual(run.simulationActions, []);
  assert.ok(collections.has('entries'));
  assert.ok(collections.has('treatments'));
  assert.deepEqual(relayReads, ['treatments', 'status', 'status']);
  const advertised = modelRequests[0].tools.map(tool => tool.function.name);
  assert.ok(advertised.includes('read_glucose_skill'));
  assert.ok(advertised.includes('run_simulation'));
  assert.equal(advertised.includes('aaps_bolus'), mode === 'write');
  assert.equal(advertised.includes('aaps_record_carbs'), mode === 'write');
  const messages = modelRequests.at(-1).messages;
  const content = message => typeof message.content === 'string' ? message.content : message.content[0].text;
  const prompt = content(messages.find(message => message.role === 'user'));
  const {evidence, decisionFacts} = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"evidence":')));
  assert.equal(decisionFacts.cgm.current.value, 111);
  assert.equal(decisionFacts.cgm.rates[0].rateMgdlPerMinute, 2);
  assert.ok(evidence.nightscoutPatient.snapshot.snapshotId);
  assert.equal(evidence.nightscoutPatient.snapshot.missingInputEvidence.source, 'nightscout');
  assert.ok(evidence.nightscoutPatient.snapshot.missingInputEvidence.cgm.points > 0);
  assert.equal(evidence.nightscoutPatient.snapshot.missingInputEvidence.recordedEvents.carbEntries, 0);
  assert.deepEqual(evidence.nightscoutPatient.trendReview.forecast, run.trendForecast);
  assert.equal(run.trendForecast.points[0].projectedMgdl.continues, 141);
  assert.equal(evidence.nightscoutPatient.snapshot.deviceStatus, undefined);
  assert.ok(evidence.nightscoutPatient.snapshot.nightscoutDeviceStatusRecordedAt);
  const aapsLoop = evidence.nightscoutPatient.reportedAapsLoop;
  assert.equal(aapsLoop.evidenceScope, 'uploader_report_device_identity_unverified');
  assert.equal(aapsLoop.suggested.insulinReq, 0.5);
  assert.deepEqual(aapsLoop.suggested.predictions.IOB.values, [111, 120]);
  assert.equal(aapsLoop.enacted.freshness, 'stale');
  assert.equal(aapsLoop.enacted.received, false);
  assert.equal(aapsLoop.enacted.requested.smb, 0.1);
  assert.equal(evidence.configuredDevice.status.connection, 'online');
  assert.equal(evidence.configuredDevice.status.data.currentBasalUph, null);
  assert.equal(evidence.configuredDevice.history.data.valueMeaning, 'requested_command_not_measured_delivery');
  assert.equal(evidence.configuredDevice.history.data.treatments[0].rate, 0.4);
  assert.equal(evidence.configuredDevice.history.data.treatments[1].value, 0);
  assert.equal(evidence.configuredDevice.history.identityLinkToNightscout, 'matched_by_user_configuration');
  assert.match(prompt, /fixture preflight stopped before submission/);
  assert.match(prompt, /"submission":"not_sent"/);
  const results = messages.filter(message => message.role === 'tool');
  assert.match(content(results[0]), /blood-glucose-management/);
  assert.match(content(results[0]), /对比假设，再用实测复核/);
  assert.match(content(results[2]), /不是固定流程/);
  assert.match(content(results[3]), /减少未来胰岛素不等于增加降糖作用/);
  assert.equal(JSON.parse(content(results[4])).valid, false);
  assert.equal(JSON.parse(content(results[5])).scheduled, true);
  assert.ok(state.extraWake.at > Date.now());
  const onDemand = JSON.parse(content(results[1]));
  assert.equal(onDemand.nightscoutPatient.source, 'nightscout');
  assert.equal(onDemand.nightscoutPatient.data.deviceStatus, undefined);
  assert.equal(onDemand.configuredDevice.source, 'aaps_relay');
  assert.equal(onDemand.configuredDevice.connection, 'online');
  assert.equal(onDemand.configuredDevice.data.currentBasalUph, null);
  assert.doesNotMatch(JSON.stringify(messages), /stale-ns-device-status/);
  if (mode === 'read') {
    state.runs.push({...run, status: 'completed'});
    entries.push(point(5, 113), point(10, 116), point(15, 117));
    const next = {id: 'second-fixture', reason: 'periodic', startedAt: anchor + 15 * 60000};
    await runGoal({...input, run: next, signal: AbortSignal.timeout(45000)});
    assert.equal(next.sessionId, run.sessionId);
    assert.ok(modelRequests.at(-1).messages.some(message => message.role === 'user' && content(message) === prompt));
    const user = content(modelRequests.at(-1).messages.findLast(message => message.role === 'user'));
    const {evidence} = JSON.parse(user.split('\n').find(line => line.startsWith('{"evidence":')));
    assert.deepEqual(evidence.nightscoutPatient.trendReview.checks, next.trendChecks);
    assert.equal(next.trendChecks[0].forecastRunId, run.id);
    assert.equal(next.trendChecks[0].observedMgdl, 117);
    assert.equal(next.trendChecks[0].errorsMgdl.continues, -24);
    assert.deepEqual(next.simulationActions, []);
  }
});
