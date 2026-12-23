import assert from 'node:assert/strict';
import test from 'node:test';
import {goalActivityEvidence} from '../src/goal-activity-evidence.mjs';

const at = Date.parse('2026-11-18T10:00:00Z');
const time = minutes => new Date(at + minutes * 60000).toISOString();

test('a rise without logged carbohydrates stays an observation and does not impute a meal', () => {
  const snapshot = {
    asOf: time(0), rangeStart: time(-240),
    entries: [{dateString: time(-20), sgv: 70}, {dateString: time(-10), sgv: 81},
      {dateString: time(-5), sgv: 100}, {dateString: time(5), sgv: 145}],
    treatments: [{created_at: time(-45), insulin: 1.5}, {created_at: time(5), carbs: 12}],
  };
  const original = structuredClone(snapshot);
  const result = goalActivityEvidence(snapshot);
  assert.equal(result.cgm.recentRiseFromMinimumMgdl, 30);
  assert.equal(result.cgm.minutesSinceRecentMinimum, 15);
  assert.equal(result.cgm.latestAgeMinutes, 5);
  assert.deepEqual(result.recordedEvents, {coverage: 'queried_not_complete_reporting',
    carbEntries: 0, insulinEntries: 1, activityEntries: 0});
  assert.deepEqual(snapshot, original);
});

test('unavailable treatment collection does not look like an empty log', () => {
  const result = goalActivityEvidence({asOf: time(0), rangeStart: time(-240), unavailableCollections: ['treatments']});
  assert.deepEqual(result.recordedEvents, {coverage: 'unavailable', carbEntries: null, insulinEntries: null, activityEntries: null});
  assert.equal(result.cgm.recentRiseFromMinimumMgdl, undefined);
  assert.deepEqual(goalActivityEvidence({}), {status: 'no_time_anchor'});
});
