import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGaussianForecastSummary,
  normalizeSimulationInput,
  simulateActionScenarios,
} from '../private/native-runtime/src/goal-action-simulator.mjs';
import {buildDecisionContext} from '../private/native-runtime/src/goal-decision-context.mjs';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-16T08:00:00Z');

function makeFlatPoints(bgMmolL, count = 12, endAt = NOW - 2 * MINUTE) {
  return Array.from({length: count}, (_, i) => ({
    at: endAt - (count - 1 - i) * 5 * MINUTE,
    mmolL: bgMmolL,
  }));
}

const baseProfile = {
  units: 'mmol/L',
  diaHours: 4,
  values: {
    sens: {value: 2.0},
    carbratio: {value: 10},
    basal: {value: 0.8},
    target_low: {value: 5.0},
    target_high: {value: 7.5},
  },
};

test('simulateActionScenarios ranks safe moderate correction above baseline and overly aggressive bolus', () => {
  const res = simulateActionScenarios({
    points: makeFlatPoints(10.5),
    profile: baseProfile,
    targetRange: {minMmolL: 4.5, maxMmolL: 7.8},
    now: NOW,
    input: {
      horizonMinutes: 120,
      scenarios: [
        {label: '保持观察'},
        {label: '补 1.5U', bolusU: 1.5},
        {label: '补 5.0U', bolusU: 5.0},
      ],
    },
  });

  assert.equal(res.horizonMinutes, 120);
  assert.equal(res.scenarios.length, 3);

  const [base, mod, aggr] = res.scenarios;
  assert.equal(base.isBaseline, true);
  assert.equal(base.summary.deltaVsBaselineEnd, 0);
  assert.ok(mod.summary.deltaVsBaselineEnd < -1.0, '1.5U should noticeably lower BG by 120m');
  assert.ok(aggr.summary.deltaVsBaselineEnd < mod.summary.deltaVsBaselineEnd, '5U drops more than 1.5U');

  // Checkpoints have widening Gaussian uncertainty
  assert.deepEqual(base.checkpoints.map(c => c.atMinutes), [30, 60, 90, 120]);
  assert.ok(base.checkpoints[3].std > base.checkpoints[0].std, 'σ must widen with horizon');

  assert.equal(mod.verdict, 'recommended');
  assert.equal(res.recommendation.label, '补 1.5U');
  assert.ok(Number.isFinite(mod.summary.at90mMean), 'summary must expose at90mMean for 90-min convergence');
  assert.ok(mod.summary.at90mMean < base.summary.at90mMean, '1.5U must converge faster toward 6.0 by 90m than baseline');
  assert.equal(aggr.verdict, 'unsafe_hypo');
  assert.ok(aggr.summary.peakHypoProb >= 0.25);
  assert.ok(aggr.warnings.some(w => /低血糖|低糖概率/.test(w)));
});

test('simulateActionScenarios supports single-action top-level shorthand and includeBaseline flag', () => {
  const withBase = simulateActionScenarios({
    points: makeFlatPoints(9.2),
    profile: baseProfile,
    now: NOW,
    input: {bolusU: 1.0},
  });
  assert.equal(withBase.scenarios.length, 2);
  assert.equal(withBase.scenarios[0].isBaseline, true);
  assert.equal(withBase.scenarios[1].isBaseline, false);
  assert.ok(withBase.scenarios[1].summary.deltaVsBaselineEnd < 0);

  const noBase = simulateActionScenarios({
    points: makeFlatPoints(9.2),
    profile: baseProfile,
    now: NOW,
    input: {insulinU: 1.0, includeBaseline: false},
  });
  assert.equal(noBase.scenarios.length, 1);
  assert.equal(noBase.scenarios[0].isBaseline, false);
});

test('extended bolus, delayed carbs, and temp basal percent/absolute behave physiologically', () => {
  const res = simulateActionScenarios({
    points: makeFlatPoints(8.0),
    profile: baseProfile,
    now: NOW,
    input: {
      horizonMinutes: 120,
      scenarios: [
        {label: '基线'},
        {label: '即时 2U', bolusU: 2.0},
        {label: '方波 2U/120分', extendedBolusU: 2.0, extendedDurationMinutes: 120},
        {label: '20分后吃30g碳水', carbsG: 30, carbsDelayMinutes: 20},
        {label: '停基础率60分', tempBasalPercent: 0, tempBasalDurationMinutes: 60},
        {label: '基础率2.0U/h×60分', tempBasalRateUph: 2.0, tempBasalDurationMinutes: 60},
      ],
    },
  });

  const byLabel = Object.fromEntries(res.scenarios.map(s => [s.label, s]));
  const base60 = byLabel['基线'].checkpoints.find(c => c.atMinutes === 60).mean;
  const imm60 = byLabel['即时 2U'].checkpoints.find(c => c.atMinutes === 60).mean;
  const ext60 = byLabel['方波 2U/120分'].checkpoints.find(c => c.atMinutes === 60).mean;

  assert.ok(imm60 < ext60 && ext60 < base60, `expected immediate (${imm60}) < extended (${ext60}) < baseline (${base60}) at 60m`);
  assert.ok(byLabel['20分后吃30g碳水'].summary.deltaVsBaselineEnd > 1.0, '30g carbs must raise BG');
  assert.ok(byLabel['停基础率60分'].summary.deltaVsBaselineEnd > 0.2, '0% temp basal must raise BG vs baseline');
  assert.ok(byLabel['基础率2.0U/h×60分'].summary.deltaVsBaselineEnd < -0.5, 'elevated temp basal must lower BG');
});

test('calibrated predictionModel params shift both mean drop and Gaussian uncertainty', () => {
  const nominal = simulateActionScenarios({
    points: makeFlatPoints(10.0),
    profile: baseProfile,
    predictionModel: {isfMultiplier: 1.0, varianceScale: 1.0},
    now: NOW,
    input: {bolusU: 1.5, includeBaseline: false},
  });
  const strongSensitiveNoisy = simulateActionScenarios({
    points: makeFlatPoints(10.0),
    profile: baseProfile,
    predictionModel: {isfMultiplier: 1.4, varianceScale: 1.6},
    now: NOW,
    input: {bolusU: 1.5, includeBaseline: false},
  });

  assert.ok(strongSensitiveNoisy.scenarios[0].summary.endMean < nominal.scenarios[0].summary.endMean - 0.5);
  assert.ok(strongSensitiveNoisy.scenarios[0].summary.endStd > nominal.scenarios[0].summary.endStd);
});

test('safety limits, closed-loop overwrite, low-BG bolus, and stale CGM emit actionable warnings', () => {
  const res = simulateActionScenarios({
    points: makeFlatPoints(4.2, 6, NOW - 28 * MINUTE),
    profile: baseProfile,
    deviceBehavior: {autoInfusionEnabled: true},
    safetyLimits: {max_single_bolus: 2.0, min_bg_for_bolus: 90}, // 90 mg/dL = 5.0 mmol/L
    now: NOW,
    input: {
      scenarios: [
        {label: '观察'},
        {label: '超限大剂量', bolusU: 3.0},
        {label: '停基础率', tempBasalPercent: 0, tempBasalDurationMinutes: 60},
      ],
    },
  });

  const over = res.scenarios.find(s => s.label === '超限大剂量');
  const tb = res.scenarios.find(s => s.label === '停基础率');

  assert.ok(over.warnings.some(w => w.includes('超过中转站单次上限')));
  assert.ok(over.warnings.some(w => w.includes('低于允许打大剂量下限')));
  assert.ok(over.warnings.some(w => w.includes('已间隔 28 分钟')));
  assert.ok(tb.warnings.some(w => w.includes('动态闭环活跃')));
  assert.notEqual(res.recommendation.label, '超限大剂量');
});

test('input validation rejects invalid bounds cleanly with HTTP 400 / 422', () => {
  assert.throws(
    () => normalizeSimulationInput({scenarios: Array.from({length: 7}, () => ({bolusU: 0.5}))}),
    err => err.status === 400,
  );
  assert.throws(
    () => normalizeSimulationInput({bolusU: -1}),
    err => err.status === 400,
  );
  assert.throws(
    () => normalizeSimulationInput({horizonMinutes: 500}),
    err => err.status === 400,
  );
  assert.throws(
    () => simulateActionScenarios({points: [], input: {bolusU: 1}}),
    err => err.status === 422,
  );
});

test('buildGaussianForecastSummary attaches cleanly to decisionContext', () => {
  const pts = makeFlatPoints(8.4);
  const gf = buildGaussianForecastSummary({
    points: pts,
    profile: baseProfile,
    predictionModel: {isfMultiplier: 1.1, updatedAt: '2026-12-16T07:00:00Z'},
    now: NOW,
  });

  assert.ok(gf);
  assert.equal(gf.calibrated, true);
  assert.equal(gf.baselineMmolL, 8.4);
  assert.ok(gf.at30m && gf.at60m);
  assert.ok(gf.at60m.std > gf.at30m.std);

  const dc = buildDecisionContext({
    glucoseHistory: {monitoredRange: {unit: 'mmol/L', min: 3.9, max: 10.0}, samples: pts},
    deviceStatus: {data: {iob: 0.5}},
    profile: baseProfile,
  }, NOW, null, null, gf);

  assert.equal(dc.gaussianForecast, undefined);
});

test('simulateActionScenarios models fast drink vs high-fat hotpot kinetics and emits dosing warnings', () => {
  const pts = makeFlatPoints(6.8);
  const res = simulateActionScenarios({
    points: pts,
    profile: baseProfile,
    now: NOW,
    input: {
      horizonMinutes: 180,
      includeBaseline: false,
      scenarios: [
        {label: '杨枝甘露+常规3U', carbsG: 40, food: '杨枝甘露', bolusU: 3.0},
        {label: '火锅+全打常规4U', carbsG: 40, food: '牛肉火锅', fatG: 35, proteinG: 40, bolusU: 4.0},
        {label: '火锅+双波2U+2U/120m', carbsG: 40, food: '牛肉火锅', fatG: 35, proteinG: 40, bolusU: 2.0, extendedBolusU: 2.0, extendedDurationMinutes: 120},
      ],
    },
  });
  const [drink, hotpotNormal, hotpotSplit] = res.scenarios;
  assert.equal(drink.mealKinetics.absorptionType, 'fast');
  assert.equal(hotpotNormal.mealKinetics.absorptionType, 'high_fat');
  assert.ok(hotpotNormal.mealKinetics.fpuCarbsG > 10);
  // Fast drink spikes much higher at 30m than high-fat hotpot
  const at30 = sc => sc.checkpoints.find(c => c.atMinutes === 30).mean;
  const at60 = sc => sc.checkpoints.find(c => c.atMinutes === 60).mean;
  assert.ok(at30(drink) > at30(hotpotNormal) + 0.8, `fast drink 30m (${at30(drink)}) must exceed hotpot (${at30(hotpotNormal)})`);
  // Split bolus keeps 60m nadir higher (less early dip) than single full bolus on a high-fat meal
  assert.ok(at60(hotpotSplit) > at60(hotpotNormal) + 0.5, `split bolus 60m (${at60(hotpotSplit)}) should prevent early dip vs full normal (${at60(hotpotNormal)})`);
  assert.ok(drink.warnings.some(w => w.includes('快碳')));
  assert.ok(hotpotNormal.warnings.some(w => w.includes('高脂高蛋白')));
  assert.ok(!hotpotSplit.warnings.some(w => w.includes('高脂高蛋白')));
});

test('90-minute convergence urgency ranks decisive safe correction above timid slow drift and triggers on sluggish high crawl', () => {
  const sim = simulateActionScenarios({
    points: makeFlatPoints(11.5),
    profile: baseProfile,
    targetRange: {minMmolL: 4.0, maxMmolL: 8.0},
    now: NOW,
    input: {
      horizonMinutes: 180,
      scenarios: [
        {label: '观察'},
        {label: '保守 0.5U', bolusU: 0.5},
        {label: '90分收敛 2.0U', bolusU: 2.0},
      ],
    },
  });
  const timid = sim.scenarios.find(s => s.label === '保守 0.5U');
  const crisp = sim.scenarios.find(s => s.label === '90分收敛 2.0U');
  assert.equal(sim.recommendation.label, '90分收敛 2.0U');
  assert.ok(crisp.summary.mpcCost < timid.summary.mpcCost);
  assert.ok(crisp.summary.at90mMean < timid.summary.at90mMean - 1.0);
  assert.ok(Number.isFinite(crisp.summary.timeToRangeMin) && crisp.summary.timeToRangeMin <= 135);

  // Sluggish -1.1/h crawl at 12.0 with gf60Mean=10.9 must NOT falsely hold
  const crawlSamples = [
    {at: NOW - 32 * MINUTE, mmolL: 12.55},
    {at: NOW - 15 * MINUTE, mmolL: 12.25},
    {at: NOW - 2 * MINUTE, mmolL: 12.0},
  ];
  const ctxHighCrawl = buildDecisionContext(
    {
      glucoseHistory: {samples: crawlSamples, monitoredRange: {minMmolL: 4.0, maxMmolL: 8.0}},
      profile: baseProfile,
      deviceStatus: {connection: 'online', iob: 0.5, loop_mode: 'disabled'},
    },
    NOW,
    null,
    [],
    {at60m: {mean: 10.9, low68: 9.8, pHypo: 0}, peakHypoProb60m: 0, params: {isfMultiplier: 1.0}},
  );
  assert.equal(ctxHighCrawl.targetConvergenceWindowMin, 90);
  assert.equal(ctxHighCrawl.onTrack90mToTarget, false);
  assert.ok(ctxHighCrawl.requiredDropPerHrFor90m <= -3.5);
  assert.equal(ctxHighCrawl.correctionBolusIndicated, true);
  assert.ok(ctxHighCrawl.clampedCorrectionU >= 1.5);
  assert.equal(ctxHighCrawl.predictiveCorrectionU, undefined);

  // Dropping -1.2/h at 8.0 with gf60Mean=7.2 IS on track and MUST hold safely
  const safeDropSamples = [
    {at: NOW - 32 * MINUTE, mmolL: 8.6},
    {at: NOW - 15 * MINUTE, mmolL: 8.3},
    {at: NOW - 2 * MINUTE, mmolL: 8.0},
  ];
  const ctxSafeDrop = buildDecisionContext(
    {
      glucoseHistory: {samples: safeDropSamples, monitoredRange: {minMmolL: 4.0, maxMmolL: 8.0}},
      profile: baseProfile,
      deviceStatus: {connection: 'online', iob: 0.5, loop_mode: 'disabled'},
    },
    NOW,
    null,
    [],
    {at60m: {mean: 7.2, low68: 6.2, pHypo: 0}, peakHypoProb60m: 0, params: {isfMultiplier: 1.0}},
  );
  assert.equal(ctxSafeDrop.onTrack90mToTarget, true);
  assert.equal(ctxSafeDrop.correctionBolusIndicated, false);

  // Above-range downward move (9.1 with baseline min >= 5.5 and pHypo < 12%) flags basal micro-cut as high_residual
  const highDropPts = [12.6, 10.7, 9.1].map((mmolL, i) => ({at: NOW - (10 - i * 5) * MINUTE, mmolL}));
  const simHighDrop = simulateActionScenarios({
    points: highDropPts,
    profile: {...baseProfile, scheduledBasalUph: 1.6},
    targetRange: {minMmolL: 4.0, maxMmolL: 8.0},
    now: NOW,
    input: {
      horizonMinutes: 150,
      scenarios: [
        {label: '保持正常基础率'},
        {label: '临时基础率0.4U/h×90m', tempBasalRateUph: 0.4, durationMinutes: 90},
        {label: '暂停基础率60m', tempBasalPercent: 0, durationMinutes: 60},
      ],
    },
  });
  const cut = simHighDrop.scenarios.find(s => s.label === '临时基础率0.4U/h×90m');
  const susp = simHighDrop.scenarios.find(s => s.label === '暂停基础率60m');
  assert.equal(cut.verdict, 'high_residual');
  assert.equal(susp.verdict, 'high_residual');
  assert.ok(cut.warnings.some(w => w.includes('不应微操下调/暂停基础率')));
  assert.equal(simHighDrop.recommendation.label, '保持正常基础率');
});
