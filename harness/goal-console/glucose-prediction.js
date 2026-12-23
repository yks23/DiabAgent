const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const Z90 = 1.64485;
const LN_2PI = Math.log(2 * Math.PI);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
const round2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
const round3 = v => Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;

export const DEFAULT_PREDICTION_PARAMS = Object.freeze({
  isfMultiplier: 1.0,
  crMultiplier: 1.0,
  basalDriftMmolPerHour: 0.0,
  carbAbsorptionMinutes: 180,
  insulinPeakMinutes: 65,
  diaHours: null,
  glucoseEffectivenessPerMin: 0.005,
  baselineGlucoseMmolL: null,
  varianceScale: 1.0,
  processNoiseMmolPerSqrtHr: 0.72,
  isfRelStd: 0.24,
  carbRelStd: 0.30,
});

export function normalizePredictionParams(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const num = (v, fallback, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
  };
  const diaRaw = src.diaHours === '' || src.diaHours === null || src.diaHours === undefined ? null : Number(src.diaHours);
  const gbRaw = src.baselineGlucoseMmolL === '' || src.baselineGlucoseMmolL === null || src.baselineGlucoseMmolL === undefined
    ? null
    : Number(src.baselineGlucoseMmolL);
  return {
    isfMultiplier: round2(num(src.isfMultiplier, 1.0, 0.45, 2.0)),
    crMultiplier: round2(num(src.crMultiplier, 1.0, 0.45, 2.0)),
    basalDriftMmolPerHour: round2(num(src.basalDriftMmolPerHour, 0.0, -1.5, 1.5)),
    carbAbsorptionMinutes: Math.round(num(src.carbAbsorptionMinutes, 180, 60, 360)),
    insulinPeakMinutes: Math.round(num(src.insulinPeakMinutes, 65, 35, 95)),
    diaHours: Number.isFinite(diaRaw) && diaRaw >= 2.5 && diaRaw <= 8.0 ? round1(diaRaw) : null,
    glucoseEffectivenessPerMin: round3(num(src.glucoseEffectivenessPerMin, 0.005, 0, 0.02)),
    baselineGlucoseMmolL: Number.isFinite(gbRaw) && gbRaw >= 4.5 && gbRaw <= 13.0 ? round1(gbRaw) : null,
    varianceScale: round2(num(src.varianceScale, 1.0, 0.4, 2.5)),
    processNoiseMmolPerSqrtHr: round2(num(src.processNoiseMmolPerSqrtHr, 0.72, 0.15, 1.8)),
    isfRelStd: round2(num(src.isfRelStd, 0.24, 0.05, 0.55)),
    carbRelStd: round2(num(src.carbRelStd, 0.30, 0.05, 0.65)),
  };
}

/**
 * Standard normal CDF Φ(z) via Abramowitz & Stegun erf approximation (max error < 1.5e-7).
 */
export function normalCdf(z) {
  if (!Number.isFinite(z)) return 0.5;
  if (z <= -8) return 0;
  if (z >= 8) return 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/**
 * LoopKit / OpenAPS exponential rapid-acting insulin cumulative action fraction [0, 1].
 */
export function insulinFractionActed(ageMin, peakMin = 65, diaMin = 270) {
  if (!Number.isFinite(ageMin) || ageMin <= 0) return 0;
  const D = clamp(Number.isFinite(diaMin) ? diaMin : 270, 150, 480);
  if (ageMin >= D) return 1;
  const tp = clamp(Number.isFinite(peakMin) ? peakMin : 65, 30, D * 0.42);
  const tau = (tp * (1 - tp / D)) / (1 - (2 * tp) / D);
  const a = (2 * tau) / D;
  const S = 1 / (1 - a + (1 + a) * Math.exp(-D / tau));
  const t = ageMin;
  const iob = 1 - S * (1 - a) * ((((t * t) / (tau * D * (1 - a))) - (t / tau) - 1) * Math.exp(-t / tau) + 1);
  return clamp(1 - iob, 0, 1);
}

/**
 * Smooth C1 bilinear/parabolic carb absorption cumulative fraction [0, 1], peaking at 25% duration.
 */
export function carbFractionAbsorbed(ageMin, durationMin = 180) {
  if (!Number.isFinite(ageMin) || ageMin <= 0) return 0;
  const T = clamp(Number.isFinite(durationMin) ? durationMin : 180, 60, 360);
  if (ageMin >= T) return 1;
  const tp = 0.25 * T;
  if (ageMin <= tp) return clamp((ageMin * ageMin) / (tp * T), 0, 1);
  const rem = T - ageMin;
  return clamp(1 - (rem * rem) / ((T - tp) * T), 0, 1);
}

/**
 * Physiological meal absorption profiles capturing GI speed, gastric emptying delay,
 * and Fat-Protein Unit (FPU / "Pizza Effect") delayed secondary glycemic waves.
 */
export const MEAL_ABSORPTION_PROFILES = Object.freeze({
  fast: Object.freeze({
    id: 'fast',
    label: '快碳/饮品',
    delayMin: 5,
    durationScale: 0.54,
    minDurMin: 75,
    maxDurMin: 145,
    skew: 0.62,
    relStdMult: 0.85,
    peakWindowMin: [25, 45],
  }),
  medium: Object.freeze({
    id: 'medium',
    label: '常规主食',
    delayMin: 10,
    durationScale: 0.92,
    minDurMin: 105,
    maxDurMin: 260,
    skew: 0.72,
    relStdMult: 1.0,
    peakWindowMin: [50, 85],
  }),
  slow: Object.freeze({
    id: 'slow',
    label: '低GI/均衡餐',
    delayMin: 15,
    durationScale: 1.15,
    minDurMin: 145,
    maxDurMin: 290,
    skew: 0.80,
    relStdMult: 1.05,
    peakWindowMin: [75, 115],
  }),
  high_fat: Object.freeze({
    id: 'high_fat',
    label: '高脂高蛋白',
    delayMin: 20,
    durationScale: 1.30,
    minDurMin: 180,
    maxDurMin: 310,
    skew: 0.88,
    relStdMult: 1.22,
    peakWindowMin: [95, 155],
  }),
});

export const VALID_ABSORPTION_TYPES = Object.freeze(['fast', 'medium', 'slow', 'high_fat']);

const FAST_MEAL_RE = /果汁|橙汁|苹果汁|可乐|雪碧|汽水|饮料|奶茶|杨枝甘露|糖水|蜂蜜|方糖|葡萄糖|糖果|果糖|冰激凌|雪糕|甜点|蛋糕卷|布丁|白粥|稀饭|西瓜|荔枝|龙眼|juice|soda|cola|candy|glucose|honey|milk\s*tea|syrup|dextrose|sugar/i;
const HIGH_FAT_MEAL_RE = /火锅|披萨|比萨|炸鸡|汉堡|薯条|烧烤|烤肉|五花肉|扣肉|红烧肉|肥牛|芝士|奶酪|奶油|黄油|油条|油炸|锅包肉|牛排|猪蹄|羊排|串串|麻辣烫|螺蛳粉|重油|pizza|burger|fried|bbq|hotpot|steak|cheese|cream|pork\s*belly|kfc|mcdonald/i;
const SLOW_MEAL_RE = /杂粮|全麦|燕麦|荞麦|糙米|黑米|藜麦|玉米|红薯|紫薯|沙拉|酸奶|无糖酸奶|牛奶|豆浆|豆腐|豆类|坚果|鸡胸|青菜|蔬菜|西兰花|轻食|减脂餐|oat|whole\s*grain|quinoa|salad|yogurt|beans|lentil|broccoli|buckwheat|brown\s*rice/i;

export function normalizeAbsorptionType(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'fast' || s === 'high_gi' || s === 'rapid' || s === 'liquid' || s === '快碳') return 'fast';
  if (s === 'slow' || s === 'low_gi' || s === '慢碳') return 'slow';
  if (s === 'high_fat' || s === 'fatty' || s === 'fpu' || s === 'pizza' || s === '高脂' || s === '高脂高蛋白') return 'high_fat';
  if (s === 'medium' || s === 'normal' || s === 'standard' || s === '常规') return 'medium';
  return null;
}

/**
 * Infers physiological meal absorption kinetics from explicit tag, macros, or food/notes text.
 * Zero extra user friction: works automatically on natural-language food descriptions and Nightscout notes.
 */
export function inferMealAbsorptionProfile({
  absorptionType = null,
  food = '',
  notes = '',
  carbsG = 30,
  fatG = null,
  proteinG = null,
} = {}) {
  const text = `${String(food ?? '')} ${String(notes ?? '')}`.trim();
  const tagMatch = text.match(/\[(?:absorption|meal):([a-z_]+)\]/i);
  let type = normalizeAbsorptionType(absorptionType) ?? normalizeAbsorptionType(tagMatch?.[1]);

  const fat = Number.isFinite(Number(fatG)) && Number(fatG) > 0 ? clamp(Number(fatG), 0, 150) : 0;
  const protein = Number.isFinite(Number(proteinG)) && Number(proteinG) > 0 ? clamp(Number(proteinG), 0, 200) : 0;
  const g = clamp(Number(carbsG) || 0, 0, 250);
  const hasPlainStaple = /米饭|白饭|面条|米粉|饺子|馒头|包子|花卷|河粉|米线|炒饭|拌面|拉面|rice|noodle|dumpling/i.test(text);

  if (!type) {
    if (hasPlainStaple && g >= 45 && !HIGH_FAT_MEAL_RE.test(text)) {
      // A full bowl of white rice/noodles eaten alongside oily dishes still absorbs its starch on a
      // medium/slow curve while the fat/protein drives the separate delayed FPU wave.
      type = (fat >= 22) ? 'slow' : 'medium';
    } else if (fat >= 18 || (fat * 9 + protein * 4) >= 320) {
      type = 'high_fat';
    } else if (text) {
      if (HIGH_FAT_MEAL_RE.test(text)) type = 'high_fat';
      else if (FAST_MEAL_RE.test(text)) type = 'fast';
      else if (SLOW_MEAL_RE.test(text)) type = 'slow';
      else type = 'medium';
    } else {
      type = 'medium';
    }
  } else if (type === 'high_fat' && hasPlainStaple && g >= 45 && !HIGH_FAT_MEAL_RE.test(text)) {
    // Guard against tagging a rice-dominated meal (e.g. "米饭一碗+烤鱼") as pure ultra-slow high_fat:
    // keep the starch curve at `slow` so post-meal rise isn't falsely delayed by 3+ hours, while FPU handles fat tail.
    type = 'slow';
  }

  // Delayed Fat-Protein Unit (FPU) carb equivalent (clinically damped Warsaw model, 90–360m secondary wave)
  let fpuCarbsG = 0;
  if (fat > 0 || protein > 0) {
    const fpuKcal = fat * 9 + protein * 4;
    if (fpuKcal >= 180 || type === 'high_fat') {
      fpuCarbsG = round1(clamp((fpuKcal / 100) * 3.5, 0, 26));
    }
  } else if (type === 'high_fat' && g > 0) {
    fpuCarbsG = round1(clamp(g * 0.20, 6, 22));
  }

  const spec = MEAL_ABSORPTION_PROFILES[type] ?? MEAL_ABSORPTION_PROFILES.medium;
  return {
    absorptionType: spec.id,
    label: spec.label,
    fatG: fat,
    proteinG: protein,
    fpuCarbsG,
    spec,
  };
}

/**
 * Delayed Fat-Protein Unit (FPU) cumulative glycemic appearance fraction [0, 1].
 * Captures the classic 1.5h–6h post-meal "Pizza Effect" (hepatic gluconeogenesis + FFA insulin resistance).
 */
export function fpuFractionAbsorbed(ageMin, onsetMin = 90, durationMin = 270) {
  if (!Number.isFinite(ageMin) || ageMin <= onsetMin) return 0;
  const dur = clamp(Number(durationMin) || 270, 120, 360);
  const u = (ageMin - onsetMin) / dur;
  if (u >= 1) return 1;
  const s = Math.pow(u, 0.92);
  return clamp(s * s * (3 - 2 * s), 0, 1);
}

/**
 * Physiologically realistic meal carb absorption CDF:
 * - Supports 4 food-type profiles (`fast` | `medium` | `slow` | `high_fat`) via optional 4th param.
 * - Backward-compatible: 4th param may be a numeric `delayMin` or an options object `{absorptionType, delayMin}`.
 * - For default `medium` meals, preserves the validated 15m lag + meal-size-scaled S-curve.
 */
export function carbFractionAbsorbedMeal(ageMin, baseDurationMin = 180, carbsG = 30, delayOrOpts = 15) {
  const opts = (delayOrOpts && typeof delayOrOpts === 'object') ? delayOrOpts : {delayMin: delayOrOpts};
  const type = normalizeAbsorptionType(opts.absorptionType) ?? 'medium';
  const spec = MEAL_ABSORPTION_PROFILES[type] ?? MEAL_ABSORPTION_PROFILES.medium;
  const delayMin = Number.isFinite(Number(opts.delayMin)) ? Number(opts.delayMin) : spec.delayMin;
  if (!Number.isFinite(ageMin) || ageMin <= delayMin) return 0;
  const g = clamp(Number(carbsG) || 30, 5, 150);
  const baseDur = clamp(Number(baseDurationMin) || 180, 60, 360);
  const sizeScale = 0.75 + Math.min(g, 100) / 110;
  const dur = clamp(baseDur * spec.durationScale * sizeScale, spec.minDurMin, spec.maxDurMin);
  const u = (ageMin - delayMin) / dur;
  if (u >= 1) return 1;
  const s = Math.pow(u, spec.skew);
  return clamp(s * s * (3 - 2 * s), 0, 1);
}

/**
 * Extracts base therapy profile values in mmol/L units from device overview or direct profile object.
 */
export function extractBaseProfile(profile, deviceProfile = null) {
  let isfMmolPerU = null;
  let crGPerU = null;
  let scheduledBasalUph = null;
  let diaHours = null;

  if (profile && typeof profile === 'object') {
    if (Number.isFinite(profile.isfMmolPerU) && profile.isfMmolPerU > 0) isfMmolPerU = profile.isfMmolPerU;
    if (Number.isFinite(profile.crGPerU) && profile.crGPerU > 0) crGPerU = profile.crGPerU;
    if (Number.isFinite(profile.scheduledBasalUph) && profile.scheduledBasalUph >= 0) scheduledBasalUph = profile.scheduledBasalUph;
    if (Number.isFinite(profile.diaHours) && profile.diaHours > 0) diaHours = profile.diaHours;

    const vals = profile.values;
    if (vals && typeof vals === 'object') {
      const units = String(profile.units ?? '').trim().toLowerCase();
      const rawSens = Number(vals.sens?.value ?? vals.isf?.value);
      if (Number.isFinite(rawSens) && rawSens > 0 && isfMmolPerU === null) {
        const isMgdl = units.includes('mg') || rawSens > 15;
        isfMmolPerU = isMgdl ? rawSens / 18 : rawSens;
      }
      const rawCr = Number(vals.carbratio?.value ?? vals.cr?.value);
      if (Number.isFinite(rawCr) && rawCr > 0 && crGPerU === null) crGPerU = rawCr;
      const rawBasal = Number(vals.basal?.value);
      if (Number.isFinite(rawBasal) && rawBasal >= 0 && scheduledBasalUph === null) scheduledBasalUph = rawBasal;
    }
  }

  if (diaHours === null && Number.isFinite(Number(deviceProfile?.insulinDiaHours))) {
    const d = Number(deviceProfile.insulinDiaHours);
    if (d >= 2.5 && d <= 8) diaHours = d;
  }

  const profileEstimated = isfMmolPerU === null || crGPerU === null;
  return {
    isfMmolPerU: round2(clamp(isfMmolPerU ?? 2.5, 0.4, 15)),
    crGPerU: round1(clamp(crGPerU ?? 10, 2, 40)),
    scheduledBasalUph: round2(clamp(scheduledBasalUph ?? 0.7, 0, 8)),
    diaHours: round1(clamp(diaHours ?? 4.5, 2.5, 8)),
    profileEstimated,
  };
}

function toMmolValue(value, unit) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const u = String(unit ?? '').trim().toLowerCase();
  if (u === 'mmol/l' || u === 'mmol' || u === 'mmol/u') return value;
  if (u === 'mg/dl' || u === 'mgdl' || u === 'mg/u') return value / 18;
  return value > 12 ? value / 18 : value;
}

function scheduleValueAt(entries, atMs, fallback, unit = null) {
  if (!Array.isArray(entries) || !entries.length || !Number.isFinite(atMs)) return fallback;
  const d = new Date(atMs + 8 * HOUR);
  const sec = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  let raw = Number(entries[0].value);
  for (let i = 0; i < entries.length; i++) {
    const seg = entries[i];
    if (Number.isFinite(seg?.timeAsSeconds) && seg.timeAsSeconds <= sec && Number.isFinite(Number(seg.value))) {
      raw = Number(seg.value);
    }
  }
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return unit ? (toMmolValue(raw, unit) ?? fallback) : raw;
}

function expandTempBasalDeltas(basal = [], scheduledBasalUph = 0.7, endAt = Date.now(), basalSchedule = null) {
  if (!Array.isArray(basal) || !basal.length) return [];
  const sorted = basal
    .filter(r => Number.isFinite(r?.at))
    .slice()
    .sort((a, b) => a.at - b.at);
  const deltas = [];
  for (let i = 0; i < sorted.length; i++) {
    const row = sorted[i];
    const durMin = Number(row.duration);
    if (!Number.isFinite(durMin) || durMin <= 0) continue;
    const nextAt = sorted[i + 1]?.at ?? Infinity;
    const stopAt = Math.min(row.at + durMin * MINUTE, nextAt, endAt + 120 * MINUTE);
    if (stopAt <= row.at) continue;
    const step = 5;
    for (let t = row.at; t < stopAt; t += step * MINUTE) {
      const sliceMin = Math.min(step, (stopAt - t) / MINUTE);
      if (sliceMin <= 0.5) continue;
      const midAt = t + (sliceMin * MINUTE) / 2;
      const schedB = basalSchedule?.length ? scheduleValueAt(basalSchedule, midAt, scheduledBasalUph) : scheduledBasalUph;
      let rateUph = null;
      if (Number.isFinite(Number(row.rateUph))) rateUph = Number(row.rateUph);
      else if (Number.isFinite(Number(row.percent))) rateUph = schedB * (Number(row.percent) / 100);
      if (rateUph === null) continue;
      const diffUph = rateUph - schedB;
      if (Math.abs(diffUph) < 0.02) continue;
      deltas.push({at: midAt, insulinU: diffUph * (sliceMin / 60)});
    }
  }
  return deltas;
}

function interpolateActual(points, at, maxGapMin = 15) {
  if (!points.length) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].at === at) return points[mid].mmolL;
    if (points[mid].at < at) lo = mid + 1;
    else hi = mid - 1;
  }
  const prev = hi >= 0 ? points[hi] : null;
  const next = lo < points.length ? points[lo] : null;
  const maxGapMs = maxGapMin * MINUTE;
  if (prev && next && next.at - prev.at <= maxGapMs) {
    const frac = (at - prev.at) / (next.at - prev.at);
    return prev.mmolL + (next.mmolL - prev.mmolL) * frac;
  }
  if (prev && at - prev.at <= maxGapMs / 2) return prev.mmolL;
  if (next && next.at - at <= maxGapMs / 2) return next.mmolL;
  return null;
}

function buildEffectiveModel(profile, params, deviceProfile) {
  const base = extractBaseProfile(profile, deviceProfile);
  const p = normalizePredictionParams(params);
  const isfMmolPerU = round2(base.isfMmolPerU * p.isfMultiplier);
  const crGPerU = round1(base.crGPerU * p.crMultiplier);
  const diaHours = p.diaHours ?? base.diaHours;
  const sched = profile?.schedule ?? null;
  const schedUnit = sched?.units ?? profile?.units ?? null;
  return {
    base,
    params: p,
    isfMmolPerU,
    crGPerU,
    carbImpactPerG: isfMmolPerU / Math.max(1, crGPerU),
    scheduledBasalUph: base.scheduledBasalUph,
    diaMin: diaHours * 60,
    diaHours,
    insulinPeakMinutes: p.insulinPeakMinutes,
    carbAbsorptionMinutes: p.carbAbsorptionMinutes,
    basalDriftMmolPerHour: p.basalDriftMmolPerHour,
    glucoseEffectivenessPerMin: p.glucoseEffectivenessPerMin,
    baselineGlucoseMmolL: p.baselineGlucoseMmolL,
    varianceScale: p.varianceScale,
    processNoiseMmolPerSqrtHr: p.processNoiseMmolPerSqrtHr,
    isfRelStd: p.isfRelStd,
    carbRelStd: p.carbRelStd,
    profileEstimated: base.profileEstimated,
    schedule: sched,
    scheduleUnit: schedUnit,
    isfAt: atMs => {
      const raw = sched?.sens?.length ? scheduleValueAt(sched.sens, atMs, base.isfMmolPerU, schedUnit) : base.isfMmolPerU;
      return clamp(raw * p.isfMultiplier, 0.3, 18);
    },
    carbImpactAt: atMs => {
      const isfRaw = sched?.sens?.length ? scheduleValueAt(sched.sens, atMs, base.isfMmolPerU, schedUnit) : base.isfMmolPerU;
      const crRaw = sched?.carbratio?.length ? scheduleValueAt(sched.carbratio, atMs, base.crGPerU) : base.crGPerU;
      const isfEff = clamp(isfRaw * p.isfMultiplier, 0.3, 18);
      const crEff = clamp(crRaw * p.crMultiplier, 1.5, 50);
      return isfEff / Math.max(1, crEff);
    },
  };
}

/**
 * Physiological exercise glucose-lowering cumulative fraction [0, 1].
 * Dual-phase: 75% acute muscular uptake during & shortly after activity, 25% gentle 3h tail sensitivity.
 */
export function exerciseFractionActed(ageMin, durationMin = 30) {
  if (!Number.isFinite(ageMin) || ageMin <= 0) return 0;
  const dur = clamp(Number(durationMin) || 30, 10, 180);
  const acuteSpan = dur + 25;
  const tailSpan = dur + 180;
  const u1 = clamp(ageMin / acuteSpan, 0, 1);
  const acute = u1 * u1 * (3 - 2 * u1);
  const u2 = clamp((ageMin - dur * 0.4) / Math.max(60, tailSpan - dur * 0.4), 0, 1);
  const tail = u2 * u2 * (3 - 2 * u2);
  return clamp(0.75 * acute + 0.25 * tail, 0, 1);
}

/**
 * Physiological stress / dawn / illness sustained hyperglycemic drift cumulative fraction [0, 1].
 */
export function stressFractionActed(ageMin, durationMin = 180) {
  if (!Number.isFinite(ageMin) || ageMin <= 0) return 0;
  const dur = clamp(Number(durationMin) || 180, 30, 480);
  if (ageMin >= dur) return 1;
  const u = ageMin / dur;
  return clamp(u * u * (3 - 2 * u), 0, 1);
}

const EXERCISE_INTENSITY_MMOL_PER_30M = Object.freeze({
  light: -0.9,
  moderate: -1.8,
  vigorous: -2.9,
});
const STRESS_INTENSITY_MMOL_PER_HR = Object.freeze({
  light: 0.45,
  moderate: 0.9,
  vigorous: 1.45,
});

function normalizeCustomEvents(customEvents = []) {
  const extraCarbs = [];
  const effectEvents = [];
  const markers = [];
  for (const raw of (Array.isArray(customEvents) ? customEvents : [])) {
    if (!raw || typeof raw !== 'object') continue;
    const at = typeof raw.at === 'number' ? raw.at : Date.parse(raw.at);
    if (!Number.isFinite(at)) continue;
    const kind = String(raw.kind || '').trim().toLowerCase();
    const id = String(raw.id || `evt_${kind}_${at}`);
    const label = String(raw.label || raw.food || raw.note || '').trim().slice(0, 80);
    const inferredMeta = {
      inferred: Boolean(raw.inferred),
      ...(raw.confidence ? {confidence: String(raw.confidence).slice(0, 16)} : {}),
      ...(raw.reason ? {reason: String(raw.reason).trim().slice(0, 180)} : {}),
      ...(raw.agentName ? {agentName: String(raw.agentName).trim().slice(0, 40)} : {}),
    };
    if (kind === 'hypo_rescue' || kind === 'meal') {
      const carbsG = Math.max(0, Number(raw.carbsG) || (kind === 'hypo_rescue' ? 15 : 0));
      const fatG = Math.max(0, Number(raw.fatG) || 0);
      const proteinG = Math.max(0, Number(raw.proteinG) || 0);
      if (carbsG > 0 || fatG > 0 || proteinG > 0) {
        const inferred = inferMealAbsorptionProfile({
          absorptionType: kind === 'hypo_rescue' ? 'fast' : raw.absorptionType,
          food: label,
          notes: raw.note || '',
          carbsG,
          fatG,
          proteinG,
        });
        extraCarbs.push({
          id,
          kind,
          at,
          carbsG,
          absorptionType: inferred.absorptionType,
          fatG: inferred.fatG,
          proteinG: inferred.proteinG,
          fpuCarbsG: kind === 'hypo_rescue' ? 0 : inferred.fpuCarbsG,
          relStdMult: kind === 'hypo_rescue' ? 0.75 : inferred.spec.relStdMult,
          food: label || (kind === 'hypo_rescue' ? '低糖急救糖水' : '饮食'),
          custom: true,
          ...inferredMeta,
        });
      }
    } else if (kind === 'exercise') {
      const durationMin = clamp(Number(raw.durationMin) || 30, 10, 180);
      const intensity = ['light', 'moderate', 'vigorous'].includes(raw.intensity) ? raw.intensity : 'moderate';
      const per30 = EXERCISE_INTENSITY_MMOL_PER_30M[intensity];
      const totalDeltaMmolL = round2(clamp(per30 * (durationMin / 30), -5.5, -0.3));
      effectEvents.push({
        id,
        kind: 'exercise',
        at,
        durationMin,
        intensity,
        totalDeltaMmolL,
        label: label || `运动 ${durationMin} 分钟`,
        custom: true,
        ...inferredMeta,
      });
    } else if (kind === 'stress') {
      const durationMin = clamp(Number(raw.durationMin) || 180, 30, 480);
      const intensity = ['light', 'moderate', 'vigorous'].includes(raw.intensity) ? raw.intensity : 'moderate';
      const perHr = STRESS_INTENSITY_MMOL_PER_HR[intensity];
      const totalDeltaMmolL = round2(clamp(perHr * (durationMin / 60), 0.3, 6.0));
      effectEvents.push({
        id,
        kind: 'stress',
        at,
        durationMin,
        intensity,
        totalDeltaMmolL,
        label: label || '压力/熬夜升糖',
        custom: true,
        ...inferredMeta,
      });
    } else if (kind === 'site_change') {
      markers.push({
        id,
        kind: 'site_change',
        at,
        label: label || '更换输注部位',
        custom: true,
        ...inferredMeta,
      });
    }
  }
  return {extraCarbs, effectEvents, markers};
}

/**
 * Analytic Gaussian mean + variance propagation via first-order Delta Method:
 *   Var(ΔBG) = Var_cgm + Var_process(Δt) + (σ_ISF · Δ_ins)² + (σ_carb · Δ_carb)² + (σ_evt · Δ_evt)²
 */
function predictGaussianBetween(t0, t1, startBg, insulinEvents, carbEvents, eff, effectEvents = []) {
  const dtMs = Math.max(0, t1 - t0);
  const dtMin = dtMs / MINUTE;
  const dtHours = dtMs / HOUR;
  const basalDelta = eff.basalDriftMmolPerHour * dtHours;

  let insDelta = 0;
  const diaMs = eff.diaMin * MINUTE;
  for (let i = 0; i < insulinEvents.length; i++) {
    const ev = insulinEvents[i];
    if (ev.at >= t1 || ev.at + diaMs <= t0) continue;
    const f1 = insulinFractionActed((t1 - ev.at) / MINUTE, eff.insulinPeakMinutes, eff.diaMin);
    const f0 = insulinFractionActed((t0 - ev.at) / MINUTE, eff.insulinPeakMinutes, eff.diaMin);
    const df = f1 - f0;
    if (df !== 0) insDelta -= ev.insulinU * eff.isfAt(ev.at) * df;
  }

  let carbDelta = 0;
  let carbVarSum = 0;
  const maxCarbMs = Math.max(eff.carbAbsorptionMinutes * 2.2, 420) * MINUTE;
  for (let i = 0; i < carbEvents.length; i++) {
    const ev = carbEvents[i];
    if (ev.at >= t1 || ev.at + maxCarbMs <= t0) continue;
    const impactPerG = eff.carbImpactAt(ev.at);
    const f1 = carbFractionAbsorbedMeal((t1 - ev.at) / MINUTE, eff.carbAbsorptionMinutes, ev.carbsG, {absorptionType: ev.absorptionType});
    const f0 = carbFractionAbsorbedMeal((t0 - ev.at) / MINUTE, eff.carbAbsorptionMinutes, ev.carbsG, {absorptionType: ev.absorptionType});
    const df = f1 - f0;
    let evDelta = df !== 0 ? ev.carbsG * impactPerG * df : 0;
    if (ev.fpuCarbsG > 0) {
      const fpu1 = fpuFractionAbsorbed((t1 - ev.at) / MINUTE);
      const fpu0 = fpuFractionAbsorbed((t0 - ev.at) / MINUTE);
      const dfpu = fpu1 - fpu0;
      if (dfpu !== 0) evDelta += ev.fpuCarbsG * impactPerG * dfpu;
    }
    if (evDelta !== 0) {
      carbDelta += evDelta;
      const mult = ev.relStdMult ?? 1.0;
      carbVarSum += (eff.carbRelStd * mult * evDelta) ** 2;
    }
  }

  let eventDelta = 0;
  let eventVarSum = 0;
  for (let i = 0; i < effectEvents.length; i++) {
    const ev = effectEvents[i];
    const spanMs = ((ev.durationMin || 60) + 200) * MINUTE;
    if (ev.at >= t1 || ev.at + spanMs <= t0) continue;
    const fn = ev.kind === 'exercise' ? exerciseFractionActed : stressFractionActed;
    const f1 = fn((t1 - ev.at) / MINUTE, ev.durationMin);
    const f0 = fn((t0 - ev.at) / MINUTE, ev.durationMin);
    const df = f1 - f0;
    if (df !== 0) {
      const d = ev.totalDeltaMmolL * df;
      eventDelta += d;
      eventVarSum += (0.32 * d) ** 2;
    }
  }

  const meanDelta = basalDelta + insDelta + carbDelta + eventDelta;
  if (dtMin <= 0.1) {
    return {
      meanDelta: 0,
      insDelta: 0,
      carbDelta: 0,
      basalDelta: 0,
      eventDelta: 0,
      std: 0,
      varBreakdown: {cgm: 0, process: 0, insulin: 0, carb: 0},
    };
  }

  // Forecast cone variance starting cleanly at 0 at t=0 and widening with horizon via OU mean-reverting drift:
  //   Var(Δt) = q_diff·Δt + (σ_drift·τ·(1-e^(-Δt/τ)))² + Var_metabolic + Var_evt
  const driftStdPerHr = Math.max(0.45, eff.processNoiseMmolPerSqrtHr * 1.15);
  const driftTauHr = 0.75;
  const effDriftHr = driftTauHr * (1 - Math.exp(-dtHours / driftTauHr));
  const diffStdPerSqrtHr = eff.processNoiseMmolPerSqrtHr * 0.75;
  const varProcess = (diffStdPerSqrtHr ** 2) * dtHours + (driftStdPerHr * effDriftHr) ** 2;
  const cgmFactor = Math.max(0.18, 0.035 * (Number.isFinite(startBg) ? startBg : 7.0));
  const varCgm = (cgmFactor ** 2) * Math.min(1, dtMin / 30);
  const varInsulin = (eff.isfRelStd * insDelta) ** 2;
  const varCarb = (carbVarSum > 0 ? carbVarSum : (eff.carbRelStd * carbDelta) ** 2) + eventVarSum;
  const covInsCarb = (insDelta < 0 && carbDelta > 0) ? 2 * 0.35 * Math.sqrt(varInsulin * varCarb) : 0;
  const varMetabolic = Math.max(0, varInsulin + varCarb - covInsCarb);
  const rawStd = Math.sqrt(varCgm + varProcess + varMetabolic);
  const std = clamp(eff.varianceScale * rawStd, 0.08, 5.5);

  return {
    meanDelta,
    insDelta,
    carbDelta,
    basalDelta,
    eventDelta,
    std,
    varBreakdown: {
      cgm: round3(varCgm),
      process: round3(varProcess),
      insulin: round3(varInsulin),
      carb: round3(varCarb),
    },
  };
}

function gaussianPoint(at, rawMean, std, extra = {}) {
  const mean = clamp(rawMean, 2.0, 26.0);
  const s = Number.isFinite(std) && std > 0 ? std : 0;
  const low68 = round1(clamp(mean - s, 2.0, 26.0));
  const high68 = round1(clamp(mean + s, 2.0, 26.0));
  const low90 = round1(clamp(mean - Z90 * s, 2.0, 26.0));
  const high90 = round1(clamp(mean + Z90 * s, 2.0, 26.0));
  const pHypo = s > 0 ? round3(normalCdf((3.9 - mean) / s)) : (mean < 3.9 ? 1 : 0);
  const pHigh = s > 0 ? round3(1 - normalCdf((10.0 - mean) / s)) : (mean > 10.0 ? 1 : 0);
  return {
    at,
    mmolL: round1(mean),
    stdMmolL: round2(s),
    low68,
    high68,
    low90,
    high90,
    pHypo,
    pHigh,
    ...extra,
  };
}

function normalizeEvents(insulin = [], basal = [], carbs = [], scheduledBasalUph = 0.7, endAt = Date.now(), basalSchedule = null, customEvents = []) {
  const boluses = (Array.isArray(insulin) ? insulin : [])
    .filter(r => Number.isFinite(r?.at) && Number.isFinite(Number(r?.insulinU)) && Number(r.insulinU) > 0)
    .map(r => ({at: r.at, insulinU: Number(r.insulinU)}));
  const basalDeltas = expandTempBasalDeltas(basal, scheduledBasalUph, endAt, basalSchedule);
  const insulinEvents = boluses.concat(basalDeltas);
  const carbEvents = (Array.isArray(carbs) ? carbs : [])
    .filter(r => Number.isFinite(r?.at) && (Number(r?.carbsG) > 0 || Number(r?.fatG) > 0 || Number(r?.proteinG) > 0))
    .map(r => {
      const carbsG = Math.max(0, Number(r.carbsG) || 0);
      const inferred = inferMealAbsorptionProfile({
        absorptionType: r.absorptionType,
        food: r.food,
        notes: r.notes,
        carbsG,
        fatG: r.fatG,
        proteinG: r.proteinG,
      });
      return {
        at: r.at,
        carbsG,
        absorptionType: inferred.absorptionType,
        fatG: inferred.fatG,
        proteinG: inferred.proteinG,
        fpuCarbsG: inferred.fpuCarbsG,
        relStdMult: inferred.spec.relStdMult,
        ...(r.food ? {food: r.food} : {}),
      };
    });
  const custom = normalizeCustomEvents(customEvents);
  // Deduplicate custom meal/rescue events against already-synced carbEvents within ±5 min & similar carbs
  for (const cm of custom.extraCarbs) {
    const dup = carbEvents.some(c => Math.abs(c.at - cm.at) <= 5 * MINUTE && Math.abs((c.carbsG ?? 0) - cm.carbsG) <= Math.max(3, cm.carbsG * 0.15));
    if (!dup) carbEvents.push(cm);
  }
  return {
    insulinEvents,
    carbEvents,
    effectEvents: custom.effectEvents,
    markers: custom.markers,
    bolusCount: boluses.length,
    carbCount: carbEvents.length,
    basalDeltaCount: basalDeltas.length,
    customEventCount: custom.effectEvents.length + custom.extraCarbs.length + custom.markers.length,
  };
}

/**
 * 4-layer noise-resistant real-time state estimator for C1-tangent adaptive forecasting:
 * 1. Free-intercept exponentially-weighted OLS over the last 30 min (never hard-anchored on raw G0).
 * 2. Huber robust IRLS (δ = 0.35 mmol/L) + 20-min Theil-Sen pairwise median-slope guard to kill single-point spikes.
 * 3. Signal-to-noise Kalman shrinkage K = v_res² / (v_res² + (1.4·SE(v))²) so sawtooth jitter shrinks toward physics.
 * 4. Dual fast/slow exponential decay (τ_short = 12m for local tangency; τ_long ∈ [22, 34]m ONLY when ≥2 consecutive
 *    intervals confirm the same direction) so 5-min bumps never blow up the 90-min horizon.
 */
function medianOf(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function estimateCausalBaselineGlucose(sortedPts, originAt, overrideGb = null, fallback = 7.5) {
  if (Number.isFinite(overrideGb)) return clamp(overrideGb, 4.5, 13.0);
  if (!Array.isArray(sortedPts) || !sortedPts.length || !Number.isFinite(originAt)) return fallback;
  const fromAt = originAt - 24 * HOUR;
  let sum = 0;
  let count = 0;
  for (let i = sortedPts.length - 1; i >= 0; i--) {
    const p = sortedPts[i];
    if (p.at > originAt) continue;
    if (p.at < fromAt) break;
    if (Number.isFinite(p.mmolL)) {
      sum += p.mmolL;
      count++;
    }
  }
  if (!count) return fallback;
  const mean24 = sum / count;
  const w = Math.min(1, count / 144);
  return clamp(w * mean24 + (1 - w) * fallback, 5.5, 8.5);
}

function ouVarianceFactor(sg, dtMin) {
  if (!Number.isFinite(sg) || sg <= 1e-9 || !Number.isFinite(dtMin) || dtMin <= 0.1) return 1;
  const x = 2 * sg * dtMin;
  return (1 - Math.exp(-x)) / x;
}

function applyBergmanVarianceDamping(g, dtMin, sg) {
  const f = ouVarianceFactor(sg, dtMin);
  if (f >= 0.9999 || dtMin <= 0.1) return g;
  const vb = g.varBreakdown ?? {};
  const varCgm = vb.cgm ?? 0;
  const varProcess = (vb.process ?? 0) * f;
  const varInsulin = (vb.insulin ?? 0) * f;
  const varCarb = (vb.carb ?? 0) * f;
  const varAdapt = (vb.adapt ?? 0) * f;
  const rawOld = varCgm + (vb.process ?? 0) + (vb.insulin ?? 0) + (vb.carb ?? 0) + (vb.adapt ?? 0);
  const rawNew = varCgm + varProcess + varInsulin + varCarb + varAdapt;
  const scaleSq = rawOld > 1e-9 ? (g.std * g.std) / rawOld : 1;
  const std = clamp(Math.sqrt(Math.max(0, rawNew * scaleSq)), 0.08, 5.5);
  return {
    ...g,
    std,
    varBreakdown: {
      cgm: round3(varCgm),
      process: round3(varProcess),
      insulin: round3(varInsulin),
      carb: round3(varCarb),
      ...(vb.adapt !== undefined ? {adapt: round3(varAdapt)} : {}),
    },
  };
}

/**
 * Exact step-wise Bergman Minimal Model ODE integration:
 *   dG/dt = -S_G * (G - G_b) + u_physics(t) + u_adapt(t)
 * Returns trajectory points at every `stepMinutes` from `originAt` to `originAt + futureMinutes`.
 */
function integrateBergmanTrajectory({
  originAt,
  originBg,
  futureMinutes,
  stepMinutes = 5,
  insulinEvents,
  carbEvents,
  effectEvents = [],
  eff,
  rt = null,
  baselineBg = 7.5,
}) {
  const sg = eff.glucoseEffectivenessPerMin ?? 0;
  const gb = Number.isFinite(baselineBg) ? baselineBg : 7.5;
  const stepMin = Math.max(5, stepMinutes);
  const subMin = 5;
  const out = [{
    at: originAt,
    meanBg: originBg,
    std: 0,
    insDelta: 0,
    carbDelta: 0,
    basalDelta: 0,
    adaptDelta: 0,
    varBreakdown: {cgm: 0, process: 0, insulin: 0, carb: 0, adapt: 0},
  }];

  let bg = originBg;
  let prevAdapt = 0;
  let cumIns = 0;
  let cumCarb = 0;
  let cumBasal = 0;
  const totalMin = Math.max(0, futureMinutes);

  for (let m = subMin; m <= totalMin + 1e-6; m += subMin) {
    const dtStep = Math.min(subMin, totalMin - (m - subMin));
    if (dtStep <= 0.05) break;
    const curMin = Math.min(m, totalMin);
    const t0 = originAt + (curMin - dtStep) * MINUTE;
    const t1 = originAt + curMin * MINUTE;
    const dp = predictGaussianBetween(t0, t1, bg, insulinEvents, carbEvents, eff, effectEvents);
    cumIns += dp.insDelta;
    cumCarb += dp.carbDelta;
    cumBasal += dp.basalDelta;

    let curAdapt = 0;
    if (rt?.active) {
      const rawShort = rt.vShort * rt.tauShortMin * (1 - Math.exp(-curMin / rt.tauShortMin));
      const dShort = 1.4 * Math.tanh(rawShort / 1.4);
      const dLong = rt.vLong * rt.tauLongMin * (1 - Math.exp(-curMin / rt.tauLongMin));
      curAdapt = dShort + dLong;
    }
    const dAdapt = curAdapt - prevAdapt;
    prevAdapt = curAdapt;

    const forcing = dp.meanDelta + dAdapt;
    if (sg > 1e-9) {
      const decay = Math.exp(-sg * dtStep);
      bg = gb + (bg - gb) * decay + ((forcing / dtStep) / sg) * (1 - decay);
    } else {
      bg = bg + forcing;
    }
    bg = clamp(bg, 2.0, 26.0);

    const isEmit = Math.abs(curMin % stepMin) < 1e-6 || Math.abs(curMin - totalMin) < 1e-6;
    if (isEmit) {
      const gRaw = predictGaussianBetween(originAt, t1, originBg, insulinEvents, carbEvents, eff, effectEvents);
      const gAdapt = rt?.active ? applyRealtimeAdaptation(gRaw, curMin, rt) : {...gRaw, adaptDelta: 0};
      const gVar = applyBergmanVarianceDamping(gAdapt, curMin, sg);
      out.push({
        at: t1,
        meanBg: bg,
        std: gVar.std,
        insDelta: round2(cumIns),
        carbDelta: round2(cumCarb),
        basalDelta: round2(cumBasal),
        adaptDelta: round2(curAdapt),
        varBreakdown: gVar.varBreakdown,
      });
    }
  }
  return out;
}

function estimateRealtimeState(sortedPts, originAt, originBg, insulinEvents, carbEvents, eff, baselineBg = 7.5, effectEvents = []) {
  const empty = {
    observedSlopePerMin: 0,
    modelSlopePerMin: 0,
    residualSlopePerMin: 0,
    vShort: 0,
    vLong: 0,
    tauShortMin: 12,
    tauLongMin: 24,
    snrGain: 0,
    confirmedSteps: 0,
    noiseMmolL: 0,
    active: false,
  };
  if (!Array.isArray(sortedPts) || sortedPts.length < 2 || !Number.isFinite(originAt) || !Number.isFinite(originBg)) {
    return empty;
  }

  // Collect points within [originAt - 30m, originAt] (inclusive of anchor)
  const win = [];
  for (let i = sortedPts.length - 1; i >= 0; i--) {
    const p = sortedPts[i];
    if (p.at > originAt) continue;
    const ageMin = (originAt - p.at) / MINUTE;
    if (ageMin > 30) break;
    win.push({x: -ageMin, y: p.mmolL, ageMin});
  }
  win.reverse();
  if (!win.length || Math.abs(win.at(-1).ageMin) > 0.5) {
    win.push({x: 0, y: originBg, ageMin: 0});
  }
  if (win.length < 2 || win.at(-1).x - win[0].x < 4) {
    return empty;
  }

  // Layer 1 & 2: Free-intercept WLS with 2-pass Huber IRLS (half-life ~8.3m, λ = 12m)
  const solveWls = weights => {
    let sw = 0, swx = 0, swy = 0;
    for (let i = 0; i < win.length; i++) {
      sw += weights[i];
      swx += weights[i] * win[i].x;
      swy += weights[i] * win[i].y;
    }
    if (sw <= 1e-9) return {a: originBg, v: 0, sxx: 0, sw: 0};
    const mx = swx / sw;
    const my = swy / sw;
    let sxx = 0, sxy = 0;
    for (let i = 0; i < win.length; i++) {
      const dx = win[i].x - mx;
      sxx += weights[i] * dx * dx;
      sxy += weights[i] * dx * (win[i].y - my);
    }
    const v = sxx > 1e-6 ? sxy / sxx : 0;
    const a = my - v * mx;
    return {a, v, sxx, sw};
  };

  const baseW = win.map(p => Math.exp(-p.ageMin / 12));
  const pass1 = solveWls(baseW);
  const HUBER_DELTA = 0.35;
  const huberW = win.map((p, i) => {
    const r = Math.abs(p.y - (pass1.a + pass1.v * p.x));
    const h = r <= HUBER_DELTA ? 1 : HUBER_DELTA / r;
    return baseW[i] * h;
  });
  const fit = solveWls(huberW);

  // Layer 2b: Recent 20-min Theil-Sen median pairwise slope guard against single-point spikes
  const win20 = win.filter(p => p.ageMin <= 20.5);
  const pairSlopes = [];
  for (let i = 0; i < win20.length; i++) {
    for (let j = i + 1; j < win20.length; j++) {
      const dx = win20[j].x - win20[i].x;
      if (dx >= 4) pairSlopes.push((win20[j].y - win20[i].y) / dx);
    }
  }
  let vObsRaw = fit.v;
  if (pairSlopes.length >= 3) {
    const vMed20 = medianOf(pairSlopes);
    // Blend WLS with median slope and clamp divergence so a single outlier cannot hijack slope
    vObsRaw = clamp(0.6 * fit.v + 0.4 * vMed20, vMed20 - 0.035, vMed20 + 0.035);
  }
  const observedSlopePerMin = clamp(vObsRaw, -0.18, 0.18);

  // Layer 3: Noise estimation & SNR Kalman shrinkage
  let wr2 = 0, sw2 = 0;
  for (let i = 0; i < win.length; i++) {
    const r = win[i].y - (fit.a + fit.v * win[i].x);
    wr2 += huberW[i] * r * r;
    sw2 += huberW[i] * huberW[i];
  }
  const noiseVar = (fit.sw > 1e-9 ? wr2 / fit.sw : 0) + 0.08 * 0.08;
  const nEff = sw2 > 1e-9 ? (fit.sw * fit.sw) / sw2 : 1;
  const dofFactor = Math.max(0.35, (nEff - 1.5) / Math.max(1, nEff));
  let slopeSe = fit.sxx > 1e-6 ? Math.sqrt(noiseVar / (fit.sxx * dofFactor)) : 0.05;
  // Endpoint shock penalty: if latest reading jumps far off the robust line, widen SE(v)
  const endShock = Math.abs(originBg - fit.a);
  if (endShock > 0.22) {
    slopeSe *= 1 + (endShock - 0.22) * 3.5;
  }

  // Strictly causal prior physical velocity (ev.at < originAt), including Bergman -S_G*(G0 - Gb)
  const sg = eff.glucoseEffectivenessPerMin ?? 0;
  const gb = Number.isFinite(baselineBg) ? baselineBg : 7.5;
  const priorIns = insulinEvents.filter(e => e.at < originAt);
  const priorCarbs = carbEvents.filter(e => e.at < originAt);
  const priorEffects = effectEvents.filter(e => e.at < originAt);
  const g5 = predictGaussianBetween(originAt, originAt + 5 * MINUTE, originBg, priorIns, priorCarbs, eff, priorEffects);
  const modelSlopePerMin = g5.meanDelta / 5 - sg * (originBg - gb);
  const rawRes = clamp(observedSlopePerMin - modelSlopePerMin, -0.15, 0.15);

  const snrGain = rawRes !== 0 ? (rawRes * rawRes) / (rawRes * rawRes + (1.4 * slopeSe) ** 2) : 0;
  const residualSlopePerMin = rawRes * snrGain;

  // Layer 4: Decouple fast visual-tangent momentum (tanh-saturated, τ=14m) from slow persistent
  // endogenous drift E(t) estimated strictly causally over the prior 75 minutes (τ=70m).
  let confirmedSteps = 0;
  const dir = Math.sign(observedSlopePerMin);
  if (dir !== 0 && Math.abs(observedSlopePerMin) >= 0.012) {
    for (let i = win.length - 1; i >= 1; i--) {
      const dx = win[i].x - win[i - 1].x;
      if (dx < 2.5) continue;
      const dy = win[i].y - win[i - 1].y;
      if (dy * dir > 0 && Math.abs(dy) >= 0.04) confirmedSteps++;
      else break;
    }
  }

  let slowDriftPerMin = 0;
  const prev75At = originAt - 75 * MINUTE;
  const prev75Bg = interpolateActual(sortedPts, prev75At, 12);
  if (prev75Bg !== null) {
    const actual75 = originBg - prev75Bg;
    const midBg75 = 0.5 * (originBg + prev75Bg);
    const phys75 = predictGaussianBetween(prev75At, originAt, prev75Bg, priorIns, priorCarbs, eff).meanDelta -
      sg * (midBg75 - gb) * 75;
    const unexp75PerMin = (actual75 - phys75) / 75;
    // Shrink slow endogenous drift gently; persistent historical carb/insulin mismatches are now absorbed by reconcileFutureEvents
    if (Math.abs(unexp75PerMin) >= 0.006) {
      slowDriftPerMin = clamp(unexp75PerMin * 0.18, -0.02, 0.02);
    }
  }

  // Split so total initial derivative at Δt=0 equals residualSlopePerMin (exact C1 tangency),
  // while the fast component soft-saturates at ±1.4 mmol/L so inflection spikes cannot blow up 60–90m.
  const vLong = slowDriftPerMin;
  const vShort = clamp(residualSlopePerMin - vLong, -0.14, 0.14);
  const tauShortMin = 14;
  const tauLongMin = 35;

  return {
    observedSlopePerMin,
    modelSlopePerMin,
    residualSlopePerMin,
    vShort,
    vLong,
    tauShortMin,
    tauLongMin,
    snrGain,
    confirmedSteps,
    noiseMmolL: Math.sqrt(Math.max(0, noiseVar - 0.08 * 0.08)),
    active: Math.abs(vShort) >= 1e-4 || Math.abs(vLong) >= 1e-4,
  };
}

function applyRealtimeAdaptation(g, dtMin, rt) {
  if (!rt?.active || dtMin <= 0.1) return {...g, adaptDelta: 0};
  const rawShort = rt.vShort * rt.tauShortMin * (1 - Math.exp(-dtMin / rt.tauShortMin));
  const dShort = 1.4 * Math.tanh(rawShort / 1.4);
  const dLong = rt.vLong * rt.tauLongMin * (1 - Math.exp(-dtMin / rt.tauLongMin));
  const adaptDelta = dShort + dLong;
  const varAdapt = (0.45 * adaptDelta) ** 2;
  const baseRawVar = (g.varBreakdown?.cgm ?? 0) + (g.varBreakdown?.process ?? 0) +
    (g.varBreakdown?.insulin ?? 0) + (g.varBreakdown?.carb ?? 0);
  const scaleSq = baseRawVar > 1e-9 ? (g.std * g.std) / baseRawVar : 1;
  const nextStd = clamp(Math.sqrt(g.std * g.std + varAdapt * scaleSq), 0.08, 5.5);
  return {
    ...g,
    meanDelta: g.meanDelta + adaptDelta,
    adaptDelta,
    std: nextStd,
    varBreakdown: {
      ...(g.varBreakdown ?? {}),
      adapt: round3(varAdapt),
    },
  };
}

function ageTailCredibility(evAt, originAt, graceMin, tauMin, minW) {
  const ageMin = (originAt - evAt) / MINUTE;
  if (ageMin <= graceMin) return 1.0;
  return minW + (1 - minW) * Math.exp(-(ageMin - graceMin) / tauMin);
}

/**
 * Closed-loop Bayesian posterior reconciliation of historical already-absorbing events:
 * Compares the prior 90-min causal physics delta against observed CGM change to shrink
 * unmaterialized carb/FPU tails (e.g., phantom high-fat spikes hours after a meal) and
 * soften aging event tails, while keeping brand-new / simulated counterfactual actions at exact 1.0x.
 */
function reconcileFutureEvents({sortedPts, originAt, originBg, insulinEvents, carbEvents, effectEvents = [], eff, baselineBg = 7.5}) {
  const winMin = 90;
  const winStart = originAt - winMin * MINUTE;
  const gStart = interpolateActual(sortedPts, winStart, 12);
  let carbCred = 1.0;
  let insCred = 1.0;

  if (gStart !== null) {
    const sg = eff.glucoseEffectivenessPerMin ?? 0;
    const gb = Number.isFinite(baselineBg) ? baselineBg : 7.5;
    const priorIns = insulinEvents.filter(e => e.at < originAt);
    const priorCarbs = carbEvents.filter(e => e.at < originAt);
    const priorEffects = effectEvents.filter(e => e.at < originAt);
    const dp = predictGaussianBetween(winStart, originAt, gStart, priorIns, priorCarbs, eff, priorEffects);
    const predDelta = dp.meanDelta - sg * (0.5 * (originBg + gStart) - gb) * winMin;
    const residual = (originBg - gStart) - predDelta;
    const Jc = dp.carbDelta;
    const Ji = dp.insDelta;
    const S = (0.45 * Jc) ** 2 + (0.22 * Ji) ** 2 + 0.85 ** 2;
    if (Jc > 0.2) carbCred = clamp(1 + ((0.45 * 0.45 * Jc) / S) * residual, 0.15, 1.35);
    if (Ji < -0.2) insCred = clamp(1 + ((0.22 * 0.22 * Ji) / S) * residual, 0.45, 1.35);
  }

  const adjCarbs = carbEvents.map(ev => {
    const ageMin = (originAt - ev.at) / MINUTE;
    if (ageMin <= 20) return ev;
    const m = carbCred * ageTailCredibility(ev.at, originAt, 20, 40, 0.25);
    return {...ev, carbsG: ev.carbsG * m, fpuCarbsG: (ev.fpuCarbsG || 0) * m};
  });
  const adjIns = insulinEvents.map(ev => {
    const ageMin = (originAt - ev.at) / MINUTE;
    if (ageMin <= 20 || String(ev.type || '').startsWith('Simulated')) return ev;
    const m = insCred * ageTailCredibility(ev.at, originAt, 20, 45, 0.30);
    return {...ev, insulinU: ev.insulinU * m};
  });

  return {insulinEvents: adjIns, carbEvents: adjCarbs, carbCred: round2(carbCred), insCred: round2(insCred)};
}

/**
 * Computes:
 * 1) Window backtest expected Gaussian curve (`replayPoints`) anchored at first CGM reading
 * 2) Future Gaussian forecast curve (`futurePoints`) extending `futureMinutes` beyond latest CGM reading
 * 3) Window metrics (MAE, RMSE, Bias, Gaussian NLL, 68%/90% coverage)
 */
export function computePredictedCurve({
  points = [],
  insulin = [],
  basal = [],
  carbs = [],
  customEvents = [],
  profile = null,
  deviceProfile = null,
  params = DEFAULT_PREDICTION_PARAMS,
  windowStartAt = null,
  endAt = null,
  futureMinutes = 60,
  stepMinutes = 5,
} = {}) {
  const sortedPts = (Array.isArray(points) ? points : [])
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL))
    .slice()
    .sort((a, b) => a.at - b.at);

  const eff = buildEffectiveModel(profile, params, deviceProfile);
  const latestAt = endAt ?? sortedPts.at(-1)?.at ?? Date.now();
  const startAt = windowStartAt ?? (latestAt - 3 * HOUR);
  const visiblePts = sortedPts.filter(p => p.at >= startAt && p.at <= latestAt);

  if (!visiblePts.length) {
    return {
      replayPoints: [],
      futurePoints: [],
      metrics: {mae: null, rmse: null, bias: null, nll: null, coverage68: null, coverage90: null, sampleCount: 0},
      effective: eff,
      eventCounts: {bolusCount: 0, carbCount: 0, basalDeltaCount: 0},
    };
  }

  const events = normalizeEvents(insulin, basal, carbs, eff.scheduledBasalUph, latestAt, eff.schedule?.basal, customEvents);
  const anchor = visiblePts[0];
  const lastActual = visiblePts.at(-1);
  const stepMs = Math.max(5, stepMinutes) * MINUTE;

  const replayMinutes = Math.max(0, (lastActual.at - anchor.at) / MINUTE);
  const replayGb = estimateCausalBaselineGlucose(sortedPts, anchor.at, eff.baselineGlucoseMmolL);
  const replayTraj = integrateBergmanTrajectory({
    originAt: anchor.at,
    originBg: anchor.mmolL,
    futureMinutes: replayMinutes,
    stepMinutes: Math.max(5, stepMinutes),
    insulinEvents: events.insulinEvents,
    carbEvents: events.carbEvents,
    effectEvents: events.effectEvents,
    eff,
    rt: null,
    baselineBg: replayGb,
  });

  const replayPoints = [];
  let sumAbs = 0;
  let sumSq = 0;
  let sumBias = 0;
  let sumNll = 0;
  let hit68 = 0;
  let hit90 = 0;
  let matched = 0;

  for (let i = 0; i < replayTraj.length; i++) {
    const step = replayTraj[i];
    const actual = interpolateActual(visiblePts, step.at, 12);
    const residual = actual !== null ? round2(actual - step.meanBg) : null;
    if (residual !== null && step.at > anchor.at && step.std > 0) {
      sumAbs += Math.abs(residual);
      sumSq += residual * residual;
      sumBias += residual;
      const z = residual / step.std;
      sumNll += 0.5 * (LN_2PI + 2 * Math.log(step.std) + z * z);
      if (Math.abs(z) <= 1.0) hit68++;
      if (Math.abs(z) <= Z90) hit90++;
      matched++;
    }
    replayPoints.push(gaussianPoint(step.at, step.meanBg, step.std, {
      actualMmolL: actual !== null ? round1(actual) : null,
      residualMmolL: residual,
    }));
  }

  const futurePoints = [];
  let realtimeState = null;
  if (futureMinutes > 0 && lastActual) {
    const futureGb = estimateCausalBaselineGlucose(sortedPts, lastActual.at, eff.baselineGlucoseMmolL);
    const rec = reconcileFutureEvents({
      sortedPts,
      originAt: lastActual.at,
      originBg: lastActual.mmolL,
      insulinEvents: events.insulinEvents,
      carbEvents: events.carbEvents,
      effectEvents: events.effectEvents,
      eff,
      baselineBg: futureGb,
    });
    const rt = estimateRealtimeState(sortedPts, lastActual.at, lastActual.mmolL, rec.insulinEvents, rec.carbEvents, eff, futureGb, events.effectEvents);
    realtimeState = {
      observedSlopeMmolPerHr: round2(rt.observedSlopePerMin * 60),
      modelSlopeMmolPerHr: round2(rt.modelSlopePerMin * 60),
      residualSlopeMmolPerHr: round2(rt.residualSlopePerMin * 60),
      baselineGlucoseMmolL: round2(futureGb),
      carbCredibility: rec.carbCred,
      insulinCredibility: rec.insCred,
      snrGain: round2(rt.snrGain),
      confirmedSteps: rt.confirmedSteps,
      noiseMmolL: round2(rt.noiseMmolL),
      tauShortMinutes: rt.tauShortMin,
      tauLongMinutes: round1(rt.tauLongMin),
    };
    const traj = integrateBergmanTrajectory({
      originAt: lastActual.at,
      originBg: lastActual.mmolL,
      futureMinutes,
      stepMinutes: Math.max(5, stepMinutes),
      insulinEvents: rec.insulinEvents,
      carbEvents: rec.carbEvents,
      effectEvents: events.effectEvents,
      eff,
      rt,
      baselineBg: futureGb,
    });
    for (let i = 0; i < traj.length; i++) {
      const p = traj[i];
      futurePoints.push(gaussianPoint(p.at, p.meanBg, p.std, {
        insDelta: p.insDelta,
        carbDelta: p.carbDelta,
        basalDelta: p.basalDelta,
        adaptDelta: p.adaptDelta,
        varBreakdown: p.varBreakdown,
      }));
    }
  }

  return {
    replayPoints,
    futurePoints,
    realtimeState,
    anchorAt: anchor.at,
    lastActualAt: lastActual.at,
    metrics: {
      mae: matched ? round2(sumAbs / matched) : null,
      rmse: matched ? round2(Math.sqrt(sumSq / matched)) : null,
      bias: matched ? round2(sumBias / matched) : null,
      nll: matched ? round2(sumNll / matched) : null,
      coverage68: matched ? round2(hit68 / matched) : null,
      coverage90: matched ? round2(hit90 / matched) : null,
      sampleCount: matched,
    },
    effective: eff,
    eventCounts: {
      bolusCount: events.bolusCount,
      carbCount: events.carbCount,
      basalDeltaCount: events.basalDeltaCount,
    },
  };
}

function localPeriodOf(ms) {
  // Approximate Asia/Shanghai (+08:00) without heavy Intl formatting inside tight optimization loops
  const h = (new Date(ms + 8 * HOUR).getUTCHours() + 24) % 24;
  if (h < 6) return 'night';
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'evening';
}

const TIME_BLOCKS = ['00:00-04:00', '04:00-08:00', '08:00-12:00', '12:00-18:00', '18:00-24:00'];

function localTimeBlockOf(ms) {
  const h = (new Date(ms + 8 * HOUR).getUTCHours() + 24) % 24;
  if (h < 4) return '00:00-04:00';
  if (h < 8) return '04:00-08:00';
  if (h < 12) return '08:00-12:00';
  if (h < 18) return '12:00-18:00';
  return '18:00-24:00';
}

/**
 * Evaluates rolling 30/60/90m Gaussian forecast windows across history, computing:
 * - Gaussian NLL, Winsorized/3σ-gated NLL, MAE, RMSE, Bias
 * - Empirical 68% and 90% confidence band coverage (PICP)
 * - 3σ outlier count (suspected unlogged carbs/activity/sensor compression)
 * - Category breakdown (fasting / postMeal / correction) & circadian period breakdown
 */
export function evaluateRollingWindows({
  points = [],
  insulin = [],
  basal = [],
  carbs = [],
  profile = null,
  deviceProfile = null,
  params = DEFAULT_PREDICTION_PARAMS,
  horizonMinutes = 90,
  strideMinutes = 30,
  causal = false,
} = {}) {
  const sortedPts = (Array.isArray(points) ? points : [])
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL))
    .slice()
    .sort((a, b) => a.at - b.at);

  const eff = buildEffectiveModel(profile, params, deviceProfile);
  if (sortedPts.length < 6) {
    return {
      mae: null, rmse: null, bias: null, nll: null, gatedNll: null,
      coverage68: null, coverage90: null, outlierCount: 0,
      windowCount: 0, sampleCount: 0,
      categories: {fasting: null, postMeal: null, correction: null},
      byPeriod: {night: null, morning: null, afternoon: null, evening: null},
      byTimeBlock: Object.fromEntries(TIME_BLOCKS.map(k => [k, null])),
      worstWindows: [],
      effective: eff,
    };
  }

  const endAt = sortedPts.at(-1).at;
  const startAt = sortedPts[0].at;
  const events = normalizeEvents(insulin, basal, carbs, eff.scheduledBasalUph, endAt, eff.schedule?.basal);
  const strideMs = strideMinutes * MINUTE;
  const horizonMs = horizonMinutes * MINUTE;

  const evalOffsets = [30, 60, 90].filter(m => m <= horizonMinutes);
  let totalAbs = 0;
  let totalSq = 0;
  let totalBias = 0;
  let totalNll = 0;
  let totalGatedNll = 0;
  let hit68 = 0;
  let hit90 = 0;
  let outlierCount = 0;
  let sampleCount = 0;
  let windowCount = 0;

  const mkBucket = () => ({abs: 0, bias: 0, nll: 0, hit90: 0, n: 0});
  const mkBlockBucket = () => ({abs: 0, bias: 0, nll: 0, hit90: 0, n: 0, byCat: {fasting: {bias: 0, n: 0}, postMeal: {bias: 0, n: 0}, correction: {bias: 0, n: 0}}});
  const catBuckets = {fasting: mkBucket(), postMeal: mkBucket(), correction: mkBucket()};
  const periodBuckets = {night: mkBucket(), morning: mkBucket(), afternoon: mkBucket(), evening: mkBucket()};
  const timeBlockBuckets = Object.fromEntries(TIME_BLOCKS.map(k => [k, mkBlockBucket()]));
  const windowSummaries = [];

  for (let anchorAt = startAt; anchorAt <= endAt - 30 * MINUTE; anchorAt += strideMs) {
    const anchorBg = interpolateActual(sortedPts, anchorAt, 10);
    if (anchorBg === null) continue;

    let wAbs = 0;
    let wBias = 0;
    let wNll = 0;
    let wHit90 = 0;
    let wN = 0;
    let endPred = null;
    let endStd = null;
    let endActual = null;
    let endOffset = 0;
    let maxAbsZ = 0;

    const anchorGb = estimateCausalBaselineGlucose(sortedPts, anchorAt, eff.baselineGlucoseMmolL);
    let winIns = events.insulinEvents;
    let winCarbs = events.carbEvents;
    let rt = null;
    if (causal) {
      winIns = events.insulinEvents.filter(e => e.at <= anchorAt);
      winCarbs = events.carbEvents.filter(e => e.at <= anchorAt);
      rt = estimateRealtimeState(sortedPts, anchorAt, anchorBg, winIns, winCarbs, eff, anchorGb);
    }
    const maxOff = evalOffsets.at(-1) ?? 0;
    const traj = maxOff > 0 ? integrateBergmanTrajectory({
      originAt: anchorAt,
      originBg: anchorBg,
      futureMinutes: maxOff,
      stepMinutes: 30,
      insulinEvents: winIns,
      carbEvents: winCarbs,
      eff,
      rt,
      baselineBg: anchorGb,
    }) : [];

    for (const offMin of evalOffsets) {
      const targetAt = anchorAt + offMin * MINUTE;
      if (targetAt > endAt) continue;
      const actual = interpolateActual(sortedPts, targetAt, 10);
      if (actual === null) continue;
      const stepPt = traj.find(p => Math.abs(p.at - targetAt) < MINUTE);
      if (!stepPt) continue;
      const pred = clamp(stepPt.meanBg, 2.0, 26.0);
      const err = actual - pred;
      const std = Math.max(0.2, stepPt.std);
      const z = err / std;
      const absZ = Math.abs(z);
      const gatedZ = Math.min(absZ, 3.0); // 3σ gating prevents unlogged meals from corrupting params
      const nll = 0.5 * (LN_2PI + 2 * Math.log(std) + z * z);
      const gatedNll = 0.5 * (LN_2PI + 2 * Math.log(std) + gatedZ * gatedZ);

      wAbs += Math.abs(err);
      wBias += err;
      wNll += nll;
      if (absZ <= Z90) { wHit90++; hit90++; }
      if (absZ <= 1.0) hit68++;
      if (absZ > 3.0) outlierCount++;
      if (absZ > maxAbsZ) maxAbsZ = absZ;
      wN++;

      totalAbs += Math.abs(err);
      totalSq += err * err;
      totalBias += err;
      totalNll += nll;
      totalGatedNll += gatedNll;
      sampleCount++;
      endPred = pred;
      endStd = std;
      endActual = actual;
      endOffset = offMin;
    }
    if (!wN) continue;
    windowCount++;

    const hasCarbs = events.carbEvents.some(c => c.at >= anchorAt - 90 * MINUTE && c.at <= anchorAt + horizonMs);
    const hasBolus = (Array.isArray(insulin) ? insulin : []).some(b =>
      Number.isFinite(b?.at) && Number(b?.insulinU) > 0 && b.at >= anchorAt - 120 * MINUTE && b.at <= anchorAt + horizonMs);
    const category = hasCarbs ? 'postMeal' : (hasBolus ? 'correction' : 'fasting');
    const period = localPeriodOf(anchorAt);
    const timeBlock = localTimeBlockOf(anchorAt);

    for (const bucket of [catBuckets[category], periodBuckets[period], timeBlockBuckets[timeBlock]]) {
      bucket.abs += wAbs;
      bucket.bias += wBias;
      bucket.nll += wNll;
      bucket.hit90 += wHit90;
      bucket.n += wN;
    }
    if (timeBlockBuckets[timeBlock]?.byCat?.[category]) {
      timeBlockBuckets[timeBlock].byCat[category].bias += wBias;
      timeBlockBuckets[timeBlock].byCat[category].n += wN;
    }

    windowSummaries.push({
      at: anchorAt,
      horizonMinutes: endOffset,
      category,
      period,
      startMmolL: round1(anchorBg),
      predictedMmolL: round1(endPred),
      stdMmolL: round2(endStd),
      actualMmolL: round1(endActual),
      errorMmolL: round2(endActual - endPred),
      zScore: endStd ? round2((endActual - endPred) / endStd) : null,
      outlier3Sigma: maxAbsZ > 3.0,
      mae: round2(wAbs / wN),
    });
  }

  const fmtBucket = b => b.n ? {
    mae: round2(b.abs / b.n),
    bias: round2(b.bias / b.n),
    nll: round2(b.nll / b.n),
    coverage90: round2(b.hit90 / b.n),
    sampleCount: b.n,
  } : null;

  const worstWindows = windowSummaries
    .filter(w => Math.abs(w.errorMmolL) >= 1.2 || w.outlier3Sigma)
    .sort((a, b) => Math.abs(b.errorMmolL) - Math.abs(a.errorMmolL))
    .slice(0, 4);

  return {
    mae: sampleCount ? round2(totalAbs / sampleCount) : null,
    rmse: sampleCount ? round2(Math.sqrt(totalSq / sampleCount)) : null,
    bias: sampleCount ? round2(totalBias / sampleCount) : null,
    nll: sampleCount ? round2(totalNll / sampleCount) : null,
    gatedNll: sampleCount ? round2(totalGatedNll / sampleCount) : null,
    coverage68: sampleCount ? round2(hit68 / sampleCount) : null,
    coverage90: sampleCount ? round2(hit90 / sampleCount) : null,
    outlierCount,
    windowCount,
    sampleCount,
    categories: {
      fasting: fmtBucket(catBuckets.fasting),
      postMeal: fmtBucket(catBuckets.postMeal),
      correction: fmtBucket(catBuckets.correction),
    },
    byPeriod: {
      night: fmtBucket(periodBuckets.night),
      morning: fmtBucket(periodBuckets.morning),
      afternoon: fmtBucket(periodBuckets.afternoon),
      evening: fmtBucket(periodBuckets.evening),
    },
    byTimeBlock: Object.fromEntries(TIME_BLOCKS.map(k => {
      const b = timeBlockBuckets[k];
      if (!b.n) return [k, null];
      const catSummary = {};
      for (const ck of ['fasting', 'postMeal', 'correction']) {
        if (b.byCat[ck].n > 0) catSummary[ck + 'Bias'] = round2(b.byCat[ck].bias / b.byCat[ck].n);
      }
      return [k, {...fmtBucket(b), ...catSummary}];
    })),
    worstWindows,
    effective: eff,
  };
}

/**
 * MAP Gaussian NLL calibration with 3σ outlier gating + temperature-scaled variance calibration.
 * 1) Optimizes physiological mean parameters (basalDrift, ISF, CR, carbAbsorption, insulinPeak)
 *    under 3σ-gated heteroscedastic NLL + prior regularization.
 * 2) Calibrates `varianceScale` under exact Gaussian NLL so empirical 68%/90% coverage is honest.
 */
export function fitPredictionParams({
  points = [],
  insulin = [],
  basal = [],
  carbs = [],
  profile = null,
  deviceProfile = null,
  currentParams = DEFAULT_PREDICTION_PARAMS,
  causal = false,
} = {}) {
  const cur = normalizePredictionParams(currentParams);
  const currentMetrics = evaluateRollingWindows({points, insulin, basal, carbs, profile, deviceProfile, params: cur, causal});

  if (!currentMetrics.sampleCount || currentMetrics.sampleCount < 6) {
    return {
      currentParams: cur,
      currentMetrics,
      recommendedParams: cur,
      recommendedMetrics: currentMetrics,
      maeImprovement: 0,
      nllImprovement: 0,
      improved: false,
      confidence: 'low',
      findings: ['近 24 小时连续血糖采样点不足，暂无法拟合高斯分布参数。'],
      summary: '数据不足，保持当前系数。',
    };
  }

  const hasBolus = (Array.isArray(insulin) ? insulin : []).some(b => Number(b?.insulinU) > 0) ||
    (Array.isArray(basal) ? basal : []).some(b => Number(b?.duration) > 0);
  const hasCarbs = (Array.isArray(carbs) ? carbs : []).some(c => Number(c?.carbsG) > 0);

  const meanObjective = candidate => {
    const ev = evaluateRollingWindows({points, insulin, basal, carbs, profile, deviceProfile, params: candidate, causal});
    if (!ev.sampleCount || !Number.isFinite(ev.gatedNll)) return Infinity;
    // Prior regularization keeps sparse/noisy fits physically reasonable
    const reg =
      0.16 * Math.pow(candidate.isfMultiplier - 1.0, 2) +
      0.16 * Math.pow(candidate.crMultiplier - 1.0, 2) +
      0.20 * Math.pow(candidate.basalDriftMmolPerHour, 2) +
      0.05 * Math.pow((candidate.carbAbsorptionMinutes - 180) / 120, 2) +
      0.04 * Math.pow((candidate.insulinPeakMinutes - 65) / 30, 2);
    return ev.gatedNll + reg;
  };

  let best = {...cur};
  let bestScore = meanObjective(best);

  const searchMeanAxis = (key, values) => {
    for (const val of values) {
      const cand = normalizePredictionParams({...best, [key]: val});
      const s = meanObjective(cand);
      if (s + 1e-4 < bestScore) {
        best = cand;
        bestScore = s;
      }
    }
  };

  for (let pass = 0; pass < 2; pass++) {
    searchMeanAxis('basalDriftMmolPerHour', [-0.8, -0.5, -0.3, -0.15, 0, 0.15, 0.3, 0.5, 0.8]);
    if (hasBolus) {
      searchMeanAxis('isfMultiplier', [0.65, 0.75, 0.85, 0.92, 1.0, 1.08, 1.15, 1.25, 1.4]);
    }
    if (hasCarbs) {
      searchMeanAxis('crMultiplier', [0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.35]);
      searchMeanAxis('carbAbsorptionMinutes', [120, 150, 180, 210, 240, 270]);
    }
  }
  searchMeanAxis('basalDriftMmolPerHour', [best.basalDriftMmolPerHour - 0.1, best.basalDriftMmolPerHour, best.basalDriftMmolPerHour + 0.1]);
  if (hasBolus) {
    searchMeanAxis('isfMultiplier', [best.isfMultiplier - 0.05, best.isfMultiplier, best.isfMultiplier + 0.05]);
    searchMeanAxis('insulinPeakMinutes', [50, 60, 65, 75, 85]);
  }
  if (hasCarbs) searchMeanAxis('crMultiplier', [best.crMultiplier - 0.05, best.crMultiplier, best.crMultiplier + 0.05]);

  // Step 2: Temperature-scale varianceScale to minimize gated Gaussian NLL for honest 68%/90% intervals
  let bestVar = best.varianceScale;
  let bestVarScore = Infinity;
  for (const scale of [0.55, 0.7, 0.85, 1.0, 1.15, 1.3, 1.5, 1.75, 2.0]) {
    const cand = normalizePredictionParams({...best, varianceScale: scale});
    const ev = evaluateRollingWindows({points, insulin, basal, carbs, profile, deviceProfile, params: cand, causal});
    if (!ev.sampleCount || !Number.isFinite(ev.gatedNll)) continue;
    const score = ev.gatedNll + 0.06 * Math.pow(Math.log(scale), 2);
    if (score + 1e-4 < bestVarScore) {
      bestVarScore = score;
      bestVar = scale;
    }
  }
  best = normalizePredictionParams({...best, varianceScale: bestVar});

  const recommendedMetrics = evaluateRollingWindows({points, insulin, basal, carbs, profile, deviceProfile, params: best, causal});
  const maeImprovement = round2((currentMetrics.mae ?? 0) - (recommendedMetrics.mae ?? 0));
  const nllImprovement = round2((currentMetrics.nll ?? 0) - (recommendedMetrics.nll ?? 0));
  const improved = maeImprovement >= 0.06 || nllImprovement >= 0.08;
  const finalParams = improved ? best : cur;
  const finalMetrics = improved ? recommendedMetrics : currentMetrics;

  const findings = [];
  const cats = currentMetrics.categories;
  if (cats.fasting && Math.abs(cats.fasting.bias) >= 0.4) {
    findings.push(cats.fasting.bias > 0
      ? `空腹/基础时段实际比预期平均偏高 +${cats.fasting.bias} mmol/L，提示基础率略偏低。`
      : `空腹/基础时段实际比预期平均偏低 ${cats.fasting.bias} mmol/L，提示基础率略偏高。`);
  }
  if (cats.correction && Math.abs(cats.correction.bias) >= 0.5) {
    findings.push(cats.correction.bias > 0
      ? `校正大剂量后实际比预期偏高 +${cats.correction.bias} mmol/L，当前胰岛素起效弱于标称敏感度。`
      : `校正大剂量后实际比预期偏低 ${cats.correction.bias} mmol/L，当前胰岛素起效强于标称敏感度。`);
  }
  if (cats.postMeal && Math.abs(cats.postMeal.bias) >= 0.5) {
    findings.push(cats.postMeal.bias > 0
      ? `餐后时段实际比预期偏高 +${cats.postMeal.bias} mmol/L，可适当收紧碳水比或核对漏记碳水。`
      : `餐后时段实际比预期偏低 ${cats.postMeal.bias} mmol/L，餐前胰岛素可能偏足或吸收偏慢。`);
  }
  if (currentMetrics.coverage90 != null) {
    const pct90 = Math.round(currentMetrics.coverage90 * 100);
    if (pct90 < 75) findings.push(`90% 置信带实际仅覆盖 ${pct90}%（预测方差偏乐观），建议调宽方差缩放至 ${finalParams.varianceScale}×。`);
    else if (pct90 > 97 && currentMetrics.sampleCount >= 18) findings.push(`90% 置信带覆盖率达 ${pct90}%（方差偏保守），可适度收窄至 ${finalParams.varianceScale}×。`);
  }
  if (currentMetrics.outlierCount > 0) {
    findings.push(`检测到 ${currentMetrics.outlierCount} 个 3σ 离群点（疑似未记录进食/运动或传感器抖动），拟合时已自动门控降权。`);
  }
  if (!findings.length) {
    findings.push(`近 24 小时高斯预测整体校准良好（MAE ${currentMetrics.mae} · NLL ${currentMetrics.nll} · 90% 覆盖 ${Math.round((currentMetrics.coverage90 ?? 0) * 100)}%）。`);
  }

  const confidence = currentMetrics.windowCount >= 18 ? 'high' : currentMetrics.windowCount >= 8 ? 'medium' : 'low';
  const summary = improved
    ? `高斯 NLL 拟合可将误差从 ${currentMetrics.mae} 降至 ${finalMetrics.mae} mmol/L（NLL ${currentMetrics.nll}→${finalMetrics.nll}）：ISF ${finalParams.isfMultiplier}×、CR ${finalParams.crMultiplier}×、基础漂移 ${finalParams.basalDriftMmolPerHour >= 0 ? '+' : ''}${finalParams.basalDriftMmolPerHour}/h、方差缩放 ${finalParams.varianceScale}×。`
    : `当前高斯模型已较校准（MAE ${currentMetrics.mae} · 90%覆盖 ${Math.round((currentMetrics.coverage90 ?? 0) * 100)}%），暂无需大幅调整。`;

  return {
    currentParams: cur,
    currentMetrics,
    recommendedParams: finalParams,
    recommendedMetrics: finalMetrics,
    maeImprovement: improved ? maeImprovement : 0,
    nllImprovement: improved ? nllImprovement : 0,
    improved,
    confidence,
    findings,
    summary,
  };
}

/**
 * Glucose Balance Sheet Reconciliation ("血糖平账"):
 * Compares observed ΔBG over `[now - windowMinutes, now]` against the sum of all known physical
 * events (meals/FPU, boluses, temp basals, exercise, stress, Bergman reversion) AND any active
 * AI-inferred reconciliation hypotheses (`inferred: true`), surfacing:
 *  - Exact ledger decomposition (`actualDeltaMmolL` vs `confirmedTotalMmolL` vs `reconciledTotalMmolL`)
 *  - Unexplained gap (`rawResidualMmolL`, `residualMmolL`) and its temporal shape (`pattern`)
 *  - Physics-grounded candidate hypotheses so the Agent can reason & reconcile before forecasting.
 */
export function reconcileBalanceSheet({
  points = [],
  insulin = [],
  basal = [],
  carbs = [],
  customEvents = [],
  profile = null,
  deviceProfile = null,
  params = DEFAULT_PREDICTION_PARAMS,
  nowAt = null,
  windowMinutes = 150,
} = {}) {
  const sortedPts = (Array.isArray(points) ? points : [])
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL))
    .slice()
    .sort((a, b) => a.at - b.at);
  const eff = buildEffectiveModel(profile, params, deviceProfile);
  const now = Number.isFinite(nowAt) ? nowAt : (sortedPts.at(-1)?.at ?? Date.now());
  const winMin = clamp(Number(windowMinutes) || 150, 45, 360);
  const winStart = now - winMin * MINUTE;

  // Smoothed start & end BG so a single noisy CGM point never creates a fake gap
  const meanNear = (targetAt, halfSpanMin = 10) => {
    const near = sortedPts.filter(p => Math.abs(p.at - targetAt) <= halfSpanMin * MINUTE);
    if (!near.length) return interpolateActual(sortedPts, targetAt, 15);
    return near.reduce((s, p) => s + p.mmolL, 0) / near.length;
  };
  const startBg = meanNear(winStart, 10);
  const endBg = meanNear(now, 8);
  const midAt = now - 60 * MINUTE;
  const midBg = meanNear(midAt, 10);

  if (startBg === null || endBg === null) {
    return {
      available: false,
      status: 'insufficient_data',
      windowMinutes: winMin,
      headline: '近段 CGM 读数不足，暂无法核账',
      summary: '缺少起止血糖读数，暂不计算账面差额。',
      ledger: null,
      pattern: 'insufficient_data',
      activeInferredEvents: [],
      suggestedHypotheses: [],
    };
  }

  const actualDelta = endBg - startBg;
  const confirmedOnlyCustom = (Array.isArray(customEvents) ? customEvents : []).filter(e => !e?.inferred);
  const inferredOnlyCustom = (Array.isArray(customEvents) ? customEvents : []).filter(e => Boolean(e?.inferred));

  const confirmedEv = normalizeEvents(insulin, basal, carbs, eff.scheduledBasalUph, now, eff.schedule?.basal, confirmedOnlyCustom);
  const inferredNorm = normalizeCustomEvents(inferredOnlyCustom);

  // Separate bolus vs temp-basal contributions cleanly
  const bolusOnly = (Array.isArray(insulin) ? insulin : [])
    .filter(r => Number.isFinite(r?.at) && Number(r?.insulinU) > 0)
    .map(r => ({at: r.at, insulinU: Number(r.insulinU)}));
  const basalDeltas = expandTempBasalDeltas(basal, eff.scheduledBasalUph, now, eff.schedule?.basal);

  const deltaInsulin = (list, t0, t1) => {
    let sum = 0;
    for (const ev of list) {
      if (ev.at >= t1 || ev.at + eff.diaMin * MINUTE <= t0) continue;
      const f1 = insulinFractionActed((t1 - ev.at) / MINUTE, eff.insulinPeakMinutes, eff.diaMin);
      const f0 = insulinFractionActed((t0 - ev.at) / MINUTE, eff.insulinPeakMinutes, eff.diaMin);
      sum -= ev.insulinU * eff.isfAt(ev.at) * (f1 - f0);
    }
    return sum;
  };
  const deltaCarbs = (list, t0, t1) => {
    let sum = 0;
    for (const ev of list) {
      if (ev.at >= t1 || ev.at + Math.max(eff.carbAbsorptionMinutes * 2.2, 420) * MINUTE <= t0) continue;
      const perG = eff.carbImpactAt(ev.at);
      const f1 = carbFractionAbsorbedMeal((t1 - ev.at) / MINUTE, eff.carbAbsorptionMinutes, ev.carbsG, {absorptionType: ev.absorptionType});
      const f0 = carbFractionAbsorbedMeal((t0 - ev.at) / MINUTE, eff.carbAbsorptionMinutes, ev.carbsG, {absorptionType: ev.absorptionType});
      sum += ev.carbsG * perG * (f1 - f0);
      if (ev.fpuCarbsG > 0) {
        sum += ev.fpuCarbsG * perG * (fpuFractionAbsorbed((t1 - ev.at) / MINUTE) - fpuFractionAbsorbed((t0 - ev.at) / MINUTE));
      }
    }
    return sum;
  };
  const deltaEffects = (list, kindFilter, t0, t1) => {
    let sum = 0;
    for (const ev of list) {
      if (kindFilter && ev.kind !== kindFilter) continue;
      const fn = ev.kind === 'exercise' ? exerciseFractionActed : stressFractionActed;
      const f1 = fn((t1 - ev.at) / MINUTE, ev.durationMin);
      const f0 = fn((t0 - ev.at) / MINUTE, ev.durationMin);
      sum += ev.totalDeltaMmolL * (f1 - f0);
    }
    return sum;
  };

  // Bergman natural reversion integral: -S_G * ∫ (G(t) - G_b) dt
  const sg = eff.glucoseEffectivenessPerMin ?? 0;
  const gb = estimateCausalBaselineGlucose(sortedPts, now, eff.baselineGlucoseMmolL);
  let bergmanPull = 0;
  if (sg > 1e-9) {
    const step = 10;
    for (let t = winStart; t < now; t += step * MINUTE) {
      const dt = Math.min(step, (now - t) / MINUTE);
      const g = interpolateActual(sortedPts, t + (dt * MINUTE) / 2, 15);
      if (g !== null) bergmanPull -= sg * (g - gb) * dt;
    }
  }

  const mealDelta = deltaCarbs(confirmedEv.carbEvents, winStart, now);
  const bolusDelta = deltaInsulin(bolusOnly, winStart, now);
  const tempBasalDelta = deltaInsulin(basalDeltas, winStart, now) + eff.basalDriftMmolPerHour * (winMin / 60);
  const exerciseDelta = deltaEffects(confirmedEv.effectEvents, 'exercise', winStart, now);
  const stressDelta = deltaEffects(confirmedEv.effectEvents, 'stress', winStart, now);
  const confirmedTotal = mealDelta + bolusDelta + tempBasalDelta + exerciseDelta + stressDelta + bergmanPull;

  const inferredCarbDelta = deltaCarbs(inferredNorm.extraCarbs, winStart, now);
  const inferredEffDelta = deltaEffects(inferredNorm.effectEvents, null, winStart, now);
  const inferredDelta = inferredCarbDelta + inferredEffDelta;
  const reconciledTotal = confirmedTotal + inferredDelta;

  const rawResidual = actualDelta - confirmedTotal;
  const residual = actualDelta - reconciledTotal;

  // Recent 60m residual to detect sudden impulse vs steady long drift
  let recent60Residual = null;
  if (midBg !== null) {
    const act60 = endBg - midBg;
    const mod60 = deltaCarbs(confirmedEv.carbEvents, midAt, now)
      + deltaInsulin(bolusOnly, midAt, now)
      + deltaInsulin(basalDeltas, midAt, now)
      + eff.basalDriftMmolPerHour
      + deltaEffects(confirmedEv.effectEvents, null, midAt, now)
      + deltaCarbs(inferredNorm.extraCarbs, midAt, now)
      + deltaEffects(inferredNorm.effectEvents, null, midAt, now);
    recent60Residual = round2(act60 - mod60);
  }

  // Classify active AI-inferred reconciliation items touching this window or future
  const activeInferredEvents = [
    ...inferredNorm.extraCarbs.map(e => ({
      id: e.id, kind: e.kind, at: e.at, label: e.food || `${Math.round(e.carbsG)}g`,
      carbsG: e.carbsG, absorptionType: e.absorptionType, confidence: e.confidence ?? 'medium', reason: e.reason ?? '',
      windowDeltaMmolL: round2(deltaCarbs([e], winStart, now)),
    })),
    ...inferredNorm.effectEvents.map(e => ({
      id: e.id, kind: e.kind, at: e.at, label: e.label,
      durationMin: e.durationMin, intensity: e.intensity, confidence: e.confidence ?? 'medium', reason: e.reason ?? '',
      windowDeltaMmolL: round2(deltaEffects([e], null, winStart, now)),
    })),
  ].filter(e => Math.abs(e.windowDeltaMmolL) >= 0.05 || (now - e.at <= 180 * MINUTE && e.at <= now + 30 * MINUTE));

  // Pattern diagnosis on remaining `residual` (and on `rawResidual` if already reconciled)
  const hasMeal75to240 = confirmedEv.carbEvents.some(c => {
    const age = (now - c.at) / MINUTE;
    return age >= 75 && age <= 240;
  });
  const recentBoluses3h = bolusOnly.filter(b => b.at >= now - 180 * MINUTE && b.at <= now - 25 * MINUTE);
  const recentBolusSum3h = recentBoluses3h.reduce((s, b) => s + b.insulinU, 0);
  const isImpulseSurge = recent60Residual != null && recent60Residual >= 0.9 && recent60Residual >= residual * 0.55;

  let pattern = 'balanced';
  const suggestedHypotheses = [];
  const impactPerG = Math.max(0.08, eff.carbImpactAt(now));

  if (Math.abs(residual) < 1.0 && (recent60Residual == null || Math.abs(recent60Residual) < 1.1)) {
    pattern = activeInferredEvents.length > 0 && Math.abs(rawResidual) >= 1.0 ? 'reconciled_by_ai' : 'balanced';
  } else if (residual >= 1.0 || (recent60Residual != null && recent60Residual >= 1.1)) {
    const gap = Math.max(residual, recent60Residual ?? 0);
    const estCarbsG = Math.round(clamp(gap / (impactPerG * 0.72), 10, 80) / 5) * 5;
    if (recentBoluses3h.length >= 2 && recentBolusSum3h >= 1.5 && endBg >= 10.0 && !isImpulseSurge) {
      pattern = 'insulin_resistance_or_site';
      suggestedHypotheses.push({
        kind: 'stress',
        label: '胰岛素吸收偏弱/应激抵抗',
        intensity: gap >= 2.2 ? 'vigorous' : 'moderate',
        durationMin: 180,
        rationale: `近3h已打 ${recentBolusSum3h.toFixed(1)}U 但实测仍比账面高 +${gap.toFixed(1)} mmol/L，需警惕部位吸收不良或应激抵抗（避免盲目堆针）。`,
      });
    } else if (hasMeal75to240 && !isImpulseSurge) {
      pattern = 'delayed_meal_or_fpu';
      suggestedHypotheses.push({
        kind: 'meal',
        label: '餐后迟发吸收/脂蛋白波',
        carbsG: estCarbsG,
        absorptionType: 'high_fat',
        offsetMin: 60,
        rationale: `餐后 1.5–4h 账面偏高 +${gap.toFixed(1)} mmol/L，符合高脂/慢碳迟发升糖特征（折合约 ${estCarbsG}g 慢吸收碳水）。`,
      });
    } else if (isImpulseSurge) {
      pattern = 'unlogged_fast_carbs';
      suggestedHypotheses.push({
        kind: 'meal',
        label: '疑似未录加餐/饮品',
        carbsG: estCarbsG,
        absorptionType: 'fast',
        offsetMin: 30,
        rationale: `近1小时实测比账面多涨 +${(recent60Residual ?? gap).toFixed(1)} mmol/L，呈快速脉冲上冲，折合约 ${estCarbsG}g 快碳。`,
      });
    } else {
      pattern = 'basal_deficit_or_stress';
      suggestedHypotheses.push({
        kind: 'stress',
        label: '基础漂移/黎明/压力升糖',
        intensity: gap >= 2.2 ? 'vigorous' : 'moderate',
        durationMin: 180,
        rationale: `近 ${(winMin / 60).toFixed(1)}h 持续慢漂高于账面 +${gap.toFixed(1)} mmol/L，更像基础率偏低或应激升糖。`,
      });
    }
  } else {
    const dropGap = Math.abs(Math.min(residual, recent60Residual ?? 0));
    pattern = 'unlogged_activity_or_overest_carbs';
    const estDur = dropGap >= 2.2 ? 45 : 30;
    suggestedHypotheses.push({
      kind: 'exercise',
      label: '疑似未记活动消耗',
      intensity: dropGap >= 2.5 ? 'moderate' : 'light',
      durationMin: estDur,
      offsetMin: 40,
      rationale: `实测比账面多降 -${dropGap.toFixed(1)} mmol/L，可能是未记录的步行/活动，或前餐碳水高估/胰岛素更敏感。`,
    });
  }

  let status = 'balanced';
  if (Math.abs(residual) < 1.0 && (recent60Residual == null || Math.abs(recent60Residual) < 1.1)) {
    status = activeInferredEvents.length > 0 && Math.abs(rawResidual) >= 0.8 ? 'reconciled_by_ai' : 'balanced';
  } else if (residual > 0 || (recent60Residual != null && recent60Residual > 0)) {
    status = 'unreconciled_high';
  } else {
    status = 'unreconciled_low';
  }

  const fmtS = v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}`;
  const patternLabels = {
    balanced: '账面已平',
    reconciled_by_ai: 'AI 已平账',
    unlogged_fast_carbs: '疑似未录快碳/零食',
    delayed_meal_or_fpu: '疑似餐后迟发/脂蛋白波',
    insulin_resistance_or_site: '疑似吸收受阻/胰岛素抵抗',
    basal_deficit_or_stress: '疑似基础偏低/应激慢漂',
    unlogged_activity_or_overest_carbs: '疑似未记活动或碳水高估',
  };

  let headline = '';
  if (status === 'balanced') {
    headline = `账面已平（近${(winMin / 60).toFixed(1)}h 实测 ${fmtS(actualDelta)} ≈ 账面 ${fmtS(reconciledTotal)}）`;
  } else if (status === 'reconciled_by_ai') {
    const names = activeInferredEvents.map(e => e.label).slice(0, 2).join('、');
    headline = `AI 已平账（明账差额 ${fmtS(rawResidual)} → 平账后 ${fmtS(residual)} · ${names}）`;
  } else {
    headline = `账面差额 ${fmtS(residual)} mmol/L（${patternLabels[pattern]}）`;
  }

  return {
    available: true,
    status,
    pattern,
    patternLabel: patternLabels[pattern] ?? pattern,
    windowMinutes: winMin,
    startAt: winStart,
    nowAt: now,
    startBgMmolL: round1(startBg),
    endBgMmolL: round1(endBg),
    actualDeltaMmolL: round2(actualDelta),
    ledger: {
      mealDeltaMmolL: round2(mealDelta),
      bolusDeltaMmolL: round2(bolusDelta),
      basalDeltaMmolL: round2(tempBasalDelta),
      exerciseDeltaMmolL: round2(exerciseDelta),
      stressDeltaMmolL: round2(stressDelta),
      bergmanPullMmolL: round2(bergmanPull),
      confirmedTotalMmolL: round2(confirmedTotal),
      inferredDeltaMmolL: round2(inferredDelta),
      reconciledTotalMmolL: round2(reconciledTotal),
    },
    rawResidualMmolL: round2(rawResidual),
    residualMmolL: round2(residual),
    recent60ResidualMmolL: recent60Residual,
    activeInferredEvents,
    suggestedHypotheses,
    headline,
  };
}
