import test from 'node:test';
import assert from 'node:assert/strict';
import {buildBolusBarLayout, computeGlucoseTrend, deviceDataFingerprint, watchWorkspaceDevice} from '../harness/goal-console/device-chart.js';

const MIN = 60_000;
const mkSeries = (values, startAt = 1_700_000_000_000, stepMin = 5) =>
  values.map((mmolL, i) => ({at: startAt + i * stepMin * MIN, mmolL}));

test('computeGlucoseTrend classifies all 5 CGM tiers accurately', () => {
  // 1. 直上 (rising_fast): >= +0.11 mmol/L/min (+0.55 per 5 min)
  const fastUp = mkSeries([6.5, 7.2, 7.9, 8.6]);
  const rFastUp = computeGlucoseTrend(fastUp, fastUp.at(-1).at);
  assert.equal(rFastUp.tier, 'rising_fast');
  assert.equal(rFastUp.short, '直上');
  assert.equal(rFastUp.angle, -90);

  // 2. 斜上 (rising): +0.055 .. +0.11 mmol/L/min (+0.275 .. +0.55 per 5 min)
  const slowUp = mkSeries([6.5, 6.9, 7.3, 7.7]);
  const rSlowUp = computeGlucoseTrend(slowUp, slowUp.at(-1).at);
  assert.equal(rSlowUp.tier, 'rising');
  assert.equal(rSlowUp.short, '斜上');
  assert.equal(rSlowUp.angle, -45);

  // 3. 平 (flat): |rate| < 0.055 mmol/L/min
  const flat = mkSeries([8.8, 8.7, 8.7, 8.8]);
  const rFlat = computeGlucoseTrend(flat, flat.at(-1).at);
  assert.equal(rFlat.tier, 'flat');
  assert.equal(rFlat.short, '平稳');
  assert.equal(rFlat.angle, 0);

  // 4. 斜下 (falling): -0.11 .. -0.055 mmol/L/min
  const slowDown = mkSeries([7.8, 7.4, 7.0, 6.6]);
  const rSlowDown = computeGlucoseTrend(slowDown, slowDown.at(-1).at);
  assert.equal(rSlowDown.tier, 'falling');
  assert.equal(rSlowDown.short, '斜下');
  assert.equal(rSlowDown.angle, 45);
  assert.equal(rSlowDown.lowRisk, false);

  // 5. 直下 (falling_fast): <= -0.11 mmol/L/min
  const fastDown = mkSeries([8.6, 7.9, 7.2, 6.5]);
  const rFastDown = computeGlucoseTrend(fastDown, fastDown.at(-1).at);
  assert.equal(rFastDown.tier, 'falling_fast');
  assert.equal(rFastDown.short, '直下');
  assert.equal(rFastDown.angle, 90);
});

test('computeGlucoseTrend handles low-risk flag, stale data, and sensor gaps', () => {
  const lowFalling = mkSeries([5.6, 5.2, 4.9, 4.5]);
  const rLow = computeGlucoseTrend(lowFalling, lowFalling.at(-1).at);
  assert.equal(rLow.tier, 'falling');
  assert.equal(rLow.lowRisk, true);

  // Stale reading (>20 min old) returns null
  assert.equal(computeGlucoseTrend(lowFalling, lowFalling.at(-1).at + 25 * MIN), null);

  // Gap > 15 min right before latest point returns null (no bogus arrow across dropout)
  const base = 1_700_000_000_000;
  const gapped = [
    {at: base, mmolL: 6.0},
    {at: base + 5 * MIN, mmolL: 6.1},
    {at: base + 30 * MIN, mmolL: 8.5},
  ];
  assert.equal(computeGlucoseTrend(gapped, base + 30 * MIN), null);

  // Single 5-minute step (< 8 min span) must return null — never judge from 5m alone!
  const single5m = [
    {at: base, mmolL: 7.0},
    {at: base + 5 * MIN, mmolL: 8.2},
  ];
  assert.equal(computeGlucoseTrend(single5m, base + 5 * MIN), null);

  // Multi-scale inflection: 30m dropped earlier (10.5->8.7) but last 15m flattened (8.7->8.7->8.7->8.7) -> flat!
  const flattened = mkSeries([10.5, 9.8, 9.2, 8.7, 8.7, 8.7, 8.7]);
  const rFlat = computeGlucoseTrend(flattened, flattened.at(-1).at);
  assert.equal(rFlat.tier, 'flat');

  // Reversal guard: 30m falling then abrupt 15m bounce must NOT jump straight to rising_fast
  const bounce = mkSeries([10.5, 9.7, 8.9, 8.1, 8.3, 8.9, 9.5]);
  const rBounce = computeGlucoseTrend(bounce, bounce.at(-1).at);
  assert.notEqual(rBounce.tier, 'rising_fast');
});

test('watchWorkspaceDevice serves cache instantly, skips identical re-renders, and supports fresh override', async () => {
  const sampleA = {
    glucoseStatus: 'ok',
    trend: {endAt: 1000, points: [{at: 900, mmolL: 8.6}], insulin: [], basal: [], glucoseScore: {score: 82}},
    agentDose: {bolusU: 1, extendedU: 0, basalChanges: 0, pending: 0},
  };
  const sampleB = {
    ...sampleA,
    trend: {...sampleA.trend, endAt: 2000, points: [{at: 900, mmolL: 8.6}, {at: 1900, mmolL: 8.4}]},
  };
  assert.equal(deviceDataFingerprint(sampleA), deviceDataFingerprint(structuredClone(sampleA)));
  assert.notEqual(deviceDataFingerprint(sampleA), deviceDataFingerprint(sampleB));

  let payload = sampleA;
  let renders = 0;
  let lastOpts = null;
  const feed = watchWorkspaceDevice({
    async read(_route, _signal, opts) { lastOpts = opts; return structuredClone(payload); },
    render() { renders++; },
    fail() {},
    busy() {},
  });

  feed.select('ws/1/device');
  feed.setVisible(true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(renders, 1);
  assert.equal(feed.peek('ws/1/device')?.trend.points[0].mmolL, 8.6);

  // Background refresh with identical payload -> skips DOM rebuild!
  await feed.refresh(false);
  assert.equal(renders, 1);
  assert.equal(lastOpts?.fresh, false);

  // New reading arrives -> triggers render!
  payload = sampleB;
  await feed.refresh(false);
  assert.equal(renders, 2);

  // Manual force refresh passes fresh=true
  await feed.refresh(true);
  assert.equal(lastOpts?.fresh, true);
  assert.equal(renders, 3);
  feed.setVisible(false);
});

test('buildBolusBarLayout aligns insulin bars proportionally, avoids label collisions, and spans extended boluses', () => {
  const start = 1_700_000_000_000;
  const end = start + 8 * 60 * MIN;
  const x = at => 12 + ((at - start) / (end - start)) * 320;
  const items = [
    {key: 'b1', at: start + 60 * MIN, insulinU: 4.5, actorKind: 'manual', status: 'succeeded'},
    {key: 'b2', at: start + 70 * MIN, insulinU: 0.8, actorKind: 'agent', status: 'succeeded'}, // close to b1 -> collision suppressed
    {key: 'b3', at: start + 240 * MIN, insulinU: 1.5, actorKind: 'agent', status: 'succeeded'},
    {key: 'b4', at: start + 360 * MIN, insulinU: 2.0, actorKind: 'agent', isExtended: true, durationMinutes: 90, status: 'succeeded'},
    {key: 'b5', at: start + 300 * MIN, insulinU: 3.0, actorKind: 'agent', status: 'failed'}, // excluded
  ];
  const layout = buildBolusBarLayout(items, {start, end, left: 12, right: 332, x, barTop: 180, barBottom: 220, hours: 8});
  assert.equal(layout.bars.length, 4, 'failed bolus excluded');
  assert.equal(layout.maxBarU, 6);
  const [b1, b2, b3, b4] = layout.bars;
  assert.equal(b1.doseLabel, '4.5U');
  assert.equal(b1.showLabel, true);
  assert.equal(b2.showLabel, false, 'dense neighbor suppresses smaller overlapping label');
  assert.equal(b3.showLabel, true);
  assert.ok(b1.h > b3.h && b3.h >= 4, 'bar heights scale proportionally with dose');
  assert.equal(b4.isExt, true);
  assert.ok(b4.w > b3.w * 2, 'extended bolus spans duration width horizontally');

  // Empty window collapses cleanly
  const empty = buildBolusBarLayout([], {start, end, left: 12, right: 332, x, barTop: 180, barBottom: 220});
  assert.equal(empty.bars.length, 0);
  assert.equal(empty.maxBarU, 0);
});
