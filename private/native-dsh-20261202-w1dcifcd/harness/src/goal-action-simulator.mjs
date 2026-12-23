import {
  DEFAULT_PREDICTION_PARAMS,
  computePredictedCurve,
  extractBaseProfile,
  inferMealAbsorptionProfile,
  insulinFractionActed,
  normalCdf,
  normalizePredictionParams,
} from './glucose-prediction-core.mjs';
import {computeTrendForecast} from './trend-forecast.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
const round2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
const round3 = v => Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;

const fail = (status, message) => Object.assign(Error(message), {status});

function parseOptionalNumber(val, name, lo, hi) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < lo || n > hi) {
    throw fail(400, `${name} 须为 ${lo}–${hi} 之间的有效数字`);
  }
  return n;
}

function normalizeScenario(raw, idx) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw fail(400, `第 ${idx + 1} 个试算方案格式无效`);
  }
  const bolusU = parseOptionalNumber(raw.bolusU ?? raw.insulinU, '大剂量 bolusU', 0, 30) ?? 0;
  const bolusDelayMinutes = parseOptionalNumber(raw.bolusDelayMinutes ?? raw.delayMinutes, '大剂量延迟分钟数', 0, 120) ?? 0;
  const extendedBolusU = parseOptionalNumber(raw.extendedBolusU, '方波总量 extendedBolusU', 0, 30) ?? 0;
  const extendedDurationMinutes = extendedBolusU > 0
    ? (parseOptionalNumber(raw.extendedDurationMinutes, '方波时长 extendedDurationMinutes', 15, 360) ?? 60)
    : 0;
  const carbsG = parseOptionalNumber(raw.carbsG, '碳水 carbsG', 0, 250) ?? 0;
  const fatG = parseOptionalNumber(raw.fatG, '脂肪 fatG', 0, 150) ?? 0;
  const proteinG = parseOptionalNumber(raw.proteinG, '蛋白 proteinG', 0, 200) ?? 0;
  const food = typeof raw.food === 'string' && raw.food.trim() ? raw.food.trim().slice(0, 60) : '';
  const carbsDelayMinutes = parseOptionalNumber(raw.carbsDelayMinutes, '进食延迟分钟数', 0, 120) ?? 0;
  const hasMeal = carbsG > 0 || fatG > 0 || proteinG > 0;
  const mealKinetics = hasMeal
    ? inferMealAbsorptionProfile({absorptionType: raw.absorptionType, food, carbsG, fatG, proteinG})
    : null;
  const tempBasalPercent = parseOptionalNumber(raw.tempBasalPercent, '临时基础率百分比', 0, 500);
  const tempBasalRateUph = parseOptionalNumber(raw.tempBasalRateUph, '临时基础率绝对值', 0, 10);
  const hasTempBasal = tempBasalPercent !== null || tempBasalRateUph !== null;
  const tempBasalDurationMinutes = hasTempBasal
    ? (parseOptionalNumber(raw.tempBasalDurationMinutes ?? raw.durationMinutes, '临时基础率时长', 15, 240) ?? 60)
    : 0;

  const parts = [];
  if (bolusU > 0) parts.push(`大剂量 ${round2(bolusU)}U${bolusDelayMinutes > 0 ? `(+${Math.round(bolusDelayMinutes)}分)` : ''}`);
  if (extendedBolusU > 0) parts.push(`方波 ${round2(extendedBolusU)}U/${Math.round(extendedDurationMinutes)}分`);
  if (hasMeal) {
    const tag = mealKinetics && mealKinetics.absorptionType !== 'medium' ? `·${mealKinetics.label}` : '';
    const macroExtra = (fatG > 0 || proteinG > 0) ? `/脂${Math.round(fatG)}g蛋${Math.round(proteinG)}g` : '';
    parts.push(`碳水 ${round1(carbsG)}g${macroExtra}${tag}${food ? `(${food})` : ''}${carbsDelayMinutes > 0 ? `(+${Math.round(carbsDelayMinutes)}分)` : ''}`);
  }
  if (tempBasalRateUph !== null) parts.push(`基础率 ${round2(tempBasalRateUph)}U/h×${Math.round(tempBasalDurationMinutes)}分`);
  else if (tempBasalPercent !== null) parts.push(`基础率 ${Math.round(tempBasalPercent)}%×${Math.round(tempBasalDurationMinutes)}分`);

  const isNoop = parts.length === 0;
  const label = typeof raw.label === 'string' && raw.label.trim()
    ? raw.label.trim().slice(0, 48)
    : (isNoop ? '当前不动（基线）' : parts.join(' + '));

  return {
    label,
    actionSummary: isNoop ? '无新增操作' : parts.join(' + '),
    isNoop,
    bolusU,
    bolusDelayMinutes,
    extendedBolusU,
    extendedDurationMinutes,
    carbsG,
    fatG,
    proteinG,
    food,
    absorptionType: mealKinetics?.absorptionType ?? null,
    mealKinetics,
    carbsDelayMinutes,
    tempBasalPercent,
    tempBasalRateUph,
    tempBasalDurationMinutes,
  };
}

/**
 * Normalizes tool input into a clean list of candidate scenarios.
 * Supports both `scenarios: [...]` multi-option comparison and top-level single-action shorthand.
 */
export function normalizeSimulationInput(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const horizonMinutes = Math.round(parseOptionalNumber(src.horizonMinutes, '试算时长 horizonMinutes', 30, 240) ?? 120);
  const includeBaseline = src.includeBaseline !== false;

  let rawList = [];
  if (Array.isArray(src.scenarios) && src.scenarios.length) {
    if (src.scenarios.length > 6) throw fail(400, '单次最多同时对比 6 个候选方案');
    rawList = src.scenarios;
  } else {
    // Single-action shorthand: allow top-level bolusU / carbsG / tempBasalPercent / extendedBolusU
    const hasTopAction = ['bolusU', 'insulinU', 'extendedBolusU', 'carbsG', 'fatG', 'proteinG', 'tempBasalPercent', 'tempBasalRateUph']
      .some(k => src[k] !== undefined && src[k] !== null && src[k] !== '');
    rawList = hasTopAction ? [src] : [{label: '当前不动（基线）'}];
  }

  const normalized = rawList.map((item, idx) => normalizeScenario(item, idx));
  if (includeBaseline && !normalized.some(s => s.isNoop)) {
    normalized.unshift(normalizeScenario({label: '当前不动（基线）'}, -1));
  }
  return {horizonMinutes, scenarios: normalized};
}

function buildScenarioEvents(scenario, anchorAt, baseInsulin, baseBasal, baseCarbs) {
  const insulin = baseInsulin.slice();
  const basal = baseBasal.slice();
  const carbs = baseCarbs.slice();

  if (scenario.bolusU > 0) {
    insulin.push({at: anchorAt + scenario.bolusDelayMinutes * MINUTE, insulinU: scenario.bolusU, type: 'Simulated Bolus'});
  }
  if (scenario.extendedBolusU > 0 && scenario.extendedDurationMinutes > 0) {
    const steps = Math.max(1, Math.round(scenario.extendedDurationMinutes / 5));
    const perStep = scenario.extendedBolusU / steps;
    for (let i = 0; i < steps; i++) {
      insulin.push({at: anchorAt + (i * 5 + 2.5) * MINUTE, insulinU: perStep, type: 'Simulated Extended'});
    }
  }
  if (scenario.carbsG > 0 || scenario.fatG > 0 || scenario.proteinG > 0) {
    const newAt = anchorAt + scenario.carbsDelayMinutes * MINUTE;
    const simCarb = {
      at: newAt,
      carbsG: scenario.carbsG,
      ...(scenario.absorptionType ? {absorptionType: scenario.absorptionType} : {}),
      ...(scenario.fatG > 0 ? {fatG: scenario.fatG} : {}),
      ...(scenario.proteinG > 0 ? {proteinG: scenario.proteinG} : {}),
      ...(scenario.food ? {food: scenario.food} : {}),
    };
    // Deduplicate against a meal just recorded via `aaps_record_carbs` moments earlier in the same turn
    const dupIdx = scenario.carbsDelayMinutes <= 5
      ? carbs.findIndex(c =>
        Number.isFinite(c?.at) &&
        c.at >= anchorAt - 8 * MINUTE &&
        c.at <= anchorAt + 5 * MINUTE &&
        Math.abs((Number(c.carbsG) || 0) - scenario.carbsG) <= Math.max(5, scenario.carbsG * 0.15))
      : -1;
    if (dupIdx >= 0) {
      carbs[dupIdx] = {...carbs[dupIdx], ...simCarb, at: carbs[dupIdx].at};
    } else {
      carbs.push(simCarb);
    }
  }
  if (scenario.tempBasalRateUph !== null || scenario.tempBasalPercent !== null) {
    basal.push({
      at: anchorAt,
      rateUph: scenario.tempBasalRateUph,
      percent: scenario.tempBasalPercent,
      duration: scenario.tempBasalDurationMinutes,
    });
  }
  return {insulin, basal, carbs};
}

function scoreScenario({futurePoints, targetLow, targetHigh}) {
  const aimMmolL = round1(Math.min(Math.max((targetLow + targetHigh) / 2, 5.8), 6.2));
  let minMean = Infinity;
  let minAtMinutes = 0;
  let maxMean = -Infinity;
  let maxAtMinutes = 0;
  let peakHypoProb = 0;
  let peakHypoProb60m = 0;
  let peakSevereHypoProb = 0;
  let minLow68 = Infinity;
  let inRangeSteps = 0;
  let at90mPt = null;
  let at90mDiff = Infinity;
  let highArea90m = 0;
  let timeToRangeMin = null;

  const startAt = futurePoints[0]?.at ?? 0;
  const startAboveHigh = (futurePoints[0]?.mmolL ?? 0) > targetHigh;
  for (let i = 1; i < futurePoints.length; i++) {
    const p = futurePoints[i];
    const prev = futurePoints[i - 1];
    const mins = Math.round((p.at - startAt) / MINUTE);
    const dtHr = Math.max(0, (p.at - prev.at) / HOUR);
    if (p.mmolL < minMean) { minMean = p.mmolL; minAtMinutes = mins; }
    if (p.mmolL > maxMean) { maxMean = p.mmolL; maxAtMinutes = mins; }
    if (p.low68 < minLow68) minLow68 = p.low68;
    const pHypo = p.pHypo ?? 0;
    const pSev = p.stdMmolL > 0 ? normalCdf((3.0 - p.mmolL) / p.stdMmolL) : (p.mmolL < 3.0 ? 1 : 0);
    if (pHypo > peakHypoProb) peakHypoProb = pHypo;
    if (mins <= 60 && pHypo > peakHypoProb60m) peakHypoProb60m = pHypo;
    if (pSev > peakSevereHypoProb) peakSevereHypoProb = pSev;
    if (p.mmolL >= targetLow && p.mmolL <= targetHigh) inRangeSteps++;
    if (startAboveHigh && timeToRangeMin === null && p.mmolL <= targetHigh) timeToRangeMin = mins;
    if (mins <= 90) highArea90m += Math.max(0, p.mmolL - targetHigh) * dtHr;
    const diff90 = Math.abs(mins - 90);
    if (diff90 < at90mDiff) { at90mDiff = diff90; at90mPt = p; }
  }

  const endPt = futurePoints.at(-1);
  const endMean = endPt?.mmolL ?? null;
  const endStd = endPt?.stdMmolL ?? null;
  const at90mMean = at90mPt?.mmolL ?? endMean;
  const dist90m = at90mMean != null ? Math.abs(at90mMean - aimMmolL) : 10;
  const highExcess90m = at90mMean != null ? Math.max(0, at90mMean - targetHigh) : 0;
  const endDist = endMean != null ? Math.abs(endMean - aimMmolL) : 10;
  const highExcess = endMean != null ? Math.max(0, endMean - targetHigh) : 0;
  const lowExcess = minMean < targetLow ? (targetLow - minMean) : 0;

  // 90-minute convergence-to-6.0 asymmetric MPC cost:
  // Strongly rewards safely pulling high BG back toward ~6.0 within 90 min (1:30) rather than drifting for 3-4h,
  // while preserving strict asymmetric protection against imminent & severe hypoglycemia.
  const mpcCost =
    dist90m * 1.6 +
    highExcess90m * 1.4 +
    highArea90m * 0.9 +
    endDist * 0.7 +
    highExcess * 0.6 +
    lowExcess * 6.5 +
    peakHypoProb60m * 18.0 +
    peakHypoProb * 6.5 +
    peakSevereHypoProb * 45.0;

  const timeInTargetRatio = futurePoints.length > 1 ? round2(inRangeSteps / (futurePoints.length - 1)) : null;

  return {
    aimMmolL,
    at90mMean: at90mMean != null ? round1(at90mMean) : null,
    timeToRangeMin,
    highArea90mMmolH: round2(highArea90m),
    minMean: Number.isFinite(minMean) ? round1(minMean) : null,
    minAtMinutes,
    maxMean: Number.isFinite(maxMean) ? round1(maxMean) : null,
    maxAtMinutes,
    minLow68: Number.isFinite(minLow68) ? round1(minLow68) : null,
    endMean,
    endStd,
    peakHypoProb: round3(peakHypoProb),
    peakHypoProb60m: round3(peakHypoProb60m),
    peakSevereHypoProb: round3(peakSevereHypoProb),
    timeInTargetRatio,
    mpcCost: round2(mpcCost),
  };
}

/**
 * Pure, deterministic Gaussian MPC action simulator.
 * Runs candidate bolus / extended bolus / temp basal / carb scenarios against the workspace's
 * calibrated physiological Gaussian model and ranks them by clinical safety + target proximity.
 */
export function simulateActionScenarios({
  points = [],
  insulin = [],
  basal = [],
  carbs = [],
  customEvents = [],
  profile = null,
  deviceProfile = null,
  predictionModel = null,
  deviceBehavior = null,
  safetyLimits = null,
  targetRange = null,
  activeIobU = null,
  now = Date.now(),
  input = {},
} = {}) {
  const {horizonMinutes, scenarios} = normalizeSimulationInput(input);
  const sortedPts = (Array.isArray(points) ? points : [])
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL))
    .slice()
    .sort((a, b) => a.at - b.at);
  const latest = sortedPts.at(-1);
  if (!latest) {
    throw fail(422, '当前无有效 CGM 血糖读数，无法进行动作试算');
  }

  const params = normalizePredictionParams(predictionModel ?? DEFAULT_PREDICTION_PARAMS);
  const baseProfile = extractBaseProfile(profile, deviceProfile);
  const targetLow = Number.isFinite(targetRange?.minMmolL) ? targetRange.minMmolL
    : Number.isFinite(targetRange?.low) ? targetRange.low : 4.5;
  const targetHigh = Number.isFinite(targetRange?.maxMmolL) ? targetRange.maxMmolL
    : Number.isFinite(targetRange?.high) ? targetRange.high : 7.8;

  const sampleAgeMinutes = Math.max(0, Math.round((now - latest.at) / MINUTE));
  const closedLoopActive = Boolean(deviceBehavior?.autoInfusionEnabled);
  const maxSingleBolus = Number.isFinite(Number(safetyLimits?.max_single_bolus)) ? Number(safetyLimits.max_single_bolus) : null;
  const minBgForBolusMmol = Number.isFinite(Number(safetyLimits?.min_bg_for_bolus))
    ? round1(Number(safetyLimits.min_bg_for_bolus) / 18) : null;
  const diaMin = Math.round((params.diaHours ?? baseProfile.diaHours ?? 4.5) * 60);
  const computedIobU = (Array.isArray(insulin) ? insulin : []).reduce((acc, b) => {
    const u = Number(b?.insulinU ?? b?.insulin ?? 0);
    if (!Number.isFinite(u) || u <= 0 || !Number.isFinite(b?.at) || b.at > latest.at) return acc;
    const ageMin = (latest.at - b.at) / MINUTE;
    return ageMin < diaMin ? acc + u * (1 - insulinFractionActed(ageMin, 65, diaMin)) : acc;
  }, 0);
  const effectiveIobU = Number.isFinite(Number(activeIobU)) ? Number(activeIobU) : round2(computedIobU);

  const checkpointMinutes = [30, 60, 90, 120, 180, 240].filter(m => m <= horizonMinutes);
  if (!checkpointMinutes.includes(horizonMinutes)) checkpointMinutes.push(horizonMinutes);

  const results = [];
  let baselineEndMean = null;
  let baselineMinMean = null;
  let baselinePeakHypo = null;

  for (const sc of scenarios) {
    const ev = buildScenarioEvents(sc, latest.at, insulin, basal, carbs);
    const curve = computePredictedCurve({
      points: sortedPts,
      insulin: ev.insulin,
      basal: ev.basal,
      carbs: ev.carbs,
      customEvents,
      profile,
      deviceProfile,
      params,
      windowStartAt: latest.at - 3 * HOUR,
      endAt: latest.at,
      futureMinutes: horizonMinutes,
      stepMinutes: 5,
    });

    const futurePoints = curve.futurePoints ?? [];
    const checkpoints = checkpointMinutes.map(m => {
      const targetAt = latest.at + m * MINUTE;
      const pt = futurePoints.reduce((best, r) => !best || Math.abs(r.at - targetAt) < Math.abs(best.at - targetAt) ? r : best, null);
      if (!pt) return null;
      const pSevereHypo = pt.stdMmolL > 0 ? round3(normalCdf((3.0 - pt.mmolL) / pt.stdMmolL)) : (pt.mmolL < 3.0 ? 1 : 0);
      return {
        atMinutes: m,
        mean: pt.mmolL,
        std: pt.stdMmolL,
        low68: pt.low68,
        high68: pt.high68,
        pHypo: pt.pHypo,
        pSevereHypo,
        pHigh: pt.pHigh,
      };
    }).filter(Boolean);

    const summary = scoreScenario({futurePoints, targetLow, targetHigh});
    if (sc.isNoop && baselineEndMean === null) {
      baselineEndMean = summary.endMean;
      baselineMinMean = summary.minMean;
      baselinePeakHypo = summary.peakHypoProb ?? 0;
    }

    const warnings = [];
    if (sampleAgeMinutes > 20) warnings.push(`最新 CGM 读数已间隔 ${sampleAgeMinutes} 分钟，试算仅供参考`);
    if (maxSingleBolus != null && sc.bolusU > maxSingleBolus) {
      warnings.push(`大剂量 ${sc.bolusU}U 超过中转站单次上限 ${maxSingleBolus}U，实际下发会被拦截`);
    }
    if (minBgForBolusMmol != null && sc.bolusU > 0 && latest.mmolL < minBgForBolusMmol) {
      warnings.push(`当前血糖 ${latest.mmolL} 低于允许打大剂量下限 ${minBgForBolusMmol} mmol/L`);
    }
    if (closedLoopActive && (sc.tempBasalPercent !== null || sc.tempBasalRateUph !== null)) {
      warnings.push('当前动态闭环活跃，外部临时基础率约 5–15 分钟会被闭环覆盖，实际防低糖建议配合临时目标');
    }
    if (summary.minMean != null && summary.minMean < 3.9) {
      warnings.push(`预计 ${summary.minAtMinutes} 分钟后均值跌至 ${summary.minMean} mmol/L（低血糖风险）`);
    } else if (summary.peakHypoProb >= 0.15) {
      warnings.push(`未来 ${horizonMinutes} 分钟峰值低糖概率 ${Math.round(summary.peakHypoProb * 100)}%（-1σ 下界 ${summary.minLow68}）`);
    }

    const observedSlope = curve.realtimeState?.observedSlopeMmolPerHr ?? null;
    const rapidDropBolusRisk = (sc.bolusU > 0 || sc.extendedBolusU > 0) &&
      latest.mmolL < 7.0 && Number.isFinite(observedSlope) && observedSlope <= -1.5;
    if (rapidDropBolusRisk) {
      warnings.push(`当前血糖 ${latest.mmolL} mmol/L 且正快速下降（${observedSlope} mmol/L/h），此时追加大剂量易在快碳吸收前叠出低血糖，建议先观望或暂停基础率`);
    }
    const cutsBasal = (sc.tempBasalPercent !== null && sc.tempBasalPercent < 100) ||
      (sc.tempBasalRateUph !== null && sc.tempBasalRateUph < baseProfile.scheduledBasalUph * 0.9);
    const refMin = baselineMinMean ?? summary.minMean;
    const refHypo = baselinePeakHypo ?? (summary.peakHypoProb ?? 0);
    const highBgUnnecessaryBasalCut = cutsBasal && latest.mmolL > targetHigh &&
      refMin !== null && refMin >= 5.5 && refHypo < 0.12;
    if (highBgUnnecessaryBasalCut) {
      warnings.push(`当前血糖仍高于目标上限（${latest.mmolL} > ${targetHigh} mmol/L），且基线最低预测 ${refMin} mmol/L、低糖概率 ${Math.round(refHypo * 100)}%（无强烈低糖信号），高于区间顺势回落期间不应微操下调/暂停基础率`);
      summary.mpcCost = round2(summary.mpcCost + 4.0);
    }

    let verdict = 'safe';
    const severeRapidDropBolus = rapidDropBolusRisk && latest.mmolL <= 6.5 && observedSlope <= -2.5;
    if (summary.peakSevereHypoProb >= 0.10 || summary.peakHypoProb >= 0.25 || (summary.minMean != null && summary.minMean < 3.9) || severeRapidDropBolus) {
      verdict = 'unsafe_hypo';
    } else if (summary.peakHypoProb >= 0.12 || rapidDropBolusRisk) {
      verdict = 'caution_hypo';
    } else if (highBgUnnecessaryBasalCut || (summary.endMean != null && summary.endMean > targetHigh + 1.2)) {
      verdict = 'high_residual';
    }

    if (sc.mealKinetics?.absorptionType === 'high_fat' && sc.bolusU >= 2.0 && sc.extendedBolusU === 0) {
      warnings.push(`高脂高蛋白餐前 1.5h 胃排空慢、2–5h 有 FPU 延迟升糖（约 +${sc.mealKinetics.fpuCarbsG}g 等效碳水），一次性全打常规大剂量易先低后高，可对比双波/延长大剂量方案`);
    }
    if (sc.mealKinetics?.absorptionType === 'fast' && sc.bolusU > 0 && sc.bolusDelayMinutes === 0 && sc.carbsDelayMinutes === 0 && sc.carbsG >= 25) {
      warnings.push('快碳/饮品约 25–45 分钟快速冲顶，常规即时大剂量起效偏慢，可对比提前 10–15 分钟给药（carbsDelayMinutes）方案');
    }
    if (sc.carbsG === 0 && sc.bolusU > 2.0 && effectiveIobU >= 3.0) {
      warnings.push(`当前在效胰岛素已高（约 ${round1(effectiveIobU)}U），纯校正单步建议 ≤2.0U 分步推进，避免叠加延迟低糖`);
      summary.mpcCost = round2(summary.mpcCost + (sc.bolusU - 2.0) * 4.0);
    }

    results.push({
      label: sc.label,
      actionSummary: sc.actionSummary,
      isBaseline: sc.isNoop,
      ...(sc.mealKinetics ? {
        mealKinetics: {
          absorptionType: sc.mealKinetics.absorptionType,
          label: sc.mealKinetics.label,
          peakWindowMin: sc.mealKinetics.spec.peakWindowMin,
          fpuCarbsG: sc.mealKinetics.fpuCarbsG,
        },
      } : {}),
      checkpoints,
      summary,
      verdict,
      warnings,
    });
  }

  for (const r of results) {
    if (baselineEndMean != null && r.summary.endMean != null) {
      r.summary.deltaVsBaselineEnd = round1(r.summary.endMean - baselineEndMean);
    }
  }

  // Rank scenarios: prefer safe (non-hypo) options with lowest MPC cost; never promote unsafe/caution_hypo to recommended
  const cleanPool = results.filter(r => r.verdict !== 'unsafe_hypo' && r.verdict !== 'caution_hypo' && !r.warnings.some(w => w.includes('超过中转站单次上限')));
  const safePool = cleanPool.length ? cleanPool : results.filter(r => r.verdict !== 'unsafe_hypo' && !r.warnings.some(w => w.includes('超过中转站单次上限')));
  const ranked = (safePool.length ? safePool : results).slice().sort((a, b) => a.summary.mpcCost - b.summary.mpcCost);
  const best = ranked[0] ?? results[0];
  if (best && best.verdict !== 'unsafe_hypo' && best.verdict !== 'caution_hypo') best.verdict = 'recommended';

  const bestSummary = best
    ? `对比 ${results.length} 个方案：「${best.label}」90 分钟预计 ${best.summary.at90mMean ?? best.summary.endMean} mmol/L${best.summary.timeToRangeMin != null ? `（约 ${best.summary.timeToRangeMin} 分钟回区间）` : ''}，${horizonMinutes} 分钟预计 ${best.summary.endMean}±${best.summary.endStd}（最低 ${best.summary.minMean}，峰值低糖概率 ${Math.round((best.summary.peakHypoProb ?? 0) * 100)}%），兼顾 90 分钟内向 6.0 收敛与安全。`
    : '已完成试算。';

  return {
    asOf: new Date(now).toISOString(),
    horizonMinutes,
    modelContext: {
      currentBgMmolL: latest.mmolL,
      sampleAgeMinutes,
      targetRangeMmolL: [round1(targetLow), round1(targetHigh)],
      effectiveIsfMmolPerU: round2(baseProfile.isfMmolPerU * params.isfMultiplier),
      effectiveCrGPerU: round1(baseProfile.crGPerU * params.crMultiplier),
      diaHours: params.diaHours ?? baseProfile.diaHours,
      calibratedParams: {
        isfMultiplier: params.isfMultiplier,
        crMultiplier: params.crMultiplier,
        basalDriftMmolPerHour: params.basalDriftMmolPerHour,
        carbAbsorptionMinutes: params.carbAbsorptionMinutes,
        varianceScale: params.varianceScale,
      },
      closedLoopActive,
      profileEstimated: baseProfile.profileEstimated,
    },
    scenarios: results,
    recommendation: best ? {
      label: best.label,
      actionSummary: best.actionSummary,
      at90mMean: best.summary.at90mMean,
      timeToRangeMin: best.summary.timeToRangeMin,
      endMean: best.summary.endMean,
      endStd: best.summary.endStd,
      peakHypoProb: best.summary.peakHypoProb,
      summary: bestSummary,
    } : null,
  };
}

/**
 * Computes a concise calibrated Gaussian forecast summary for direct inclusion in Agent decisionContext.
 */
export function buildGaussianForecastSummary({
  points = [],
  insulin = [],
  basal = [],
  carbs = [],
  customEvents = [],
  profile = null,
  deviceProfile = null,
  predictionModel = null,
  now = Date.now(),
} = {}) {
  const sortedPts = (Array.isArray(points) ? points : [])
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL))
    .slice()
    .sort((a, b) => a.at - b.at);
  const latest = sortedPts.at(-1);
  if (!latest) return null;

  const params = normalizePredictionParams(predictionModel ?? DEFAULT_PREDICTION_PARAMS);
  const curve = computePredictedCurve({
    points: sortedPts,
    insulin,
    basal,
    carbs,
    customEvents,
    profile,
    deviceProfile,
    params,
    windowStartAt: latest.at - 3 * HOUR,
    endAt: latest.at,
    futureMinutes: 60,
    stepMinutes: 5,
  });
  const fPts = curve.futurePoints ?? [];
  if (fPts.length < 2) return null;
  const pick = min => {
    const target = latest.at + min * MINUTE;
    const pt = fPts.reduce((best, r) => !best || Math.abs(r.at - target) < Math.abs(best.at - target) ? r : best, null);
    if (!pt) return null;
    return {
      mean: pt.mmolL,
      std: pt.stdMmolL,
      low68: pt.low68,
      high68: pt.high68,
      pHypo: pt.pHypo,
      pHigh: pt.pHigh,
    };
  };
  const at30m = pick(30);
  const at60m = pick(60);
  const peakHypoProb60m = round3(Math.max(...fPts.slice(1).map(p => p.pHypo ?? 0)));
  const trendCurve = computeTrendForecast({points: sortedPts, endAt: latest.at, futureMinutes: 60, stepMinutes: 5});
  const tr = trendCurve.trendRun;
  const pickTrend = min => {
    const tf = trendCurve.futurePoints ?? [];
    if (tf.length < 2) return null;
    const target = latest.at + min * MINUTE;
    const pt = tf.reduce((best, r) => !best || Math.abs(r.at - target) < Math.abs(best.at - target) ? r : best, null);
    return pt ? pt.mmolL : null;
  };
  return {
    asOf: new Date(now).toISOString(),
    baselineMmolL: latest.mmolL,
    at30m,
    at60m,
    peakHypoProb60m,
    trendForecast: tr ? {
      dir: tr.dir > 0 ? 'rising' : tr.dir < 0 ? 'falling' : 'flat',
      slopePerHr: tr.slopePerHr,
      runMin: tr.runMin,
      runDeltaMmolL: tr.runDelta,
      at30m: pickTrend(30),
      at60m: pickTrend(60),
    } : null,
    calibrated: Boolean(predictionModel?.updatedAt),
    params: {
      isfMultiplier: params.isfMultiplier,
      crMultiplier: params.crMultiplier,
      basalDriftMmolPerHour: params.basalDriftMmolPerHour,
      varianceScale: params.varianceScale,
    },
  };
}
