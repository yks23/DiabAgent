import assert from 'node:assert/strict';
import test from 'node:test';
import {relayHistoryRows} from '../src/goal-history.mjs';
import {cgmFacts, observationIndex, profileAt, windowChanges} from '../src/goal-decision-facts.mjs';
import {checkGoalConditions} from '../src/goal-condition-check.mjs';
import {errorDetail, saveDurably} from '../src/goal-errors.mjs';

const schedule = rows => rows.map(([time, value]) => ({time, value}));
const profile = {defaultProfile: 'fixture', store: {fixture: {timezone: 'Etc/GMT-8', units: 'mg/dL', dia: 6,
  basal: schedule([['00:00', 0.25], ['03:00', 0.6], ['07:00', 0.5], ['10:00', 0.35], ['14:00', 0.7], ['17:00', 0.3]]),
  sens: schedule([['00:00', 50], ['09:00', 40], ['19:00', 45]]),
}}};

test('relay schema retains zero values, time, note, units and request-only meaning', () => {
  const input = [{type: 'temp_basal', value: 0, time: '2026-11-18T11:52:05Z', note: 'fixture', unit: '%'},
    {eventType: 'Bolus', insulin: 1, created_at: '2026-11-18T11:53:00Z', command_id: 'cmd_fixture'},
    {type: 'temp_basal', value: 2, time: 1795000000}, {unexpected: 123}, null];
  const rows = relayHistoryRows(input);
  assert.equal(rows.length, input.length);
  assert.equal(rows[0].value, 0);
  assert.equal(rows[0].note, 'fixture');
  assert.equal(rows[0].valueUnit, '%');
  assert.equal(rows[0].eventAt, '2026-11-18T11:52:05.000Z');
  assert.equal(rows[1].insulin, 1);
  assert.equal(rows[2].valueUnit, null);
  assert.ok(rows[2].eventAt);
  assert.ok(rows[3].parseWarnings.includes('unrecognized_history_schema'));
  assert.ok(rows[4].parseWarnings.length);
  for (const row of rows) assert.equal(row.executionVerified, false);
});

test('Profile uses its timezone and active segment, including next-day changes', () => {
  const result = profileAt(profile, '2026-11-18T13:12:00Z');
  assert.equal(result.localTime, '21:12:00');
  assert.equal(result.values.basal.value, 0.3);
  assert.equal(result.values.sens.value, 45);
  assert.equal(result.values.sens.unit, 'mg/dL/U');
  assert.equal(result.values.basal.nextChange.at, '2026-11-18T16:00:00.000Z');
  assert.equal(result.values.basal.nextChange.localDate, '2026-11-19');
  assert.equal(result.meaning, 'scheduled_profile_not_measured_delivery');
  assert.equal(profileAt(profile, '2026-11-18T06:00:00Z').values.basal.value, 0.7);
  const broken = structuredClone(profile);
  broken.store.fixture.timezone = 'invalid';
  assert.equal(profileAt(broken, '2026-11-18T13:12:00Z').status, 'unavailable');
  assert.equal(profileAt({store: profile.store}, '2026-11-18T13:12:00Z').status, 'unavailable');
});

test('Profile next transition follows actual daylight-saving clock changes', () => {
  const data = {defaultProfile: 'p', store: {p: {timezone: 'America/New_York', units: 'mmol/L',
    basal: schedule([['00:00', 1], ['03:00', 2]])}}};
  const result = profileAt(data, '2026-03-08T06:30:00Z');
  assert.equal(result.localTime, '01:30:00');
  assert.equal(result.values.basal.nextChange.at, '2026-03-08T07:00:00.000Z');
  assert.equal(result.values.basal.nextChange.localTime, '03:00:00');
});

test('low episodes report sample spans and threshold brackets, not invented duration', () => {
  const entries = [86, 79, 72, 68, 68, 66, 72].map((sgv, index) => ({
    date: Date.parse('2026-11-18T12:06:56Z') + index * 300000, sgv,
  }));
  const result = cgmFacts({asOf: '2026-11-18T12:37:00Z', entries});
  assert.equal(result.lowEpisodes.length, 1);
  assert.equal(result.lowEpisodes[0].observedSpanMinutes, 10);
  assert.deepEqual(result.lowEpisodes[0].onsetBracket, ['2026-11-18T12:16:56.000Z', '2026-11-18T12:21:56.000Z']);
  assert.deepEqual(result.lowEpisodes[0].recoveryBracket, ['2026-11-18T12:31:56.000Z', '2026-11-18T12:36:56.000Z']);
  assert.equal(result.rates[0].rateMgdlPerMinute, 1.2);
  const gap = cgmFacts({asOf: '2026-11-18T13:00:00Z', entries: [entries[3], {...entries[5], date: Date.parse('2026-11-18T12:50:00Z')}]});
  assert.equal(gap.lowEpisodes.length, 2);
  assert.ok(gap.lowEpisodes.every(episode => episode.observedSpanMinutes === 0));
});

test('rolling windows distinguish aging from edits and do not assert deletion', () => {
  const old = {rangeStart: '2026-11-11T12:00:00Z', asOf: '2026-11-18T12:00:00Z',
    entries: [], treatments: [{_id: 'old', created_at: '2026-11-11T12:02:00Z', insulin: 7},
      {_id: 'stable', created_at: '2026-11-18T11:00:00Z', carbs: 20}]};
  const next = {...old, rangeStart: '2026-11-11T12:05:00Z', asOf: '2026-11-18T12:05:00Z', treatments: [old.treatments[1]]};
  const change = windowChanges(observationIndex(next), observationIndex(old)).collections.treatments;
  assert.equal(change.agedOut, 1);
  assert.equal(change.modified, 0);
  assert.equal(change.inWindowMissing, 0);
  assert.equal(change.deletionProven, false);
  const edited = {...next, treatments: [{...old.treatments[1], carbs: 25}]};
  assert.equal(windowChanges(observationIndex(edited), observationIndex(next)).collections.treatments.modified, 1);
  assert.equal(windowChanges(observationIndex({...next, unavailableCollections: ['treatments']}), observationIndex(old)).collections.treatments.status, 'not_comparable');
});

test('conflicting condition ranges need explicit priority, without becoming device authorization', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const input = {expiresAt: '2026-11-19T13:00:00Z', changeReason: 'New fixture measurements', conditions: [
    {glucoseMax: 108, response: 'Evaluate reduction', priority: 1},
    {glucoseMin: 105, glucoseMax: 120, rateMin: -0.1, rateMax: 0.1, response: 'Observe', priority: 1},
  ]};
  assert.equal(checkGoalConditions(input, now).valid, false);
  input.conditions[0].priority = 0;
  const result = checkGoalConditions(input, now);
  assert.equal(result.valid, true);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.commandSubmitted, false);
  assert.equal(checkGoalConditions({...input, expiresAt: '2026-11-18T13:00:00Z'}, now).valid, false);
});

test('tool errors preserve the cause while redacting credentials', () => {
  const result = errorDetail(Object.assign(Error('Invalid wake fixture-secret https://example.test/?token=private'),
    {code: 'INVALID_WAKE', earliestAt: '2026-11-19T12:15:00Z'}), 'tool', ['fixture-secret']);
  assert.equal(result.kind, 'INVALID_WAKE');
  assert.match(result.message, /Invalid wake/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret|token=private/);
  assert.equal(result.commandReplayAllowed, false);
});

test('disk-full retries only persistence, with backoff and durable success ordering', async () => {
  const events = [], delays = [];
  let writes = 0;
  await saveDurably(async () => {
    if (++writes < 3) throw Object.assign(Error('full'), {code: 'ENOSPC'});
    events.push('saved');
  }, event => events.push(event.event), {wait: async ms => delays.push(ms)});
  events.push('recovered');
  assert.deepEqual(events, ['state_persistence_failed', 'state_persistence_failed', 'saved', 'recovered']);
  assert.deepEqual(delays, [1000, 2000]);
  await assert.rejects(saveDurably(async () => { throw Object.assign(Error('denied'), {code: 'EACCES'}); }, () => {}), /denied/);
});
