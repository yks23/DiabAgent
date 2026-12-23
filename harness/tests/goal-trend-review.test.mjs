import assert from 'node:assert/strict';
import test from 'node:test';
import {goalTrendReview} from '../src/goal-trend-review.mjs';

const zero = Date.parse('2026-11-18T10:00:00Z');
const at = minutes => new Date(zero + minutes * 60000).toISOString();
const entries = pairs => pairs.map(([minutes, sgv]) => ({dateString: at(minutes), sgv}));
const start = {asOf: at(0), entries: entries([[-15, 81], [-10, 91], [-5, 101], [0, 111]]), treatments: []};

test('same anchor yields different conditional paths without inferring an event', () => {
  const original = structuredClone(start);
  const {forecast, treatmentUse, reviewStatus} = goalTrendReview(start, []);
  assert.equal(treatmentUse, false);
  assert.equal(reviewStatus, 'no_prior_forecast');
  assert.equal(forecast.anchorAt, at(0));
  assert.equal(forecast.slopeMgdlPerMinute, 2);
  assert.deepEqual(forecast.points[0], {at: at(15), minutes: 15, projectedMgdl: {
    continues: 141, tapers: 130, levels_off: 111,
  }});
  assert.deepEqual(start, original);
});

test('replays masked activity and checks forecast against a genuinely later CGM point', () => {
  const prior = {id: 'prior', status: 'completed', trendForecast: goalTrendReview(start, []).forecast};
  const later = {asOf: at(20), entries: [...start.entries, ...entries([[5, 113], [10, 116], [16, 117], [20, 118], [30, 180]])]};
  const result = goalTrendReview(later, [prior]);
  assert.equal(result.reviewStatus, 'matched_cgm');
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].observedAt, at(16));
  assert.deepEqual(result.checks[0].errorsMgdl, {continues: -24, tapers: -13, levels_off: 6});
  const completed = {id: 'next', status: 'completed', trendForecast: result.forecast, trendChecks: result.checks};
  const repeated = goalTrendReview({...later, asOf: at(22)}, [prior, completed]);
  assert.equal(repeated.forecast.status, 'no_new_cgm');
  assert.deepEqual(repeated.checks, []);
  assert.deepEqual(goalTrendReview(later, [{...prior, status: 'failed'}]).checks, []);
});

test('stale or gapped CGM does not create a fresh forecast or an invented observation', () => {
  const prior = {id: 'prior', status: 'completed', trendForecast: goalTrendReview(start, []).forecast};
  const stale = goalTrendReview({...start, asOf: at(45)}, [prior]);
  assert.equal(stale.forecast.status, 'no_recent_cgm');
  assert.equal(stale.reviewStatus, 'no_matching_cgm');
  assert.deepEqual(stale.checks, []);
  assert.equal(goalTrendReview({asOf: at(20), entries: entries([[0, 100], [15, 110], [20, 120]])}, []).forecast.status,
    'insufficient_contiguous_cgm');
});

test('late observations backfill older targets after a newer target was checked, without duplicates', () => {
  const prediction = (id, origin, target) => ({id, status: 'completed', trendForecast: {
    status: 'available', issuedAt: at(origin), anchorAt: at(origin),
    points: [{minutes: 15, at: at(target), projectedMgdl: {continues: 100, tapers: 105, levels_off: 110}}],
  }});
  const older = prediction('older', 0, 15), newer = prediction('newer', 5, 20);
  const onlyNew = {asOf: at(25), entries: entries([[20, 115]])};
  const first = {status: 'completed', trendChecks: goalTrendReview(onlyNew, [older, newer]).checks};
  assert.equal(first.trendChecks.length, 1);
  const backfill = {asOf: at(30), entries: entries([[15, 104], [20, 115]])};
  const second = goalTrendReview(backfill, [older, newer, first]);
  assert.equal(second.checks.length, 1);
  assert.equal(second.checks[0].forecastRunId, 'older');
  assert.equal(second.checks[0].errorsMgdl.continues, 4);
  assert.deepEqual(goalTrendReview(backfill, [older, newer, first, {status: 'completed', trendChecks: second.checks}]).checks, []);
  const corrected = goalTrendReview({...backfill, entries: entries([[15, 107], [20, 115]])},
    [older, newer, first, {status: 'completed', trendChecks: second.checks}]);
  assert.equal(corrected.checks[0].revision, 2);
  assert.equal(corrected.checks[0].errorsMgdl.continues, 7);
});

test('several newly matchable forecasts with the same horizon are all reviewed', () => {
  const prior = [0, 5, 10].map(origin => ({id: String(origin), status: 'completed', trendForecast: {
    status: 'available', issuedAt: at(origin), anchorAt: at(origin),
    points: [{minutes: 15, at: at(origin + 15), projectedMgdl: {continues: 100}}],
  }}));
  assert.equal(goalTrendReview({asOf: at(30), entries: entries([[15, 101], [20, 102], [25, 103]])}, prior).checks.length, 3);
});
