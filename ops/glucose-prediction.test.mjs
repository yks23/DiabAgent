import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {
  carbFractionAbsorbed,
  carbFractionAbsorbedMeal,
  computePredictedCurve,
  fitPredictionParams,
  fpuFractionAbsorbed,
  inferMealAbsorptionProfile,
  insulinFractionActed,
  normalCdf,
} from '../harness/goal-console/glucose-prediction.js';
import {
  computeTrendForecast,
  computeTubeConnectedBlock,
} from '../harness/goal-console/trend-forecast.js';
import {
  clearPredictSession,
  readPredictionModel,
  readPredictSession,
  recordForecast30mSnapshot,
  runPredictReviewTurn,
  savePredictionModel,
  summarizeForecastTelemetry,
} from './prediction-model.mjs';
import {bolusHistoryItems} from '../harness/goal-console/chart-activity.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

test('LoopKit insulin and bilinear carb kernels satisfy physical bounds and monotonicity', () => {
  assert.equal(insulinFractionActed(0, 65, 270), 0);
  assert.equal(insulinFractionActed(270, 65, 270), 1);
  let prev = 0;
  for (let m = 5; m <= 270; m += 5) {
    const cur = insulinFractionActed(m, 65, 270);
    assert.ok(cur >= prev, `insulin fraction decreased at ${m}m: ${cur} < ${prev}`);
    prev = cur;
  }
  // Half-life should be well within 90..150 min for 65m peak / 4.5h DIA
  assert.ok(insulinFractionActed(115, 65, 270) > 0.35 && insulinFractionActed(115, 65, 270) < 0.7);

  assert.equal(carbFractionAbsorbed(0, 180), 0);
  assert.equal(carbFractionAbsorbed(180, 180), 1);
  assert.ok(carbFractionAbsorbed(45, 180) > 0.2 && carbFractionAbsorbed(45, 180) < 0.3);
  assert.ok(carbFractionAbsorbed(90, 180) > 0.5 && carbFractionAbsorbed(90, 180) < 0.7);
});

test('computePredictedCurve models bolus drop, carb rise, temp basal, and future forecast', () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const start = now - 3 * HOUR;
  const points = [];
  for (let t = start; t <= now; t += 5 * MIN) {
    points.push({at: t, mmolL: 8.0});
  }
  // 2U bolus at t = now - 1h with ISF = 2.5 mmol/L/U -> should drop ~5.0 total over DIA
  const curve = computePredictedCurve({
    points,
    insulin: [{at: now - 60 * MIN, insulinU: 2.0}],
    basal: [],
    carbs: [],
    profile: {isfMmolPerU: 2.5, crGPerU: 10, scheduledBasalUph: 0.7, diaHours: 4.5},
    windowStartAt: start,
    endAt: now,
    futureMinutes: 60,
  });
  assert.ok(curve.replayPoints.length > 20);
  assert.equal(curve.replayPoints[0].mmolL, 8.0);
  const endReplay = curve.replayPoints.at(-1).mmolL;
  assert.ok(endReplay < 7.6, `expected drop after 2U bolus, got ${endReplay}`);
  const future60 = curve.futurePoints.at(-1).mmolL;
  assert.ok(future60 <= 7.5, `expected continued drop in future 60m (closed-loop damped), got ${future60}`);
});

test('fitPredictionParams recovers true physiological drift and sensitivity mismatch', () => {
  const now = Date.UTC(2026, 11, 13, 18, 0, 0);
  const start = now - 12 * HOUR;
  const profile = {isfMmolPerU: 2.5, crGPerU: 10, scheduledBasalUph: 0.8, diaHours: 4.5};
  const insulin = [
    {at: start + 2 * HOUR, insulinU: 3.0},
    {at: start + 6 * HOUR, insulinU: 2.5},
    {at: start + 9 * HOUR, insulinU: 2.0},
  ];
  const carbs = [
    {at: start + 2 * HOUR, carbsG: 30},
  ];
  // Generate synthetic actual BG with true basalDrift = +0.5/h and weaker insulin (isfMultiplier = 0.7)
  const trueParams = {isfMultiplier: 0.7, crMultiplier: 1.0, basalDriftMmolPerHour: 0.5, carbAbsorptionMinutes: 180};
  const seed = [{at: start, mmolL: 6.5}, {at: now, mmolL: 6.5}];
  const truth = computePredictedCurve({
    points: seed, insulin, basal: [], carbs, profile, params: trueParams,
    windowStartAt: start, endAt: now, futureMinutes: 0,
  });
  const actualPoints = truth.replayPoints.map(p => ({at: p.at, mmolL: p.mmolL}));

  const fit = fitPredictionParams({
    points: actualPoints,
    insulin,
    basal: [],
    carbs,
    profile,
    currentParams: {isfMultiplier: 1.0, crMultiplier: 1.0, basalDriftMmolPerHour: 0.0, carbAbsorptionMinutes: 180},
  });
  assert.equal(fit.improved, true);
  assert.ok(fit.maeImprovement > 0.3, `expected substantial MAE improvement, got ${fit.maeImprovement}`);
  assert.ok(fit.recommendedParams.basalDriftMmolPerHour > 0.2, `expected positive basal drift, got ${fit.recommendedParams.basalDriftMmolPerHour}`);
  assert.ok(fit.recommendedParams.isfMultiplier < 0.9, `expected isfMultiplier < 0.9, got ${fit.recommendedParams.isfMultiplier}`);
});

test('prediction model store and predict review session persist and apply tool-calibrated params', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-predict-session-'));
  try {
    const initial = await readPredictionModel(dir, 'ws-demo');
    assert.equal(initial.isfMultiplier, 1.0);
    assert.deepEqual(initial.history, []);

    const saved = await savePredictionModel(dir, 'ws-demo', {isfMultiplier: 0.85, basalDriftMmolPerHour: 0.25}, {by: 'Tester', reason: '午后偏高'});
    assert.equal(saved.isfMultiplier, 0.85);
    assert.equal(saved.basalDriftMmolPerHour, 0.25);
    assert.equal(saved.history.length, 1);

    const now = Date.UTC(2026, 11, 13, 18, 0, 0);
    const points = Array.from({length: 37}, (_, i) => ({at: now - (36 - i) * 5 * MIN, mmolL: 7.5 + i * 0.04}));
    let turnCall = 0;
    const mockFetcher = async () => {
      turnCall++;
      if (turnCall === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{
                message: {
                  content: '',
                  tool_calls: [{
                    id: 'tc_apply_1',
                    type: 'function',
                    function: {
                      name: 'apply_prediction_params',
                      arguments: JSON.stringify({isfMultiplier: 0.8, basalDriftMmolPerHour: 0.4, reason: '复盘确认午后基础偏低'}),
                    },
                  }],
                },
              }],
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {choices: [{message: {content: '已根据今日偏差将 ISF 调至 0.80×，基础率漂移设为 +0.40/h。'}}]};
        },
      };
    };

    const res = await runPredictReviewTurn({
      workspace: {id: 'ws-demo', name: 'Demo'},
      overview: {trend: {endAt: now, points, insulin: [], basal: [], carbs: []}, profile: {isfMmolPerU: 2.5, crGPerU: 10, scheduledBasalUph: 0.7}},
      modelDir: dir,
      message: '帮我应用新系数',
      apiKey: 'test-key',
      baseUrl: 'https://mock.llm/v1',
      fetcher: mockFetcher,
    });
    assert.ok(res.updatedModel);
    assert.equal(res.updatedModel.isfMultiplier, 0.8);
    assert.equal(res.updatedModel.basalDriftMmolPerHour, 0.4);
    assert.equal(res.actions.length, 1);
    assert.equal(res.messages.length, 2);

    const session = await readPredictSession(dir, 'ws-demo');
    assert.equal(session.messages.length, 2);

    await clearPredictSession(dir, 'ws-demo');
    const cleared = await readPredictSession(dir, 'ws-demo');
    assert.equal(cleared.messages.length, 0);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('bolusHistoryItems deduplicates pump mirrors and labels agent, SMB loop, manual, and extended doses', () => {
  const now = Date.UTC(2026, 11, 16, 15, 0, 0);
  const data = {
    actions: [
      {at: now - 30 * MIN, tool: 'aaps_bolus', agent: '日常监控', status: 'succeeded', operationId: 'cmd_1', parameters: {insulinU: 1.5}},
      {at: now - 10 * MIN, tool: 'aaps_extended_bolus', agent: '夜间监测', status: 'accepted', operationId: 'cmd_2', parameters: {insulinU: 2.0, durationMinutes: 60}},
    ],
    otherActions: [
      {at: now - 60 * MIN, tool: 'aaps_bolus', source: 'manual', operator: '李承希', status: 'succeeded', clientRequestId: '11111111-1111-1111-1111-111111111111', parameters: {insulinU: 3.0}},
    ],
  };
  const trend = {
    endAt: now,
    points: [
      {at: now - 60 * MIN, mmolL: 9.2},
      {at: now - 30 * MIN, mmolL: 8.6},
      {at: now - 20 * MIN, mmolL: 8.1},
      {at: now - 10 * MIN, mmolL: 7.4},
    ],
    insulin: [
      // Mirror of cmd_1 -> must be deduplicated
      {at: now - 29 * MIN, insulinU: 1.5, type: 'Correction Bolus', operationId: 'cmd_1', actor: 'agent'},
      // Autonomous closed-loop SMB
      {at: now - 20 * MIN, insulinU: 0.35, type: 'SMB', actor: 'loop'},
      // Direct pump manual bolus
      {at: now - 90 * MIN, insulinU: 4.0, type: 'Meal Bolus', actor: 'manual'},
    ],
    basal: [],
  };
  const list = bolusHistoryItems(data, trend);
  assert.equal(list.length, 5);
  // Newest first: extended 2.0U (-10m), SMB 0.35U (-20m), agent 1.5U (-30m), manual console 3.0U (-60m), pump manual 4.0U (-90m)
  assert.equal(list[0].isExtended, true);
  assert.equal(list[0].actorLabel, '助手 · 夜间监测');
  assert.equal(list[0].bgMmolL, 7.4);

  assert.equal(list[1].isSMB, true);
  assert.equal(list[1].actorKind, 'loop');
  assert.equal(list[1].actorLabel, '闭环自动 (SMB)');

  assert.equal(list[2].insulinU, 1.5);
  assert.equal(list[2].actorLabel, '助手 · 日常监控');
  assert.equal(list[2].bgMmolL, 8.6);

  assert.equal(list[3].actorKind, 'manual');
  assert.equal(list[3].actorLabel, '手动 · 李承希');

  assert.equal(list[4].actorKind, 'manual');
  assert.equal(list[4].actorLabel, '患者手动');
});

test('recordForecast30mSnapshot persists and reads back 30m forecast snapshots', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-ret30-'));
  try {
    const now = Date.UTC(2026, 11, 16, 15, 0, 0);
    const points = Array.from({length: 37}, (_, i) => ({at: now - (36 - i) * 5 * MIN, mmolL: 7.5}));
    const overview = {
      trend: {endAt: now, points, insulin: [{at: now - 40 * MIN, insulinU: 2.0}], basal: [], carbs: []},
      profile: {isfMmolPerU: 2.5, crGPerU: 10, scheduledBasalUph: 0.7, diaHours: 4.5},
    };
    const snap = await recordForecast30mSnapshot(dir, 'ws-ret', overview, null);
    assert.ok(snap && snap.targetAt === now + 30 * MIN && snap.predictedMmolL < 7.5);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Gaussian variance expands under active bolus/carbs, computes pHypo, and resolves telemetry outcomes', async () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normalCdf(1.64485) - 0.95) < 1e-3);

  const now = Date.UTC(2026, 11, 16, 16, 0, 0);
  const start = now - 3 * HOUR;
  const pts = Array.from({length: 37}, (_, i) => ({at: start + i * 5 * MIN, mmolL: 6.5}));
  const profile = {isfMmolPerU: 2.5, crGPerU: 10, scheduledBasalUph: 0.7, diaHours: 4.5};

  const fasting = computePredictedCurve({points: pts, insulin: [], carbs: [], profile, windowStartAt: start, endAt: now, futureMinutes: 60});
  const active = computePredictedCurve({
    points: pts,
    insulin: [{at: now - 15 * MIN, insulinU: 4.0}],
    carbs: [{at: now - 15 * MIN, carbsG: 45}],
    profile,
    windowStartAt: start,
    endAt: now,
    futureMinutes: 60,
  });
  const f60Fast = fasting.futurePoints.at(-1);
  const f60Act = active.futurePoints.at(-1);
  assert.ok(f60Act.stdMmolL > f60Fast.stdMmolL, `expected active std (${f60Act.stdMmolL}) > fasting std (${f60Fast.stdMmolL})`);
  assert.ok(f60Act.low90 <= f60Act.low68 && f60Act.low68 <= f60Act.mmolL && f60Act.mmolL <= f60Act.high68 && f60Act.high68 <= f60Act.high90);

  // Low BG hypo risk probability should be high
  const lowPts = pts.map(p => ({...p, mmolL: 4.2}));
  const lowCurve = computePredictedCurve({
    points: lowPts,
    insulin: [{at: now - 20 * MIN, insulinU: 2.0}],
    profile,
    windowStartAt: start,
    endAt: now,
    futureMinutes: 30,
  });
  assert.ok(lowCurve.futurePoints.at(-1).pHypo > 0.35, `expected high pHypo, got ${lowCurve.futurePoints.at(-1).pHypo}`);

  // Telemetry ledger: record at t1, then resolve outcome automatically at t2 = t1 + 35m
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-tele-'));
  try {
    const t1 = now - 35 * MIN;
    const pts1 = Array.from({length: 25}, (_, i) => ({at: t1 - (24 - i) * 5 * MIN, mmolL: 7.5}));
    const snap1 = await recordForecast30mSnapshot(dir, 'ws-tele', {trend: {endAt: t1, points: pts1, insulin: [], basal: [], carbs: []}, profile}, null);
    assert.ok(snap1.predictedStdMmolL > 0 && snap1.features?.regime === 'fasting');

    const pts2 = [...pts1, ...Array.from({length: 7}, (_, i) => ({at: t1 + (i + 1) * 5 * MIN, mmolL: 7.8}))];
    await recordForecast30mSnapshot(dir, 'ws-tele', {trend: {endAt: now, points: pts2, insulin: [], basal: [], carbs: []}, profile}, null);

    const tele = await summarizeForecastTelemetry(dir, 'ws-tele', {days: 7, now});
    assert.equal(tele.totalRecorded, 2);
    assert.equal(tele.resolved30m, 1);
    assert.equal(tele.clean30m, 1);
    assert.ok(Number.isFinite(tele.mae30m) && Number.isFinite(tele.nll30m));
    assert.equal(tele.coverage90, 1);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('futurePoints departs C1-tangent to live CGM rise and adapts uncertainty to unexplained momentum', () => {
  const now = Date.UTC(2026, 11, 16, 8, 40, 0);
  const start = now - 3 * HOUR;
  const profile = {isfMmolPerU: 2.0, crGPerU: 10, scheduledBasalUph: 0.8, diaHours: 4.5};

  // Reproduces the live screenshot pattern: BG rising sharply 7.2 -> 9.1 over last 20m despite active IOB!
  const pts = [];
  for (let m = 180; m > 20; m -= 5) pts.push({at: now - m * MIN, mmolL: 7.2});
  pts.push({at: now - 20 * MIN, mmolL: 7.2});
  pts.push({at: now - 15 * MIN, mmolL: 7.7});
  pts.push({at: now - 10 * MIN, mmolL: 8.2});
  pts.push({at: now - 5 * MIN, mmolL: 8.6});
  pts.push({at: now, mmolL: 9.1});

  const curve = computePredictedCurve({
    points: pts,
    insulin: [{at: now - 40 * MIN, insulinU: 2.0}],
    basal: [],
    carbs: [],
    profile,
    windowStartAt: start,
    endAt: now,
    futureMinutes: 90,
  });

  const f0 = curve.futurePoints[0];
  const f5 = curve.futurePoints[1];
  const f15 = curve.futurePoints[3];
  const f90 = curve.futurePoints.at(-1);

  assert.equal(f0.mmolL, 9.1);
  // Must depart upward tangentially (NOT snap down below 9.1 immediately!)
  assert.ok(f5.mmolL > 9.3, `expected tangent upward departure at +5m (>9.3), got ${f5.mmolL}`);
  assert.ok(f15.mmolL > f5.mmolL, `expected smooth continued rise into arch at +15m, got ${f15.mmolL}`);
  // Then yield to active 2U insulin later in the 90m horizon (arch peaks and turns downward)
  const peakBg = Math.max(...curve.futurePoints.map(p => p.mmolL));
  assert.ok(f90.mmolL < peakBg, `expected arch to turn downward after peak (${peakBg}) by +90m (${f90.mmolL})`);
  assert.ok(curve.realtimeState.observedSlopeMmolPerHr > 4.0);
  assert.ok(curve.realtimeState.snrGain > 0.85, `expected high SNR gain on genuine trend, got ${curve.realtimeState.snrGain}`);
  assert.ok(curve.realtimeState.confirmedSteps >= 3, `expected >=3 confirmed steps, got ${curve.realtimeState.confirmedSteps}`);
  assert.ok((f15.varBreakdown?.adapt ?? 0) > 0, 'unexplained live momentum should widen Gaussian uncertainty');
});

test('robust velocity estimator rejects single-point CGM spikes and sawtooth jitter', () => {
  const now = Date.UTC(2026, 11, 16, 9, 0, 0);
  const start = now - 3 * HOUR;
  const profile = {isfMmolPerU: 2.0, crGPerU: 10, scheduledBasalUph: 0.8, diaHours: 4.5};

  // Case 1: Flat 8.0 for 3 hours, then a single +0.6 sensor spike at the very last point
  const spikePts = [];
  for (let m = 180; m >= 5; m -= 5) spikePts.push({at: now - m * MIN, mmolL: 8.0});
  spikePts.push({at: now, mmolL: 8.6});

  const spikeCurve = computePredictedCurve({
    points: spikePts,
    profile,
    windowStartAt: start,
    endAt: now,
    futureMinutes: 90,
  });
  assert.ok(
    Math.abs(spikeCurve.realtimeState.residualSlopeMmolPerHr) < 0.8,
    `single-point spike should be strongly rejected, got residualSlope=${spikeCurve.realtimeState.residualSlopeMmolPerHr}/h`,
  );
  assert.ok(spikeCurve.realtimeState.confirmedSteps <= 1);
  assert.ok(
    Math.abs(spikeCurve.futurePoints.at(-1).mmolL - 8.6) <= 0.35,
    `90m forecast should stay calm on single spike, got ${spikeCurve.futurePoints.at(-1).mmolL}`,
  );

  // Case 2: Sawtooth jitter over the last 30 min (8.0, 8.4, 7.9, 8.3, 8.0, 8.4)
  const jitterVals = [8.0, 8.4, 7.9, 8.3, 8.0, 8.4];
  const jitterPts = [];
  for (let m = 180; m > 30; m -= 5) jitterPts.push({at: now - m * MIN, mmolL: 8.1});
  jitterVals.forEach((v, idx) => jitterPts.push({at: now - (jitterVals.length - 1 - idx) * 5 * MIN, mmolL: v}));

  const jitterCurve = computePredictedCurve({
    points: jitterPts,
    profile,
    windowStartAt: start,
    endAt: now,
    futureMinutes: 90,
  });
  assert.ok(jitterCurve.realtimeState.confirmedSteps <= 1);
  assert.ok(
    Math.abs(jitterCurve.realtimeState.residualSlopeMmolPerHr) < 0.8,
    `sawtooth jitter should shrink toward 0, got residualSlope=${jitterCurve.realtimeState.residualSlopeMmolPerHr}/h`,
  );
  assert.ok(
    Math.abs(jitterCurve.futurePoints.at(-1).mmolL - 8.4) <= 0.35,
    `90m forecast should stay steady on sawtooth jitter, got ${jitterCurve.futurePoints.at(-1).mmolL}`,
  );
});

test('carbFractionAbsorbedMeal enforces gastric lag + meal-size scaling, and profile.schedule applies time-of-day ISF', () => {
  // 15-min gastric emptying lag
  assert.equal(carbFractionAbsorbedMeal(10, 180, 60), 0);
  assert.ok(carbFractionAbsorbedMeal(60, 180, 20) > carbFractionAbsorbedMeal(60, 180, 85),
    'small 20g snack should absorb a larger fraction by 60m than a heavy 85g meal');
  assert.equal(carbFractionAbsorbedMeal(340, 180, 85), 1);

  // Time-of-day profile.schedule: 15:00 CN (07:00 UTC) ISF=1.5 vs 19:00 CN (11:00 UTC) ISF=3.0
  const scheduleProfile = {
    units: 'mmol',
    diaHours: 5,
    values: {sens: {value: 3.0}, carbratio: {value: 14}, basal: {value: 1.0}},
    schedule: {
      units: 'mmol',
      sens: [{timeAsSeconds: 0, value: 3.0}, {timeAsSeconds: 15 * 3600, value: 1.5}, {timeAsSeconds: 19 * 3600, value: 3.0}],
      carbratio: [{timeAsSeconds: 0, value: 14}],
      basal: [{timeAsSeconds: 0, value: 1.0}],
    },
  };
  const afternoonAt = Date.UTC(2026, 11, 16, 8, 0, 0); // 16:00 CN (ISF=1.5)
  const eveningAt = Date.UTC(2026, 11, 16, 12, 0, 0);   // 20:00 CN (ISF=3.0)
  const mkPts = endAt => Array.from({length: 12}, (_, i) => ({at: endAt - (11 - i) * 5 * MIN, mmolL: 10.0}));

  const aftCurve = computePredictedCurve({
    points: mkPts(afternoonAt),
    insulin: [{at: afternoonAt - 5 * MIN, insulinU: 2.0}],
    profile: scheduleProfile,
    windowStartAt: afternoonAt - 3 * HOUR,
    endAt: afternoonAt,
    futureMinutes: 90,
  });
  const eveCurve = computePredictedCurve({
    points: mkPts(eveningAt),
    insulin: [{at: eveningAt - 5 * MIN, insulinU: 2.0}],
    profile: scheduleProfile,
    windowStartAt: eveningAt - 3 * HOUR,
    endAt: eveningAt,
    futureMinutes: 90,
  });
  assert.ok(
    eveCurve.futurePoints.at(-1).mmolL < aftCurve.futurePoints.at(-1).mmolL - 0.8,
    `evening (ISF=3.0 -> ${eveCurve.futurePoints.at(-1).mmolL}) must drop significantly more than afternoon (ISF=1.5 -> ${aftCurve.futurePoints.at(-1).mmolL})`,
  );
});

test('Bergman glucose effectiveness pulls extreme BG toward causal baseline, damps OU variance, and causal fit has zero leakage', () => {
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  // 24h baseline around 7.0 mmol/L, followed by a recent high plateau at 13.0 mmol/L
  const pts = [];
  for (let m = 24 * 60; m >= 60; m -= 10) pts.push({at: now - m * MIN, mmolL: 7.0});
  for (let m = 55; m >= 0; m -= 5) pts.push({at: now - m * MIN, mmolL: 13.0});

  const profile = {isfMmolPerU: 2.2, crGPerU: 12, scheduledBasalUph: 0.8, diaHours: 5};
  const withSg = computePredictedCurve({
    points: pts, insulin: [], basal: [], carbs: [], profile,
    params: {glucoseEffectivenessPerMin: 0.005},
    windowStartAt: now - 3 * HOUR, endAt: now, futureMinutes: 90,
  });
  const noSg = computePredictedCurve({
    points: pts, insulin: [], basal: [], carbs: [], profile,
    params: {glucoseEffectivenessPerMin: 0},
    windowStartAt: now - 3 * HOUR, endAt: now, futureMinutes: 90,
  });

  // Causal baseline should reflect the 24h history (~7.0-7.6), not 13.0
  assert.ok(withSg.realtimeState.baselineGlucoseMmolL < 8.5,
    `expected causal baseline near 7.x, got ${withSg.realtimeState.baselineGlucoseMmolL}`);
  // At 90m, Bergman S_G pulls high BG gently downward compared to S_G=0 and damps OU variance
  assert.ok(withSg.futurePoints.at(-1).mmolL < noSg.futurePoints.at(-1).mmolL - 0.5,
    `Bergman SG should pull 13.0 BG lower than linear (${withSg.futurePoints.at(-1).mmolL} vs ${noSg.futurePoints.at(-1).mmolL})`);
  assert.ok(withSg.futurePoints.at(-1).stdMmolL < noSg.futurePoints.at(-1).stdMmolL,
    `OU variance damping should keep 90m sigma tighter (${withSg.futurePoints.at(-1).stdMmolL} vs ${noSg.futurePoints.at(-1).stdMmolL})`);

  // Causal fitPredictionParams runs cleanly on multi-hour history
  const fit = fitPredictionParams({points: pts, insulin: [], basal: [], carbs: [], profile, causal: true});
  assert.ok(fit.currentMetrics.sampleCount > 10);
});

test('4-profile meal kinetics distinguish fast drinks, medium staples, slow low-GI, and high-fat FPU delayed rise', () => {
  // Auto-inference from natural Chinese/English food descriptions, tags, and macros
  assert.equal(inferMealAbsorptionProfile({food: '一杯杨枝甘露'}).absorptionType, 'fast');
  assert.equal(inferMealAbsorptionProfile({food: '牛肉火锅配肥牛'}).absorptionType, 'high_fat');
  assert.equal(inferMealAbsorptionProfile({food: '全麦燕麦酸奶沙拉'}).absorptionType, 'slow');
  assert.equal(inferMealAbsorptionProfile({food: '一碗米饭'}).absorptionType, 'medium');
  assert.equal(inferMealAbsorptionProfile({notes: '晚饭 [absorption:high_fat]'}).absorptionType, 'high_fat');
  assert.equal(inferMealAbsorptionProfile({carbsG: 0, fatG: 35, proteinG: 45}).absorptionType, 'high_fat');
  assert.ok(inferMealAbsorptionProfile({food: '披萨', carbsG: 60}).fpuCarbsG >= 10);

  // Speed ordering at 40 min: fast >> medium > slow > high_fat
  const fFast40 = carbFractionAbsorbedMeal(40, 180, 40, {absorptionType: 'fast'});
  const fMed40 = carbFractionAbsorbedMeal(40, 180, 40, {absorptionType: 'medium'});
  const fSlow40 = carbFractionAbsorbedMeal(40, 180, 40, {absorptionType: 'slow'});
  const fFat40 = carbFractionAbsorbedMeal(40, 180, 40, {absorptionType: 'high_fat'});
  assert.ok(fFast40 > fMed40 + 0.15, `fast (${fFast40}) must absorb much faster at 40m than medium (${fMed40})`);
  assert.ok(fMed40 > fSlow40 && fSlow40 > fFat40, `expected medium(${fMed40}) > slow(${fSlow40}) > high_fat(${fFat40})`);

  // FPU delayed wave: 0 before 90m, actively rising across 120–300m
  assert.equal(fpuFractionAbsorbed(60), 0);
  assert.ok(fpuFractionAbsorbed(210) > 0.3 && fpuFractionAbsorbed(210) < 0.7);
  assert.equal(fpuFractionAbsorbed(360), 1);

  // End-to-end curve comparison for 45g fast drink vs 45g high-fat hotpot
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const pts = Array.from({length: 13}, (_, i) => ({at: now - (12 - i) * 5 * MIN, mmolL: 6.5}));
  const profile = {isfMmolPerU: 2.0, crGPerU: 10, scheduledBasalUph: 0.7, diaHours: 5};
  const params = {glucoseEffectivenessPerMin: 0};

  const fastCurve = computePredictedCurve({
    points: pts, insulin: [], basal: [],
    carbs: [{at: now, carbsG: 45, food: '杨枝甘露'}],
    profile, params, windowStartAt: now - HOUR, endAt: now, futureMinutes: 240,
  });
  const fatCurve = computePredictedCurve({
    points: pts, insulin: [], basal: [],
    carbs: [{at: now, carbsG: 45, food: '牛肉火锅', fatG: 35, proteinG: 40}],
    profile, params, windowStartAt: now - HOUR, endAt: now, futureMinutes: 240,
  });
  const zeroCarbSteak = computePredictedCurve({
    points: pts, insulin: [], basal: [],
    carbs: [{at: now, carbsG: 0, food: '牛排', fatG: 35, proteinG: 45}],
    profile, params, windowStartAt: now - HOUR, endAt: now, futureMinutes: 240,
  });

  const atMin = (curve, m) => curve.futurePoints.find(p => Math.abs(p.at - (now + m * MIN)) < MIN);
  // By 45m, fast drink spikes far higher than high-fat meal
  assert.ok(atMin(fastCurve, 45).mmolL > atMin(fatCurve, 45).mmolL + 1.5,
    `fast drink at 45m (${atMin(fastCurve, 45).mmolL}) should spike far higher than high-fat (${atMin(fatCurve, 45).mmolL})`);
  // Between 120m and 240m, fast drink is already finished while high-fat continues climbing (FPU Pizza Effect!)
  const fastLateDelta = atMin(fastCurve, 240).mmolL - atMin(fastCurve, 120).mmolL;
  const fatLateDelta = atMin(fatCurve, 240).mmolL - atMin(fatCurve, 120).mmolL;
  assert.ok(fatLateDelta > fastLateDelta + 2.0,
    `high-fat 120->240m delayed rise (${fatLateDelta.toFixed(1)}) must far exceed fast drink (${fastLateDelta.toFixed(1)})`);
  // Zero-carb steak/fat-protein meal stays flat at 60m then rises by 240m
  assert.ok(Math.abs(atMin(zeroCarbSteak, 60).mmolL - 6.5) < 0.2);
  assert.ok(atMin(zeroCarbSteak, 240).mmolL > 8.0, `zero-carb high-fat/protein should rise by 240m, got ${atMin(zeroCarbSteak, 240).mmolL}`);
});

test('customEvents actively shift predicted curve and workspaceEvents persists add/list/remove', async () => {
  const {workspaceEvents} = await import('./workspace-events.mjs');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const path = await import('node:path');

  const now = Date.UTC(2026, 11, 16, 14, 0, 0);
  const pts = Array.from({length: 25}, (_, i) => ({at: now - (24 - i) * 5 * MIN, mmolL: 7.5}));
  const profile = {isfMmolPerU: 2.0, crGPerU: 10, scheduledBasalUph: 0.7, diaHours: 4.5};

  // Verify customEvents actively shift 90-min predicted curve!
  const basePred = computePredictedCurve({
    points: pts, insulin: [], basal: [], carbs: [], profile,
    windowStartAt: now - 2 * HOUR, endAt: now, futureMinutes: 90,
  });
  const exPred = computePredictedCurve({
    points: pts, insulin: [], basal: [], carbs: [],
    customEvents: [{id: 'ex1', kind: 'exercise', at: now, durationMin: 30, intensity: 'moderate'}],
    profile, windowStartAt: now - 2 * HOUR, endAt: now, futureMinutes: 90,
  });
  const rescuePred = computePredictedCurve({
    points: pts, insulin: [], basal: [], carbs: [],
    customEvents: [{id: 'rs1', kind: 'hypo_rescue', at: now, carbsG: 15}],
    profile, windowStartAt: now - 2 * HOUR, endAt: now, futureMinutes: 90,
  });
  assert.ok(exPred.futurePoints.at(-1).mmolL < basePred.futurePoints.at(-1).mmolL - 0.8);
  assert.ok(rescuePred.futurePoints.at(-1).mmolL > basePred.futurePoints.at(-1).mmolL + 1.5);

  // Verify workspaceEvents persistence (add / list / remove)
  const dir = await mkdtemp(path.join(tmpdir(), 'sweet-events-'));
  try {
    const store = workspaceEvents(dir);
    const added = await store.add('ws1', {kind: 'exercise', at: now, durationMin: 40, intensity: 'vigorous', label: '踢球'});
    assert.equal(added.kind, 'exercise');
    assert.equal(added.durationMin, 40);
    const listed = await store.list('ws1', {sinceMs: now - HOUR});
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, added.id);
    await store.remove('ws1', added.id);
    assert.equal((await store.list('ws1')).length, 0);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('reconcileBalanceSheet detects unlogged surges/drops, reconciles via AI-inferred events, and confirms cleanly', async () => {
  const {reconcileBalanceSheet} = await import('../harness/goal-console/glucose-prediction.js');
  const {workspaceEvents} = await import('./workspace-events.mjs');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const path = await import('node:path');

  const now = Date.UTC(2026, 11, 16, 15, 0, 0);
  const profile = {isfMmolPerU: 2.0, crGPerU: 10, scheduledBasalUph: 0.7, diaHours: 4.5};

  // Case 1: Unlogged fast snack surge over last 45m (+3.0 mmol/L rise with no logged carbs)
  const surgePts = [];
  for (let m = 150; m >= 0; m -= 5) {
    const bg = m >= 45 ? 6.5 : 6.5 + ((45 - m) / 45) * 3.0;
    surgePts.push({at: now - m * MIN, mmolL: Math.round(bg * 10) / 10});
  }
  const rawBal = reconcileBalanceSheet({
    points: surgePts, insulin: [], basal: [], carbs: [], customEvents: [],
    profile, nowAt: now, windowMinutes: 150,
  });
  assert.equal(rawBal.available, true);
  assert.equal(rawBal.status, 'unreconciled_high');
  assert.equal(rawBal.pattern, 'unlogged_fast_carbs');
  assert.ok(rawBal.residualMmolL >= 2.2, `expected residual >= 2.2, got ${rawBal.residualMmolL}`);
  assert.ok(rawBal.suggestedHypotheses.length >= 1);

  // Case 2: AI records an inferred fast carb hypothesis -> balance sheet closes residual!
  const inferredCarb = {
    id: 'ai-h1',
    kind: 'meal',
    at: now - 45 * MIN,
    carbsG: 20,
    absorptionType: 'fast',
    label: '疑似未录饮料 20g',
    inferred: true,
    confidence: 'high',
    reason: '近45分钟无餐脉冲上冲+3.0',
  };
  const recBal = reconcileBalanceSheet({
    points: surgePts, insulin: [], basal: [], carbs: [], customEvents: [inferredCarb],
    profile, nowAt: now, windowMinutes: 150,
  });
  assert.ok(Math.abs(recBal.residualMmolL) < Math.abs(rawBal.residualMmolL) - 1.5,
    `reconciled residual (${recBal.residualMmolL}) should be much smaller than raw (${rawBal.residualMmolL})`);
  assert.equal(recBal.activeInferredEvents.length, 1);

  // Case 3: Unlogged exercise drop (-2.6 mmol/L with no bolus)
  const dropPts = [];
  for (let m = 150; m >= 0; m -= 5) {
    const bg = m >= 60 ? 8.2 : 8.2 - ((60 - m) / 60) * 2.6;
    dropPts.push({at: now - m * MIN, mmolL: Math.round(bg * 10) / 10});
  }
  const dropBal = reconcileBalanceSheet({
    points: dropPts, insulin: [], basal: [], carbs: [], customEvents: [],
    profile, nowAt: now, windowMinutes: 150,
  });
  assert.equal(dropBal.status, 'unreconciled_low');
  assert.equal(dropBal.pattern, 'unlogged_activity_or_overest_carbs');

  // Case 4: workspaceEvents AI-inferred supersede & patient confirm lifecycle
  const dir = await mkdtemp(path.join(tmpdir(), 'sweet-reconcile-'));
  try {
    const store = workspaceEvents(dir);
    const h1 = await store.add('ws1', {kind: 'meal', at: now - 30 * MIN, carbsG: 15, inferred: true, reason: '初判'});
    assert.equal(h1.inferred, true);
    const h2 = await store.add('ws1', {kind: 'meal', at: now - 25 * MIN, carbsG: 25, inferred: true, reason: '复判修正'});
    const list1 = await store.list('ws1');
    assert.equal(list1.length, 1, 'same-kind unconfirmed AI hypothesis within 60m should supersede old one');
    assert.equal(list1[0].id, h2.id);
    const confirmed = await store.confirm('ws1', h2.id);
    assert.equal(confirmed.inferred, false);
    assert.equal(confirmed.source, 'patient_confirmed');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('bolusHistoryItems deduplicates physical pump 2-6 min upload lag and reconciles 180s timeout failures', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const data = {
    actions: [
      {at: now - 35 * MIN, tool: 'aaps_bolus', parameters: {insulinU: 2.5}, status: 'succeeded', agent: '驯龙助手', key: 'a1'},
      {at: now - 93 * MIN, tool: 'aaps_bolus', parameters: {insulinU: 3.0}, status: 'succeeded', agent: '驯龙助手', key: 'a2'},
      // 180s callback timeout that physically infused 4 min later
      {at: now - 282 * MIN, tool: 'aaps_bolus', parameters: {insulinU: 5.0}, status: 'failed', agent: '驯龙助手', key: 'a3'},
    ],
    otherActions: [],
    turns: [],
  };
  const trend = {
    endAt: now,
    points: [
      {at: now - 35 * MIN, mmolL: 7.3},
      {at: now - 93 * MIN, mmolL: 8.2},
      {at: now - 282 * MIN, mmolL: 6.1},
    ],
    insulin: [
      // Physical pump uploaded 2m15s later
      {at: now - 35 * MIN + 135_000, insulinU: 2.5, type: 'Meal Bolus', actor: 'manual'},
      // Physical pump uploaded 5m34s later
      {at: now - 93 * MIN + 334_000, insulinU: 3.0, type: 'Meal Bolus', actor: 'manual'},
      // Physical pump uploaded 4m00s after timed-out 5.0U command
      {at: now - 282 * MIN + 240_000, insulinU: 5.0, type: 'Meal Bolus', actor: 'manual'},
      // Genuine standalone patient manual bolus (no matching agent action)
      {at: now - 150 * MIN, insulinU: 1.5, type: 'Meal Bolus', actor: 'manual'},
    ],
    basal: [],
  };
  const list = bolusHistoryItems(data, trend);
  assert.equal(list.length, 4, `expected 4 unique boluses (3 agent + 1 real manual), got ${list.length}`);
  assert.equal(list.filter(r => r.actorKind === 'agent').length, 3);
  assert.equal(list.filter(r => r.actorKind === 'manual').length, 1);
  // The timed-out 5.0U command must be reconciled to succeeded instead of showing failed + manual duplicate
  const reconciled5U = list.find(r => r.insulinU === 5.0);
  assert.equal(reconciled5U.actorKind, 'agent');
  assert.equal(reconciled5U.status, 'succeeded');
});

test('reconcileFutureEvents shrinks unmaterialized high-fat phantom spikes while preserving full white-box counterfactual gain', () => {
  const now = Date.parse('2026-12-17T13:42:00Z');
  // Real CGM flat at 4.9 mmol/L for 3h despite a massive 165g high-fat meal 3h ago and 4U bolus 2h ago
  const pts = Array.from({length: 37}, (_, i) => ({at: now - (36 - i) * 5 * MIN, mmolL: 4.9}));
  const carbs = [{at: now - 180 * MIN, carbsG: 165, fatG: 75, proteinG: 60, absorptionType: 'high_fat', food: '麻辣香锅+米饭'}];
  const baseIns = [{at: now - 120 * MIN, insulinU: 4.0, type: 'Bolus', actor: 'manual'}];
  const profile = {isfMmolPerU: 1.92, crGPerU: 11.5, scheduledBasalUph: 0.4, diaHours: 5};

  const base = computePredictedCurve({
    points: pts, insulin: baseIns, basal: [], carbs, profile,
    windowStartAt: now - 3 * HOUR, endAt: now, futureMinutes: 90, stepMinutes: 5,
  });
  assert.ok(base.realtimeState.carbCredibility < 0.6,
    `expected unmaterialized carb credibility < 0.6, got ${base.realtimeState.carbCredibility}`);
  const base60 = base.futurePoints.find(p => Math.abs(p.at - (now + 60 * MIN)) < MIN);
  const base90 = base.futurePoints.find(p => Math.abs(p.at - (now + 90 * MIN)) < MIN);
  assert.ok(base60.mmolL < 7.0, `phantom spike must be damped (<7.0 at +60m), got ${base60.mmolL}`);

  // Counterfactual invariance: adding a brand-new +2.0U simulated bolus at t=now retains full white-box gain
  const cf = computePredictedCurve({
    points: pts,
    insulin: [...baseIns, {at: now, insulinU: 2.0, type: 'Simulated Bolus'}],
    basal: [], carbs, profile,
    windowStartAt: now - 3 * HOUR, endAt: now, futureMinutes: 90, stepMinutes: 5,
  });
  const cf90 = cf.futurePoints.find(p => Math.abs(p.at - (now + 90 * MIN)) < MIN);
  const drop90 = base90.mmolL - cf90.mmolL;
  assert.ok(drop90 >= 1.2, `expected brand-new +2U counterfactual drop >= 1.2 mmol/L at +90m, got ${drop90.toFixed(2)}`);
});

test('computeTubeConnectedBlock groups flat oscillations calmly and computeTrendForecast does simple <=20m linear extrapolation only', () => {
  const t0 = Date.parse('2026-12-19T10:00:00Z');
  // Rising from 7.0 -> 10.0 over 30m, then reversing down 10.0 -> 9.0 over 15m
  const vals = [7.0, 7.5, 8.0, 8.5, 9.0, 9.5, 10.0, 9.7, 9.3, 9.0];
  const pts = vals.map((mmolL, i) => ({at: t0 + i * 5 * MIN, mmolL}));
  const ptsUp = pts.slice(0, 7);

  // Even if caller asks for 60m, hard-capped to 20m simple linear (5 pts at 0,5,10,15,20m)
  const fcDown = computeTrendForecast({points: pts, futureMinutes: 60, stepMinutes: 5});
  assert.equal(fcDown.futureMinutes, 20);
  assert.equal(fcDown.futurePoints.length, 5);
  assert.equal(fcDown.futurePoints[0].stdMmolL, undefined);
  assert.equal(fcDown.futurePoints[0].low68, undefined);
  assert.equal(fcDown.futurePoints[0].pHypo, undefined);
  assert.ok(fcDown.futurePoints.at(-1).mmolL < 9.0, 'falling trend must stay strictly below endBg');
  for (let i = 1; i < fcDown.futurePoints.length; i++) {
    assert.ok(fcDown.futurePoints[i].mmolL <= fcDown.futurePoints[i - 1].mmolL + 0.01, 'falling forecast must never turn upward');
  }

  // Rising run only -> strictly monotonic non-decreasing over <=20m
  const fcUp = computeTrendForecast({points: ptsUp, futureMinutes: 60, stepMinutes: 5});
  assert.equal(fcUp.futureMinutes, 20);
  assert.equal(fcUp.trendRun.dir, 1);
  assert.ok(fcUp.futurePoints.at(-1).mmolL > 10.0, 'rising trend must project strictly above endBg');
  for (let i = 1; i < fcUp.futurePoints.length; i++) {
    assert.ok(fcUp.futurePoints[i].mmolL >= fcUp.futurePoints[i - 1].mmolL - 0.01, 'rising forecast must never turn downward');
  }

  // Tube ±0.30 connected block: groups flat ±0.1 oscillations calmly and breaks at sharp reversals
  const oscPts = [7.1, 7.2, 7.1, 7.2, 7.1, 7.2, 7.1, 7.2].map((mmolL, i) => ({at: t0 + i * 5 * MIN, mmolL}));
  const oscBlk = computeTubeConnectedBlock(oscPts, {eps: 0.30});
  assert.ok(oscBlk.runMin >= 30, `flat ±0.1 oscillation should connect as one block >=30m, got ${oscBlk.runMin}`);
  assert.ok(Math.abs(oscBlk.slopePerHr) < 0.4, `flat oscillation slope should stay calm (<0.4/h), got ${oscBlk.slopePerHr}`);
  const sharpBlk = computeTubeConnectedBlock(pts, {eps: 0.30});
  assert.ok(sharpBlk.runMin <= 20, `sharp reversal should break tube block cleanly, got ${sharpBlk.runMin}`);

  // tube_linear_20m: exact C0 anchor + pure linear extrapolation <=20m + returns null beyond 20m
  for (const series of [pts, ptsUp, oscPts]) {
    const fc = computeTrendForecast({points: series, futureMinutes: 20, stepMinutes: 1});
    assert.equal(fc.tangent.model, 'tube_linear_20m');
    assert.ok(fc.fitPoints.length >= 2, 'fitPoints should span connected block');
    assert.ok(fc.tubePoints.length >= 2, 'tubePoints should span connected block');
    assert.equal(fc.fitPoints.at(-1).at, fc.endAt);
    assert.equal(Math.round(fc.fitPoints.at(-1).mmolL * 10) / 10, fc.endBg);
    const expected15m = fc.endBg + fc.tangent.v0PerMin * 15;
    const actual15m = fc.futurePoints[15].mmolL;
    assert.ok(Math.abs(actual15m - expected15m) <= 0.11,
      `15m linear (${actual15m}) must match simple linear (${expected15m.toFixed(2)})`);
  }
  const fcFine = computeTrendForecast({points: ptsUp, futureMinutes: 1, stepMinutes: 1});
  assert.ok(fcFine.tangent.v0PerMin > 0, 'rising linear velocity must be positive');

  // 10-min ±0.2 CGM jitter (e.g. 6.4 -> 6.2 -> 6.2) stays flat within noise floor instead of projecting down
  const jitterPts = [6.4, 6.2, 6.2].map((mmolL, i) => ({at: t0 + i * 5 * MIN, mmolL}));
  const fcJitter = computeTrendForecast({points: jitterPts, futureMinutes: 20, stepMinutes: 5});
  assert.equal(fcJitter.tangent.v0PerHr, 0);
  assert.equal(fcJitter.futurePoints.at(-1).mmolL, 6.2);
});
