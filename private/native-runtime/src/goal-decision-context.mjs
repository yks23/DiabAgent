import {
  carbFractionAbsorbedMeal,
  fpuFractionAbsorbed,
  inferMealAbsorptionProfile,
  insulinFractionActed,
} from './glucose-prediction-core.mjs';
import {classifyTubeBreakout, computeTubeConnectedBlock} from './trend-forecast.mjs';
import {evaluateAutonomousBolusBudget, evaluatePumpAvailability} from './goal-workspace-coordination.mjs';
import {mergeCarbSources} from './event-ledger.mjs';

const MINUTE = 60_000;

function toMmolL(value, unit) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const u = String(unit ?? '').trim().toLowerCase();
  if (u === 'mmol/l' || u === 'mmol') return value;
  if (u === 'mg/dl' || u === 'mgdl') return value / 18;
  return value > 35 ? value / 18 : value;
}

function roundStep(value, step = 0.05) {
  return Math.round(value / step) * step;
}

function pickLimit(range, side, fallback) {
  if (!range || !Number.isFinite(range[side])) return fallback;
  const v = toMmolL(range[side], range.unit);
  return Number.isFinite(v) ? v : fallback;
}

function extractIsfMmolPerU(profile) {
  const sens = profile?.values?.sens;
  const raw = sens?.value ?? sens;
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const unit = profile?.units ?? sens?.unit ?? (raw > 12 ? 'mg/dL' : 'mmol/L');
  return toMmolL(raw, unit);
}

function extractTargetMmolL(profile, range) {
  const low = profile?.values?.target_low?.value;
  const high = profile?.values?.target_high?.value;
  const unit = profile?.units;
  const lowM = Number.isFinite(low) ? toMmolL(low, unit) : null;
  const highM = Number.isFinite(high) ? toMmolL(high, unit) : null;
  if (lowM && highM) return Math.round(((lowM + highM) / 2) * 10) / 10;
  if (highM) return Math.round(highM * 10) / 10;
  if (lowM) return Math.round(lowM * 10) / 10;
  const upper = pickLimit(range, 'max', 8.0);
  const lower = pickLimit(range, 'min', 4.0);
  return Math.round(((lower + upper) / 2) * 10) / 10;
}

function computeDenoisedDropAssessment({samples, currentMmolL, lowerLimit, now}) {
  if (currentMmolL === null) {
    return {
      denoisedSlopeMmolPerHour: null, shortSlope15MinMmolPerHour: null, effectiveSlopeMmolPerHour: null,
      noiseResidualMmolL: null, withinNoiseFloor: true,
      projected15MinMmolL: null,
      dropSeverity: 'none', hypoRiskLevel: 'none', shouldRecommendEatingCarbs: false,
    };
  }
  const latest = samples.at(-1);
  const latestAt = latest?.at ?? now;
  const win35 = samples.filter(s => latestAt - s.at <= 35 * MINUTE && s.at <= latestAt);
  const win15 = samples.filter(s => latestAt - s.at <= 17 * MINUTE && s.at <= latestAt);

  function olsSlope(pts) {
    if (pts.length < 2) return {slope: null, residual: null};
    const t0 = pts[0].at;
    const xs = pts.map(p => (p.at - t0) / (60 * MINUTE)); // hours
    const ys = pts.map(p => p.mmolL);
    const spanH = xs.at(-1) - xs[0];
    if (spanH < 8 / 60) return {slope: null, residual: null};
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) {
      num += (xs[i] - mx) * (ys[i] - my);
      den += (xs[i] - mx) ** 2;
    }
    if (den <= 1e-9) return {slope: null, residual: null};
    const slope = num / den;
    const intercept = my - slope * mx;
    const mse = xs.reduce((acc, x, i) => acc + (ys[i] - (intercept + slope * x)) ** 2, 0) / xs.length;
    return {slope, residual: Math.sqrt(mse)};
  }

  const reg35 = olsSlope(win35);
  const reg15 = olsSlope(win15);
  const denoisedSlope = reg35.slope;
  const shortSlope = reg15.slope;
  // Blend 35m denoised trend with 15m slope so inflection/flattening reacts promptly without single-point noise.
  let effectiveSlope = denoisedSlope;
  if (denoisedSlope !== null && shortSlope !== null) {
    // If 15m slope flipped flat/up while 35m was falling, weight 15m more so flattening is respected.
    effectiveSlope = (denoisedSlope < -0.6 && shortSlope > -0.3)
      ? 0.35 * denoisedSlope + 0.65 * shortSlope
      : 0.6 * denoisedSlope + 0.4 * shortSlope;
  } else if (shortSlope !== null) {
    effectiveSlope = shortSlope;
  }

  const round2 = v => v === null ? null : Math.round(v * 100) / 100;
  const round1 = v => v === null ? null : Math.round(v * 10) / 10;

  const withinNoiseFloor = effectiveSlope === null || Math.abs(effectiveSlope) < 0.6;
  // Simple short-range linear extrapolation (15 min only; slope capped at ±6 mmol/L/h).
  const effectiveForProj = withinNoiseFloor ? 0 : Math.max(-6.0, Math.min(6.0, effectiveSlope));
  const projected15MinMmolL = round1(Math.max(1.0, currentMmolL + effectiveForProj * 0.25));

  const lowThresh = Math.max(3.9, lowerLimit);

  let dropSeverity = 'none';
  if (effectiveSlope !== null && effectiveSlope <= -3.6) dropSeverity = 'rapid';
  else if (effectiveSlope !== null && effectiveSlope <= -1.8) dropSeverity = 'moderate';
  else if (effectiveSlope !== null && effectiveSlope <= -0.6) dropSeverity = 'mild';

  let hypoRiskLevel = 'none';
  if (
    currentMmolL < lowThresh ||
    (currentMmolL < 4.6 && dropSeverity === 'rapid') ||
    (currentMmolL < 4.8 && projected15MinMmolL !== null && projected15MinMmolL < 3.9)
  ) {
    hypoRiskLevel = 'act_now';
  } else if (
    currentMmolL < 5.5 && (
      dropSeverity === 'moderate' || dropSeverity === 'rapid' ||
      (projected15MinMmolL !== null && projected15MinMmolL < 4.4)
    )
  ) {
    hypoRiskLevel = 'prepare';
  } else if (
    currentMmolL < 6.5 && (
      dropSeverity === 'rapid' ||
      (projected15MinMmolL !== null && projected15MinMmolL < 4.8)
    )
  ) {
    hypoRiskLevel = 'watch';
  }

  const shouldRecommendEatingCarbs = hypoRiskLevel === 'act_now';
  return {
    denoisedSlopeMmolPerHour: round2(denoisedSlope),
    shortSlope15MinMmolPerHour: round2(shortSlope),
    effectiveSlopeMmolPerHour: round2(effectiveSlope),
    noiseResidualMmolL: round2(reg35.residual),
    withinNoiseFloor,
    projected15MinMmolL,
    dropSeverity,
    hypoRiskLevel,
    shouldRecommendEatingCarbs,
  };
}

function computeSensorIntegrity({samples, noiseResidualMmolL, now}) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const latestAt = samples.at(-1)?.at ?? now;
  const recent = samples.filter(s => latestAt - s.at <= 45 * MINUTE && s.at <= latestAt);
  if (recent.length < 2) return null;
  const r1 = v => Math.round(v * 10) / 10;
  let minRecent = Infinity;
  let max5MinStep = 0;
  let whipsawCount = 0;
  let prevDelta = null;
  for (let i = 0; i < recent.length; i++) {
    const v = recent[i].mmolL;
    if (v < minRecent) minRecent = v;
    if (i > 0) {
      const dtMin = (recent[i].at - recent[i - 1].at) / MINUTE;
      const d = v - recent[i - 1].mmolL;
      if (dtMin >= 2 && dtMin <= 12) {
        const step5 = Math.abs(d) * (5 / Math.max(dtMin, 4));
        if (step5 > max5MinStep) max5MinStep = step5;
        if (prevDelta !== null && Math.abs(prevDelta) >= 1.2 && Math.abs(d) >= 1.2 && prevDelta * d < 0) {
          whipsawCount += 1;
        }
        prevDelta = d;
      } else {
        prevDelta = null;
      }
    }
  }
  const reasons = [];
  if (minRecent < 1.8) reasons.push('physically_implausible_low');
  if (max5MinStep >= 2.5) reasons.push('extreme_single_step_jump');
  if ((whipsawCount >= 1 && max5MinStep >= 1.6) || (Number.isFinite(noiseResidualMmolL) && noiseResidualMmolL >= 0.85 && max5MinStep >= 1.4)) {
    reasons.push('wild_sensor_oscillation');
  }
  if (!reasons.length) return null;
  return {
    reliable: false,
    reasons,
    minRecentMmolL: r1(minRecent),
    max5MinStepMmolL: r1(max5MinStep),
    ...(Number.isFinite(noiseResidualMmolL) ? {noiseResidualMmolL} : {}),
    guidance: 'CGM 近 45 分钟出现物理异常低值或剧烈矛盾跳变，疑似传感器压迫/失效。请立即提醒指血复测确认，严禁据此自主补针或来回切换基础率；若未停泵且持续报低，最多保护性暂停一次后静候指血核实。',
  };
}

function computeHypoProtection({
  overview, currentMmolL, slopeMmolPerHour, scheduledBasalUph, currentBasalUph,
  dropAssessment, absorptionGuard, recentWorkspaceActions = [], now,
}) {
  const pi = overview?._patientInteraction ?? null;
  let localHour = new Date(now + 8 * 3_600_000).getUTCHours();
  try {
    const h = Number(new Intl.DateTimeFormat('en-GB', {timeZone: pi?.timeZone || 'Asia/Shanghai', hour: '2-digit', hour12: false}).format(new Date(now)));
    if (Number.isFinite(h)) localHour = h % 24;
  } catch {}
  const lowRateCap = scheduledBasalUph > 0 ? scheduledBasalUph * 0.55 : 0.25;
  const recentTbrs = [
    ...(Array.isArray(overview?.reportedInsulinHistory?.temporaryBasals) ? overview.reportedInsulinHistory.temporaryBasals : []).map(b => ({
      at: b.at, duration: Number(b.duration) || 0, pct: b.percent != null ? Number(b.percent) : NaN, rate: b.rateUph != null ? Number(b.rateUph) : NaN,
    })),
    ...(Array.isArray(recentWorkspaceActions) ? recentWorkspaceActions : [])
      .filter(a => ['aaps_temp_basal_percent', 'aaps_temp_basal_absolute', 'aaps_cancel_temp_basal'].includes(a?.tool) && !['failed', 'rejected'].includes(a.status))
      .map(a => ({
        at: a.at, duration: a.tool === 'aaps_cancel_temp_basal' ? 0 : (Number(a.parameters?.durationMinutes) || 0),
        pct: a.tool === 'aaps_temp_basal_percent' ? Number(a.parameters?.percent) : NaN,
        rate: a.tool === 'aaps_temp_basal_absolute' ? Number(a.parameters?.rateUph) : NaN, cancel: a.tool === 'aaps_cancel_temp_basal',
      })),
  ].filter(b => Number.isFinite(b.at) && b.at <= now + 2 * MINUTE).sort((a, b) => b.at - a.at);
  const latestTbr = recentTbrs[0];
  const basalAlreadyReduced = (scheduledBasalUph > 0 && currentBasalUph !== null && currentBasalUph <= lowRateCap) ||
    Boolean(latestTbr && !latestTbr.cancel && latestTbr.duration > 0 && latestTbr.at + latestTbr.duration * MINUTE > now + 5 * MINUTE &&
      ((Number.isFinite(latestTbr.pct) && latestTbr.pct <= 50) || (Number.isFinite(latestTbr.rate) && latestTbr.rate <= lowRateCap)));

  const lastHumanAt = Number.isFinite(pi?.lastHumanMessageAt) ? pi.lastHumanMessageAt : null;
  const silentMinutes = lastHumanAt !== null && lastHumanAt <= now ? Math.round((now - lastHumanAt) / MINUTE) : null;
  const likelyAsleep = (localHour >= 22 || localHour < 7) && (silentMinutes === null || silentMinutes >= 20);
  const warnCandidates = [pi?.lastEatAdviceAt, !pi?.lastHypoAlarmAcked ? pi?.lastHypoAlarmAt : null]
    .filter(t => Number.isFinite(t) && now - t >= 5 * MINUTE && now - t <= 90 * MINUTE);
  const lastHypoWarningAt = warnCandidates.length ? Math.max(...warnCandidates) : null;
  const carbTs = absorptionGuard?.carbEventTimestamps;
  const lastCarbAt = Array.isArray(carbTs) && carbTs.length ? Math.max(...carbTs) : null;
  const unrespondedHypoWarning = lastHypoWarningAt !== null &&
    (lastHumanAt === null || lastHumanAt < lastHypoWarningAt) && (lastCarbAt === null || lastCarbAt < lastHypoWarningAt);
  const unrespondedWarningMinutesAgo = unrespondedHypoWarning ? Math.round((now - lastHypoWarningAt) / MINUTE) : null;
  const effSlope = dropAssessment?.effectiveSlopeMmolPerHour ?? slopeMmolPerHour;
  const relevant = currentMmolL !== null && (
    dropAssessment.hypoRiskLevel !== 'none' ||
    unrespondedHypoWarning ||
    (likelyAsleep && currentMmolL < 4.8 && effSlope !== null && effSlope <= -0.3)
  );
  return {
    relevant,
    patientUnresponsive: unrespondedHypoWarning || likelyAsleep,
    unrespondedHypoWarning,
    ...(unrespondedWarningMinutesAgo !== null ? {unrespondedWarningMinutesAgo} : {}),
    likelyAsleep,
    ...(silentMinutes !== null ? {minutesSinceLastHumanReply: silentMinutes} : {}),
    basalAlreadyReduced,
  };
}

function collectRecentBoluses({
  overview,
  recentCmds = [],
  recentWorkspaceActions = [],
  failedOrExpiredOpIds = new Set(),
  maxAgeMin = 300,
  minInsulinU = 0.05,
  now = Date.now(),
}) {
  const simCtx = overview?._simulationContext ?? null;
  const boluses = [];
  // Nightscout physical pump boluses can land 2–7 min after agent/relay submission (infusion + upload lag).
  // Use 3m dedup within same source and 10m cross-source dedup between Nightscout & workspace/command logs.
  const addBolus = (at, insulinU, source) => {
    const u = Number(insulinU);
    if (!Number.isFinite(at) || at > now + 2 * MINUTE || now - at > maxAgeMin * MINUTE || !Number.isFinite(u) || u < minInsulinU) return;
    const dup = boluses.some(b => {
      const winMin = b.source === source ? 3 : 10;
      return Math.abs(b.at - at) <= winMin * MINUTE && Math.abs(b.insulinU - u) <= Math.max(0.1, u * 0.15);
    });
    if (!dup) boluses.push({at, insulinU: u, source});
  };
  for (const b of Array.isArray(simCtx?.insulin) ? simCtx.insulin : []) addBolus(b.at, b.insulinU ?? b.insulin, 'ns');
  for (const b of Array.isArray(overview?.reportedInsulinHistory?.boluses) ? overview.reportedInsulinHistory.boluses : []) addBolus(b.at, b.insulinU ?? b.insulin, 'ns');
  for (const a of Array.isArray(recentWorkspaceActions) ? recentWorkspaceActions : []) {
    if ((a?.tool === 'aaps_bolus' || a?.tool === 'aaps_extended_bolus') &&
        ['succeeded', 'pending', 'accepted', 'queued', 'unverified'].includes(a.status) &&
        !(a.operationId && failedOrExpiredOpIds.has(a.operationId))) {
      addBolus(a.at, a.parameters?.insulinU, 'action');
    }
  }
  for (const cmd of recentCmds) {
    if (/bolus/i.test(String(cmd?.tool ?? cmd?.cmd ?? cmd?.command ?? '')) && ['succeeded', 'pending', 'accepted'].includes(cmd?.status)) {
      const t = Number.isFinite(cmd?.at) ? cmd.at : Date.parse(cmd?.createdAt || cmd?.completedAt || '');
      addBolus(t, cmd?.parameters?.insulinU ?? cmd?.amountU ?? cmd?.value, 'cmd');
    }
  }
  boluses.sort((a, b) => b.at - a.at);
  return boluses;
}

function computeEstimatedIobFromHistory({
  overview,
  recentCmds = [],
  recentWorkspaceActions = [],
  failedOrExpiredOpIds = new Set(),
  diaHours = 5,
  now = Date.now(),
}) {
  const diaMin = Math.max(180, Math.min(480, Math.round((Number.isFinite(diaHours) && diaHours > 0 ? diaHours : 5) * 60)));
  const boluses = collectRecentBoluses({overview, recentCmds, recentWorkspaceActions, failedOrExpiredOpIds, maxAgeMin: diaMin, minInsulinU: 0.05, now});
  if (!boluses.length) return null;
  let total = 0;
  for (const b of boluses) {
    const ageMin = Math.max(0, (now - b.at) / MINUTE);
    total += b.insulinU * Math.max(0, 1 - insulinFractionActed(ageMin, 65, diaMin));
  }
  return Math.round(total * 100) / 100;
}

function computeAbsorptionGuard({
  overview,
  recentCmds = [],
  recentWorkspaceActions = [],
  failedOrExpiredOpIds = new Set(),
  deviceStatusStale = false,
  currentMmolL,
  isMeaningfulDrop,
  now,
}) {
  const simCtx = overview?._simulationContext ?? null;
  const cmdCarbs = recentCmds
    .filter(cmd => cmd?.status === 'succeeded' && /record_carbs|carb/i.test(String(cmd?.tool ?? cmd?.cmd ?? '')))
    .map(cmd => ({
      at: Number.isFinite(cmd?.at) ? cmd.at : Date.parse(cmd?.createdAt || cmd?.completedAt || ''),
      carbsG: cmd?.parameters?.carbsG ?? cmd?.value ?? 20,
    }));
  const mealCarbs = mergeCarbSources(
    Array.isArray(simCtx?.carbs) ? simCtx.carbs : [],
    [...(Array.isArray(overview?.mealHistory) ? overview.mealHistory : []), ...cmdCarbs],
    {cutoffMs: now - 300 * MINUTE, maxAtMs: now + 2 * MINUTE},
  );

  let estimatedCarbCobG = 0;
  let estimatedFpuCarbsG = 0;
  let minutesSinceLastCarb = null;
  let activeMealWindowMin = 90;
  let latestMealType = null;
  for (const c of mealCarbs) {
    const ageMin = Math.max(0, (now - c.at) / MINUTE);
    const prof = inferMealAbsorptionProfile(c);
    const remCarb = c.carbsG * (1 - carbFractionAbsorbedMeal(ageMin, 180, c.carbsG, {absorptionType: prof.absorptionType}));
    const remFpu = prof.fpuCarbsG > 0 ? prof.fpuCarbsG * (1 - fpuFractionAbsorbed(ageMin)) : 0;
    estimatedCarbCobG += Math.max(0, remCarb);
    estimatedFpuCarbsG += Math.max(0, remFpu);
    if (minutesSinceLastCarb === null || ageMin < minutesSinceLastCarb) {
      minutesSinceLastCarb = Math.round(ageMin);
      latestMealType = prof.absorptionType;
      activeMealWindowMin = prof.absorptionType === 'fast' ? 60 : prof.absorptionType === 'high_fat' ? 150 : 90;
    }
  }
  const ds = overview?.deviceStatus?.data ?? {};
  const loopCob = Number(overview?.loopUpload?.enacted?.COB ?? overview?.loopUpload?.suggested?.COB);
  const reportedCobG = Math.max(
    (!deviceStatusStale && Number.isFinite(Number(ds.cob))) ? Number(ds.cob) : 0,
    Number.isFinite(loopCob) ? loopCob : 0,
  );
  // Keep pure carbohydrate COB separate from delayed fat/protein FPU equivalents so the agent
  // never reports inflated carb totals (e.g. reporting 148g carbs when only 90g carbs were eaten).
  const activeCobG = Math.round(Math.max(estimatedCarbCobG, reportedCobG) * 10) / 10;
  const activeFpuCarbsG = Math.round(estimatedFpuCarbsG * 10) / 10;
  const mealAbsorbing = activeCobG >= 10 || activeFpuCarbsG >= 12 || (minutesSinceLastCarb !== null && minutesSinceLastCarb <= activeMealWindowMin);

  // Collect all recent real/submitted boluses (manual + agent) over last 75 min to enforce pre-peak wait
  const recentBoluses = collectRecentBoluses({
    overview, recentCmds, recentWorkspaceActions, failedOrExpiredOpIds, maxAgeMin: 75, minInsulinU: 0.2, now,
  });

  const lastBolus = recentBoluses[0] ?? null;
  const minutesSinceLastBolus = lastBolus ? Math.max(0, Math.round((now - lastBolus.at) / MINUTE)) : null;
  const lastBolusU = lastBolus ? Math.round(lastBolus.insulinU * 100) / 100 : 0;
  const lastBolusActedPct = lastBolus
    ? Math.round(insulinFractionActed(minutesSinceLastBolus, 65, 300) * 100)
    : null;
  const bolusLast60mU = Math.round(
    recentBoluses.filter(b => now - b.at <= 60 * MINUTE).reduce((s, b) => s + b.insulinU, 0) * 100,
  ) / 100;

  // Slimmed guard: only enforce a 20-min post-bolus anti-double-shot window;
  // keep mealAbsorbing as factual telemetry so timely corrections are not locked out for 90-150 min.
  const recentBolusGuardMin = 20;
  const insulinPrePeak = lastBolusU >= 0.35 && minutesSinceLastBolus !== null && minutesSinceLastBolus < recentBolusGuardMin;

  const waitForInsulinMin = insulinPrePeak ? Math.max(5, recentBolusGuardMin - minutesSinceLastBolus) : 0;
  const recommendedWaitMinutes = waitForInsulinMin;

  const active = insulinPrePeak;
  // Bypass even the 20-min guard on genuine severe hyperglycemia (>=13.5 and not falling)
  const emergencyOverride = Boolean(currentMmolL !== null && currentMmolL >= 13.5 && !isMeaningfulDrop);
  const shouldWait = active && !emergencyOverride;

  const reasons = [];
  if (insulinPrePeak) {
    reasons.push(`刚注入大剂量 ${minutesSinceLastBolus} 分钟（${lastBolusU}U，已发挥约 ${lastBolusActedPct}%），先等满 20 分钟防重发叠针`);
  }
  const reason = shouldWait
    ? `${reasons.join('；')}；建议约 ${recommendedWaitMinutes} 分钟后复查（仅患者明确要求时执行）。`
    : (active && emergencyOverride
      ? `${reasons.join('；')}，但当前血糖已达 ${currentMmolL} mmol/L 且未回落，允许在 1 小时 5 mmol/L 额度内谨慎干预。`
      : null);

  return {
    active,
    shouldWait,
    emergencyOverride,
    mealAbsorbing,
    activeCobG,
    ...(activeFpuCarbsG > 0 ? {activeFpuCarbsG} : {}),
    minutesSinceLastCarb,
    latestMealType,
    insulinPrePeak,
    minutesSinceLastBolus,
    lastBolusU,
    lastBolusActedPct,
    bolusLast60mU,
    recommendedWaitMinutes,
    reason,
    carbEventTimestamps: mealCarbs.map(c => c.at),
  };
}

export function buildDecisionContext(overview, now = Date.now(), deviceBehavior = null, forecastHistory = null, gaussianForecast = null, wakeLearning = null, recentWorkspaceActions = null) {
  const gh = overview?.glucoseHistory;
  const ds = overview?.deviceStatus?.data ?? {};
  const profile = overview?.profile?.status === 'unavailable' ? null : overview?.profile;
  const samples = Array.isArray(gh?.samples) ? gh.samples.filter(s => Number.isFinite(s?.at) && Number.isFinite(s?.mmolL)) : [];
  const latest = samples.at(-1) ?? gh?.latest ?? null;
  const currentMmolL = Number.isFinite(latest?.mmolL) ? Math.round(latest.mmolL * 10) / 10 : null;
  const sampleAgeMinutes = Number.isFinite(latest?.at) ? Math.max(0, Math.round((now - latest.at) / MINUTE)) : null;

  const lowerLimit = pickLimit(gh?.monitoredRange, 'min', 4.0);
  const upperLimit = pickLimit(gh?.monitoredRange, 'max', 8.0);

  // Compute 30-minute delta and hourly slope
  let trendDelta30MinMmolL = null;
  let slopeMmolPerHour = null;
  if (samples.length >= 2 && Number.isFinite(latest?.at)) {
    const targetAt = latest.at - 30 * MINUTE;
    let ref = samples[0];
    let bestDiff = Math.abs(ref.at - targetAt);
    for (const s of samples) {
      if (s.at >= latest.at - 5 * MINUTE) continue;
      const diff = Math.abs(s.at - targetAt);
      if (diff < bestDiff) { bestDiff = diff; ref = s; }
    }
    const dtMin = (latest.at - ref.at) / MINUTE;
    if (dtMin >= 8 && dtMin <= 65) {
      const delta = latest.mmolL - ref.mmolL;
      trendDelta30MinMmolL = Math.round((delta * (30 / dtMin)) * 100) / 100;
      slopeMmolPerHour = Math.round((delta * (60 / dtMin)) * 100) / 100;
    }
  }

  let trendCategory = 'unknown';
  if (trendDelta30MinMmolL !== null) {
    if (trendDelta30MinMmolL >= 1.5) trendCategory = 'rising_fast';
    else if (trendDelta30MinMmolL >= 0.4) trendCategory = 'rising';
    else if (trendDelta30MinMmolL <= -1.5) trendCategory = 'falling_fast';
    else if (trendDelta30MinMmolL <= -0.8) trendCategory = 'falling';
    else if (trendDelta30MinMmolL <= -0.35) trendCategory = 'falling_slow';
    else trendCategory = 'flat';
  }
  const dropAssessment = computeDenoisedDropAssessment({
    samples, currentMmolL, lowerLimit, now,
  });
  const sensorIntegrity = computeSensorIntegrity({
    samples, noiseResidualMmolL: dropAssessment.noiseResidualMmolL, now,
  });
  const sensorUnreliable = sensorIntegrity?.reliable === false;
  const recentPostPeakDrop =
    dropAssessment.shortSlope15MinMmolPerHour !== null &&
    dropAssessment.shortSlope15MinMmolPerHour <= -1.8 &&
    dropAssessment.effectiveSlopeMmolPerHour !== null &&
    dropAssessment.effectiveSlopeMmolPerHour <= -0.9;
  const isMeaningfulDrop = (trendDelta30MinMmolL !== null && trendDelta30MinMmolL <= -0.8) || recentPostPeakDrop;
  if (recentPostPeakDrop && !trendCategory.startsWith('falling')) {
    trendCategory = dropAssessment.shortSlope15MinMmolPerHour <= -3.0 ? 'falling_fast' : 'falling';
  }

  const excursion = gh?.currentExcursion;
  const excursionSide = excursion?.side ?? null;
  const excursionMinutes = Number.isFinite(excursion?.observedMinutes) ? Math.round(excursion.observedMinutes) : 0;

  const dsStatus = overview?.deviceStatus ?? null;
  const dsUploadMs = Date.parse(ds.statusUploadAt || ds.last_seen || '');
  const dsAgeMin = Number.isFinite(dsUploadMs) ? Math.max(0, (now - dsUploadMs) / MINUTE) : null;
  const deviceStatusStale = Boolean(
    dsStatus?.connection === 'offline' ||
    ds.offline === true ||
    (dsAgeMin !== null && dsAgeMin > 20) ||
    (dsAgeMin === null && dsStatus?.heartbeatFreshness === 'stale' && dsStatus?.uploadFreshness === 'stale'),
  );
  const loopMode = typeof (ds.loop_mode ?? ds.loopMode) === 'string' ? String(ds.loop_mode ?? ds.loopMode).toLowerCase() : null;
  const autoInfusionEnabled = deviceBehavior ? Boolean(deviceBehavior.autoInfusionEnabled) : (loopMode === 'closed' || loopMode === 'enacted' || loopMode === 'auto');
  const loopDisabled = deviceBehavior ? !deviceBehavior.autoInfusionEnabled : (loopMode === 'disabled' || loopMode === 'open' || loopMode === 'off');
  const bolusStep = Number.isFinite(deviceBehavior?.bolusStepU) && deviceBehavior.bolusStepU > 0 ? deviceBehavior.bolusStepU : 0.05;
  const scheduledBasalUph = Number.isFinite(profile?.values?.basal?.value) ? Number(profile.values.basal.value) : null;
  const currentBasalUph = Number.isFinite(ds.currentBasalUph) ? Number(ds.currentBasalUph)
    : Number.isFinite(ds.current_basal) ? Number(ds.current_basal) : null;

  const isfMmolPerU = extractIsfMmolPerU(profile);
  const targetMmolL = extractTargetMmolL(profile, gh?.monitoredRange);
  const highThreshold = Math.round(Math.max(Math.min(upperLimit, 8.0), targetMmolL + 2.0, 7.8) * 10) / 10;
  const recent30m = latest && Number.isFinite(latest.at)
    ? samples.filter(s => latest.at - s.at <= 35 * MINUTE && s.at <= latest.at)
    : [];
  const sustainedAboveHighBySamples = recent30m.length >= 2 &&
    (latest.at - recent30m[0].at) >= 20 * MINUTE &&
    recent30m.every(s => s.mmolL >= highThreshold - 0.2);
  const highPlateau = currentMmolL !== null && currentMmolL > highThreshold && !isMeaningfulDrop &&
    ((excursionSide === 'above' && excursionMinutes >= 30) || sustainedAboveHighBySamples);

  const limits = ds.safety_limits ?? ds.safetyLimits ?? null;
  const maxSingleBolus = Number.isFinite(Number(limits?.max_single_bolus)) ? Number(limits.max_single_bolus) : null;
  const safeBolusHeadroomU = maxSingleBolus !== null ? Math.round(roundStep(maxSingleBolus, bolusStep) * 100) / 100 : null;
  const deviceSafetyLimits = limits ? {
    ...(maxSingleBolus !== null ? {maxSingleBolusU: maxSingleBolus} : {}),
    ...(Number.isFinite(Number(limits.max_daily_bolus)) ? {maxDailyBolusU: Number(limits.max_daily_bolus)} : {}),
    ...(Number.isFinite(Number(limits.min_bg_for_bolus)) ? {minBgForBolusMmolL: Math.round((Number(limits.min_bg_for_bolus) / 18) * 10) / 10} : {}),
    ...(Number.isFinite(Number(limits.bolus_cooldown_minutes)) ? {bolusCooldownMinutes: Number(limits.bolus_cooldown_minutes)} : {}),
  } : null;

  const recentCmds = Array.isArray(overview?.recentDeviceCommands?.items)
    ? overview.recentDeviceCommands.items
    : (Array.isArray(overview?.recentDeviceCommands?.commands) ? overview.recentDeviceCommands.commands : []);
  const isExpiredCmd = c => c?.failureReason === 'expired_before_device_pickup' ||
    c?.code === 'expired_before_device_pickup' ||
    /过期|expired/i.test(String(c?.failureDetail ?? c?.reason ?? c?.error ?? ''));
  const recentExpiredCommands = recentCmds.filter(isExpiredCmd).length;
  const recentPumpRejectedCommands = recentCmds.filter(c => c?.status === 'failed' && !isExpiredCmd(c)).length;
  const recentSucceededBolusCount = recentCmds.filter(c => c?.status === 'succeeded' && /bolus/i.test(String(c?.command ?? c?.tool ?? c?.cmd ?? ''))).length;
  const pendingCommandIds = recentCmds.filter(c => (c?.status === 'pending' || c?.status === 'unverified') && c?.operationId).map(c => c.operationId).slice(0, 5);

  const failedOrExpiredOpIds = new Set(
    recentCmds
      .filter(c => c?.operationId && (c?.status === 'failed' || isExpiredCmd(c)))
      .map(c => c.operationId),
  );
  const autonomousBolusBudget = evaluateAutonomousBolusBudget({
    recentActions: Array.isArray(recentWorkspaceActions) ? recentWorkspaceActions : [],
    isfMmolPerU,
    bolusStepU: bolusStep,
    now,
    expiredOperationIds: failedOrExpiredOpIds,
  });

  const absorptionGuard = computeAbsorptionGuard({
    overview,
    recentCmds,
    recentWorkspaceActions: Array.isArray(recentWorkspaceActions) ? recentWorkspaceActions : [],
    failedOrExpiredOpIds,
    deviceStatusStale,
    currentMmolL,
    isMeaningfulDrop,
    now,
  });

  const liveDsIob = (!deviceStatusStale && Number.isFinite(ds.iob)) ? ds.iob : null;
  const loopIob = Number.isFinite(overview?.loopUpload?.iob?.total) ? overview.loopUpload.iob.total : null;
  const needHistoryIob = (liveDsIob === null && loopIob === null) || (liveDsIob === 0 && loopIob === null);
  const estimatedHistoryIob = needHistoryIob
    ? computeEstimatedIobFromHistory({
      overview,
      recentCmds,
      recentWorkspaceActions: Array.isArray(recentWorkspaceActions) ? recentWorkspaceActions : [],
      failedOrExpiredOpIds,
      diaHours: profile?.diaHours ?? 5,
      now,
    })
    : null;
  const overrideZeroRelayIob = liveDsIob === 0 && estimatedHistoryIob !== null && estimatedHistoryIob >= 0.8;
  const iobEstimatedFromHistory = ((liveDsIob === null && loopIob === null && estimatedHistoryIob !== null) || overrideZeroRelayIob);
  const rawIob = overrideZeroRelayIob
    ? estimatedHistoryIob
    : (liveDsIob ?? loopIob ?? estimatedHistoryIob ?? (Number.isFinite(ds.iob) ? ds.iob : null));
  const iobU = Number.isFinite(rawIob) ? Math.round(rawIob * 100) / 100 : null;

  const crRaw = Number(profile?.values?.carbratio?.value);
  const crGPerU = Number.isFinite(crRaw) && crRaw > 0 ? crRaw : null;
  const cobInsulinEquivU = (absorptionGuard.activeCobG > 0 && crGPerU !== null) ? (absorptionGuard.activeCobG / crGPerU) : 0;
  let netCorrectionU = null;
  let insulinAccounting = null;
  if (currentMmolL !== null && isfMmolPerU && isfMmolPerU > 0) {
    const excess = Math.max(0, currentMmolL - targetMmolL);
    const gross = excess / isfMmolPerU;
    const net = Math.max(0, gross + cobInsulinEquivU - (iobU ?? 0));
    netCorrectionU = Math.round(roundStep(net, bolusStep) * 100) / 100;
    insulinAccounting = {
      excessBgU: Math.round(gross * 100) / 100,
      activeCobU: Math.round(cobInsulinEquivU * 100) / 100,
      activeIobU: iobU ?? 0,
      netDeficitU: netCorrectionU,
    };
  }

  const maxBolusCeilingU = [
    safeBolusHeadroomU,
    Array.isArray(recentWorkspaceActions) ? autonomousBolusBudget.remainingUnits : null,
  ].filter(v => Number.isFinite(v)).reduce((a, b) => Math.min(a, b), Infinity);

  const proactiveTarget = Math.round(Math.min(Math.max(targetMmolL, 6.0), Math.max(lowerLimit + 2.0, 6.0)) * 10) / 10;
  // 90-minute convergence-to-6.0 urgency evaluated purely from current BG & observed slope (no long-range forecast).
  const requiredDropPerHrFor90m = currentMmolL !== null && currentMmolL > highThreshold && currentMmolL > proactiveTarget
    ? Math.round(((proactiveTarget - currentMmolL) / 1.5) * 10) / 10
    : null;
  const steepDrop = (slopeMmolPerHour !== null && slopeMmolPerHour <= -2.5) ||
    (recentPostPeakDrop && dropAssessment.shortSlope15MinMmolPerHour <= -2.5);
  const onTrack90mToTarget = currentMmolL === null || currentMmolL <= highThreshold ||
    steepDrop ||
    (slopeMmolPerHour !== null && requiredDropPerHrFor90m !== null && slopeMmolPerHour <= Math.max(requiredDropPerHrFor90m, -1.8));

  const highIobStepCap = (iobU ?? 0) >= 3.0 ? 2.0 : (iobU ?? 0) >= 2.0 ? 2.25 : Infinity;
  const clampedCorrectionU = (netCorrectionU !== null && currentMmolL !== null && currentMmolL > highThreshold && !isMeaningfulDrop)
    ? Math.round(roundStep(Math.min(netCorrectionU, maxBolusCeilingU, highIobStepCap), bolusStep) * 100) / 100
    : 0;

  const loopUnderDelivering = currentMmolL !== null && currentMmolL > highThreshold && !isMeaningfulDrop &&
    scheduledBasalUph !== null && currentBasalUph !== null && currentBasalUph < scheduledBasalUph * 0.85;

  const correctionBolusIndicated = currentMmolL !== null &&
    currentMmolL > highThreshold &&
    !isMeaningfulDrop &&
    !absorptionGuard.shouldWait &&
    clampedCorrectionU >= 0.25;

  const patchLifecycle = overview?.patchLifecycle ?? null;
  const pumpAvailability = evaluatePumpAvailability({
    pumpStatus: overview?.deviceStatus,
    recentCommands: recentCmds,
    patchLifecycle,
    now,
  });
  const pumpUnavailable = !pumpAvailability.available;

  const hypoProtection = computeHypoProtection({
    overview, currentMmolL, slopeMmolPerHour, scheduledBasalUph, currentBasalUph,
    dropAssessment, absorptionGuard,
    recentWorkspaceActions: Array.isArray(recentWorkspaceActions) ? recentWorkspaceActions : [], now,
  });

  const budgetExhausted = Array.isArray(recentWorkspaceActions) && autonomousBolusBudget.exhausted;
  const effectiveCorrectionBolusIndicated = (sensorUnreliable || pumpUnavailable || absorptionGuard.shouldWait || budgetExhausted)
    ? false
    : correctionBolusIndicated;

  let suggestedActionBias = 'observe';
  if (sensorUnreliable) {
    suggestedActionBias = 'sensor_artifact_verify_fingerstick';
  } else if (dropAssessment.hypoRiskLevel === 'act_now') {
    suggestedActionBias = 'urgent_hypo_alarm';
  } else if (pumpUnavailable) {
    suggestedActionBias = 'advisory_reminder_only';
  } else if (dropAssessment.hypoRiskLevel === 'prepare') {
    suggestedActionBias = autoInfusionEnabled ? 'raise_temp_target_and_watch' : 'suspend_basal_and_watch';
  } else if (recentPumpRejectedCommands >= 2) {
    suggestedActionBias = 'pump_execution_failing_alarm';
  } else if (recentExpiredCommands >= 2) {
    suggestedActionBias = 'check_connection_and_alarm';
  } else if (currentMmolL !== null && currentMmolL >= 13.0 && excursionMinutes >= 90 && recentSucceededBolusCount >= 2 && !isMeaningfulDrop) {
    suggestedActionBias = 'check_infusion_and_alarm';
  } else if (absorptionGuard.shouldWait) {
    suggestedActionBias = 'wait_for_absorption';
  } else if (budgetExhausted && currentMmolL !== null && currentMmolL > highThreshold) {
    suggestedActionBias = 'wait_for_bolus_budget';
  } else if (effectiveCorrectionBolusIndicated && (highPlateau || loopDisabled || trendCategory === 'rising' || trendCategory === 'rising_fast' || currentMmolL >= 9.5)) {
    suggestedActionBias = 'correction_bolus_preferred';
  } else if (loopUnderDelivering && (highPlateau || trendCategory === 'rising' || trendCategory === 'rising_fast')) {
    suggestedActionBias = 'proactive_correction_or_basal';
  }

function buildBreakoutAttribution({
  samples = [],
  overview = null,
  recentCmds = [],
  iobU = null,
  activeCobG = 0,
  pumpUnavailable = false,
  patchLifecycle = null,
  now = Date.now(),
}) {
  const latest = samples.at(-1);
  if (!latest || samples.length < 3) return null;
  const curr = computeTubeConnectedBlock(samples, {endAt: latest.at, eps: 0.30});
  if (!curr.startAt) return null;
  const prev = computeTubeConnectedBlock(samples, {endAt: curr.startAt, eps: 0.30});
  const regimeShift = (prev?.runMin >= 15) ? classifyTubeBreakout(prev, curr) : null;
  if (!regimeShift) return null;

  const cutoff3h = now - 180 * MINUTE;
  const simCtx = overview?._simulationContext ?? null;
  const th = overview?.therapyHistory ?? null;
  const bolusList = [];
  const seenBolusAt = new Set();
  const pushBolus = (at, u) => {
    const num = Number(u);
    if (!Number.isFinite(at) || at < cutoff3h || at > now + 2 * MINUTE || !Number.isFinite(num) || num <= 0) return;
    const bucket = `${Math.round(at / (2 * MINUTE))}:${num.toFixed(1)}`;
    if (seenBolusAt.has(bucket)) return;
    seenBolusAt.add(bucket);
    bolusList.push({at, u: num});
  };
  for (const row of (Array.isArray(th?.insulin) ? th.insulin : [])) {
    pushBolus(row?.at, row?.insulinU ?? row?.insulin);
  }
  for (const cmd of recentCmds) {
    if (cmd?.status === 'succeeded' && /bolus/i.test(String(cmd?.tool ?? cmd?.cmd ?? ''))) {
      pushBolus(Number.isFinite(cmd?.at) ? cmd.at : Date.parse(cmd?.createdAt || cmd?.completedAt || ''), cmd?.parameters?.insulinU ?? cmd?.value);
    }
  }
  const recent3hBolusU = Math.round(bolusList.reduce((s, b) => s + b.u, 0) * 100) / 100;
  const lastBolusAt = bolusList.length ? Math.max(...bolusList.map(b => b.at)) : null;
  const lastBolusMinutesAgo = lastBolusAt !== null ? Math.max(0, Math.round((now - lastBolusAt) / MINUTE)) : null;

  const cmdCarbs = recentCmds
    .filter(cmd => cmd?.status === 'succeeded' && /record_carbs|carb/i.test(String(cmd?.tool ?? cmd?.cmd ?? '')))
    .map(cmd => ({
      at: Number.isFinite(cmd?.at) ? cmd.at : Date.parse(cmd?.createdAt || cmd?.completedAt || ''),
      carbsG: cmd?.parameters?.carbsG ?? cmd?.value ?? 20,
    }));
  const mergedCarbs = mergeCarbSources(
    Array.isArray(simCtx?.carbs) ? simCtx.carbs : [],
    [...(Array.isArray(overview?.mealHistory) ? overview.mealHistory : []), ...cmdCarbs],
    {cutoffMs: cutoff3h, maxAtMs: now + 2 * MINUTE},
  );
  const recent3hCarbsG = Math.round(mergedCarbs.reduce((s, c) => s + (Number(c.carbsG) || 0), 0));
  const lastMealAt = mergedCarbs.length ? Math.max(...mergedCarbs.map(c => c.at)) : null;
  const lastMealMinutesAgo = lastMealAt !== null ? Math.max(0, Math.round((now - lastMealAt) / MINUTE)) : null;
  const recent3hMeals = mergedCarbs.slice(-2).map(c => `${c.food || '碳水'}${Math.round(c.carbsG)}g`).filter(Boolean);

  const isUpward = regimeShift === 'breakout_surge' || regimeShift === 'reversal_up';
  const attributionHint = isUpward
    ? ((recent3hCarbsG >= 8 || activeCobG >= 8) ? 'likely_logged_meal_absorption'
      : (pumpUnavailable || patchLifecycle?.status === 'expired') ? 'likely_pump_or_patch_delivery_gap'
        : 'unexplained_upward_breakout')
    : (((iobU ?? 0) >= 0.8 || recent3hBolusU >= 0.8) ? 'likely_active_insulin_effect' : 'unexplained_downward_breakout');

  return {
    regimeShift,
    prevBlock: {runMin: prev.runMin, slopePerHr: prev.slopePerHr},
    currBlock: {runMin: curr.runMin, slopePerHr: curr.slopePerHr, runDeltaMmolL: curr.runDelta},
    deltaSlopePerHr: Math.round((curr.slopePerHr - prev.slopePerHr) * 10) / 10,
    recent3hBolusU, lastBolusMinutesAgo, recent3hCarbsG, lastMealMinutesAgo, recent3hMeals,
    attributionHint,
  };
}

  const pumpDeliveryAlert = pumpUnavailable
    ? pumpAvailability.advisoryGuidance
    : (patchLifecycle?.status === 'expiring_soon' ? patchLifecycle.warning : null);

  const breakoutAttribution = buildBreakoutAttribution({
    samples, overview, recentCmds, iobU, activeCobG: absorptionGuard.activeCobG, pumpUnavailable, patchLifecycle, now,
  });

  return {
    currentMmolL,
    sampleAgeMinutes,
    targetMmolL,
    aimMmolL: proactiveTarget,
    targetConvergenceWindowMin: 90,
    onTrack90mToTarget,
    ...(requiredDropPerHrFor90m !== null ? {requiredDropPerHrFor90m} : {}),
    highActionThresholdMmolL: highThreshold,
    monitoredBounds: {min: lowerLimit, max: upperLimit},
    trendDelta30MinMmolL,
    slopeMmolPerHour,
    trendCategory,
    isMeaningfulDrop,
    excursionSide,
    excursionMinutes,
    highPlateau,
    iobU,
    ...(iobEstimatedFromHistory ? {iobEstimatedFromHistory: true} : {}),
    isfMmolPerU: isfMmolPerU ? Math.round(isfMmolPerU * 100) / 100 : null,
    scheduledBasalUph,
    currentBasalUph,
    loopMode,
    loopDisabled,
    autoInfusionEnabled,
    loopModeConflict: Boolean(deviceBehavior?.loopModeConflict),
    pumpFormFactor: deviceBehavior?.pumpFormFactor ?? null,
    bolusStepU: bolusStep,
    loopUnderDelivering,
    profileCorrectionEstimateU: netCorrectionU,
    ...(insulinAccounting ? {insulinAccounting} : {}),
    safeBolusHeadroomU,
    ...(deviceSafetyLimits && Object.keys(deviceSafetyLimits).length ? {deviceSafetyLimits} : {}),
    clampedCorrectionU: sensorUnreliable ? 0 : clampedCorrectionU,
    correctionBolusIndicated: effectiveCorrectionBolusIndicated,
    ...(sensorIntegrity ? {sensorIntegrity} : {}),
    recentExpiredCommands,
    recentPumpRejectedCommands,
    pumpAvailability,
    ...(pumpDeliveryAlert ? {pumpDeliveryAlert} : {}),
    ...(patchLifecycle ? {patchLifecycle} : {}),
    ...(overview?.dataSourceIntegrity ? {dataSourceIntegrity: overview.dataSourceIntegrity} : {}),
    pendingCommandIds,
    dropAssessment,
    ...(hypoProtection.relevant ? {hypoProtection} : {}),
    absorptionGuard,
    autonomousBolusBudget,
    ...(breakoutAttribution ? {breakoutAttribution} : {}),
    suggestedActionBias,
  };
}
