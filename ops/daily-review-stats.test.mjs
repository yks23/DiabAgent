import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {buildDailyReviewStats} from '../private/native-runtime/src/goal-workspace-coordination.mjs';
import {openGoalData} from '../private/native-runtime/src/dsh-goal-data.mjs';
import {workspaceTherapySkills} from './workspace-therapy-skills.mjs';

const min = 60_000;
const hr = 3_600_000;

test('buildDailyReviewStats computes quiet basal drift, dosing adequacy, and meal verdicts accurately', () => {
  const now = Date.parse('2026-12-20T13:00:00Z'); // 21:00 CST

  // 03:00-06:00 CST quiet rise: 2026-12-19T19:00Z to 22:00Z (6.0 -> 8.4, +0.8/h)
  const nightStart = Date.parse('2026-12-19T19:15:00Z'); // 03:15 CST
  const points = [];
  for (let i = 0; i <= 12; i++) {
    points.push({at: nightStart + i * 15 * min, mmolL: 6.0 + i * 0.2});
  }

  // Breakfast at 08:00 CST (00:00Z): 50g, bolus at 08:00 (lead 0m), spikes 6.5 -> 10.2 in 45m -> early_spike_need_prebolus
  const bfast = Date.parse('2026-12-20T00:00:00Z');
  points.push(
    {at: bfast, mmolL: 6.5},
    {at: bfast + 20 * min, mmolL: 8.2},
    {at: bfast + 45 * min, mmolL: 10.2},
    {at: bfast + 90 * min, mmolL: 8.5},
    {at: bfast + 120 * min, mmolL: 7.4},
  );

  // Dinner at 17:00 CST (09:00Z): 60g high fat, pre-bolus -15m, dips to 7.0 at 1.5h then surges to 10.6 at 3.5h -> late_rise_need_tail
  const dinner = Date.parse('2026-12-20T09:00:00Z');
  points.push(
    {at: dinner, mmolL: 7.0},
    {at: dinner + 45 * min, mmolL: 8.1},
    {at: dinner + 90 * min, mmolL: 7.0},
    {at: dinner + 120 * min, mmolL: 7.6},
    {at: dinner + 180 * min, mmolL: 9.8},
    {at: dinner + 210 * min, mmolL: 10.6},
  );

  const boluses = [
    {at: bfast, insulinU: 3.0, type: 'Meal Bolus', actor: 'unknown'},
    {at: bfast + 55 * min, insulinU: 1.0, type: 'Meal Bolus', actor: 'unknown'}, // makeup bolus (manual)
    {at: dinner - 15 * min, insulinU: 4.0, type: 'Meal Bolus', actor: 'unknown'},
    // Repeated correction cluster around 14:00-15:00 CST (06:00Z-07:00Z)
    {at: Date.parse('2026-12-20T06:00:00Z'), insulinU: 1.0, type: 'Meal Bolus', actor: 'unknown'},
    {at: Date.parse('2026-12-20T06:50:00Z'), insulinU: 1.0, type: 'Meal Bolus', actor: 'unknown'},
  ];

  const agentActions = [
    {at: bfast + 1 * min, tool: 'aaps_bolus', summary: '大剂量 3U', status: 'succeeded'},
    {at: dinner - 14 * min, tool: 'aaps_bolus', summary: '大剂量 4U', status: 'succeeded'},
    {at: Date.parse('2026-12-20T06:01:00Z'), tool: 'aaps_bolus', summary: '大剂量 1U', status: 'succeeded'},
  ];

  const carbs = [
    {at: bfast, carbsG: 50, food: '肠粉'},
    {at: dinner, carbsG: 60, food: '火锅'},
  ];

  const res = buildDailyReviewStats({points, boluses, carbs, agentActions, now, timeZone: 'Asia/Shanghai'});

  // Summary
  assert.ok(res.summary.samples > 0);
  assert.equal(res.summary.hypoEpisodes, 0);

  // 03-06 quiet slot detects rise ~ +0.8/h
  const slot0306 = res.basalDriftBySlot.find(s => s.slot === '03-06');
  assert.equal(slot0306.assessment, 'rise');
  assert.ok(slot0306.driftPerHr >= 0.7 && slot0306.driftPerHr <= 0.9);

  // Dosing adequacy detects 3 agent vs 2 manual (matching via agentActions!), 1 repeated correction cluster, 1 meal makeup
  assert.equal(res.dosingAdequacy.agentBolusCount, 3);
  assert.equal(res.dosingAdequacy.manualBolusCount, 2);
  assert.equal(res.dosingAdequacy.repeatedCorrectionClusters, 1);
  assert.equal(res.dosingAdequacy.mealsWithMakeupCount, 1);

  // Meal verdicts
  const m1 = res.mealOutcomes.find(m => m.food === '肠粉');
  assert.equal(m1.verdict, 'early_spike_need_prebolus');
  assert.equal(m1.bolusLeadMin, 0);
  assert.equal(m1.makeupBolus2hU, 1.0);

  const m2 = res.mealOutcomes.find(m => m.food === '火锅');
  assert.equal(m2.verdict, 'late_rise_need_tail');
  assert.equal(m2.bolusLeadMin, -15);
  assert.ok(m2.lateRiseMmolL >= 3.0);
});

test('workspaceTherapySkills supports basal and dosing living-doc categories with in-place upsert', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-daily-skills-'));
  try {
    const store = workspaceTherapySkills(dir);
    const s1 = await store.save('ws1', {
      id: 'basal-drift-tracker',
      title: '各时段基础率漂移追踪',
      category: 'basal',
      protocol: '03-06 连续 1 天漂移 +0.8/h',
    }, {actor: 'daily-review', source: 'agent'});
    assert.equal(s1.category, 'basal');

    const s2 = await store.save('ws1', {
      id: 'basal-drift-tracker',
      title: '各时段基础率漂移追踪',
      category: 'basal',
      protocol: '03-06 连续 2 天漂移 +0.7/h',
    }, {actor: 'daily-review', source: 'agent'});
    assert.equal(s2.id, 'basal-drift-tracker');

    await store.save('ws1', {
      id: 'dosing-adequacy-log',
      title: '胰岛素用量充足度与补针规律',
      category: 'dosing',
      protocol: '午餐首针偏低 ~1.5U',
    }, {actor: 'daily-review', source: 'agent'});

    const list = await store.list('ws1');
    assert.equal(list.length, 2);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('openGoalData.observation(1440) populates dailyReviewStats with 27h lookback and excludes pre-window meal quiet contamination', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'diab-obs-1440-'));
  const dir = path.join(root, 'glucose');
  await mkdir(dir, {recursive: true});
  t.after(() => rm(root, {recursive: true, force: true}));

  const now = Date.parse('2026-12-20T13:00:00Z'); // 21:00 CST
  t.mock.method(Date, 'now', () => now);

  // Meal 2h before 24h window start (now - 26h = 19:00 CST yesterday) in workspace-meals.jsonl (no trailing newline to also verify safety)
  await writeFile(path.join(root, 'workspace-meals.jsonl'), JSON.stringify({
    id: 'meal-pre-window',
    food: '昨夜晚餐',
    carbsG: 55,
    eatenAt: new Date(now - 26 * hr).toISOString(),
  }));

  // CGM points:
  // (a) [now - 23h55m, now - 23h05m] (21:05-21:55 CST yesterday, slot 18-24) rising 6.0->9.0: contaminated by the 26h-ago meal!
  // (b) [03:05-05:50 CST today] (slot 03-06) rising 6.0->8.2: truly quiet!
  // (c) [08:00-10:00 CST today] breakfast at 08:00 CST with meal bolus
  const entries = [];
  for (let i = 0; i <= 10; i++) {
    entries.push({date: now - 23 * hr - 55 * min + i * 5 * min, sgv: Math.round((6.0 + i * 0.3) * 18), type: 'sgv'});
  }
  const slot0306Start = Date.parse('2026-12-19T19:15:00Z'); // 03:15 CST
  for (let i = 0; i <= 10; i++) {
    entries.push({date: slot0306Start + i * 15 * min, sgv: Math.round((6.0 + i * 0.2) * 18), type: 'sgv'});
  }
  const bfast = Date.parse('2026-12-20T00:00:00Z'); // 08:00 CST
  for (let i = 0; i <= 12; i++) {
    entries.push({date: bfast + i * 10 * min, sgv: Math.round((6.5 + (i <= 4 ? i * 0.6 : (12 - i) * 0.2)) * 18), type: 'sgv'});
  }

  const treatments = [
    {date: bfast, eventType: 'Meal Bolus', insulin: 3.5, carbs: 45, notes: '早饭包子'},
  ];

  let seenTreatmentsUrl = '';
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url);
    if (u.pathname.includes('/entries')) return Response.json(entries);
    if (u.pathname.includes('/treatments')) {
      const qs = u.search;
      if (qs.includes('find%5Bcreated_at%5D%5B%24gte%5D') || qs.includes('find[created_at][$gte]')) {
        seenTreatmentsUrl = u.toString();
      }
      return Response.json(treatments);
    }
    return Response.json([]);
  });

  const data = openGoalData({
    timeZone: 'Asia/Shanghai',
    glucose: {unit: 'mmol/L', min: 4.0, max: 8.0},
    nightscout: {url: 'https://ns.invalid'},
  }, dir, 'sess-1440', new AbortController().signal);

  const obs = await data.observation(1440);
  data.close();

  // Verify 27h lookback was requested on Nightscout treatments
  assert.ok(seenTreatmentsUrl, 'treatments range query should be issued');
  const gteParam = new URL(seenTreatmentsUrl).searchParams.get('find[created_at][$gte]');
  assert.ok(Date.parse(gteParam) <= now - 26.5 * hr, `expected >=27h lookback, got ${gteParam}`);

  // dailyReviewStats must be populated (non-empty!)
  assert.ok(obs.dailyReviewStats, 'dailyReviewStats should be present');
  assert.ok(obs.dailyReviewStats.summary.samples >= 20);
  assert.equal(obs.dailyReviewStats.dosingAdequacy.totalBolusCount, 1);

  // 03-06 quiet slot is detected as 'rise'
  const slot0306 = obs.dailyReviewStats.basalDriftBySlot.find(s => s.slot === '03-06');
  assert.equal(slot0306.assessment, 'rise');

  // 18-24 slot at hour 0 [now-24h, now-23h] was contaminated by the meal at now-26h -> insufficient!
  const slot1824 = obs.dailyReviewStats.basalDriftBySlot.find(s => s.slot === '18-24');
  assert.equal(slot1824.assessment, 'insufficient');

  // Pre-window meal at now-26h must NOT appear in 24h mealHistory or mealOutcomes
  assert.equal(obs.mealHistory.some(m => m.id === 'meal-pre-window'), false);
  assert.equal(obs.dailyReviewStats.mealOutcomes.some(m => m.food === '昨夜晚餐'), false);
  assert.equal(obs.dailyReviewStats.mealOutcomes.length, 1);
});
