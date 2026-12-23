const MINUTE = 60_000;
export const MAX_LINEAR_FORECAST_MIN = 20;
const MAX_LINEAR_SLOPE_PER_MIN = 0.10; // ±6.0 mmol/L/h physiological short-range slope cap
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
const round2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 : null;

function fitSegmentOLS(seg) {
  const n = seg.length;
  const t0 = seg[0].at;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const x = (seg[i].at - t0) / MINUTE;
    const y = seg[i].mmolL;
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
  }
  const denom = n * sxx - sx * sx;
  const slope = denom > 1e-6 ? (n * sxy - sx * sy) / denom : 0;
  const ic = (sy - slope * sx) / n;
  let maxRes = 0;
  for (let i = 0; i < n; i++) {
    const r = Math.abs(seg[i].mmolL - (ic + slope * ((seg[i].at - t0) / MINUTE)));
    if (r > maxRes) maxRes = r;
  }
  return {slope, ic, maxRes, t0};
}

/**
 * Finds the maximal backward connected CGM block whose points all lie within
 * ±eps mmol/L of a single OLS line, gracefully grouping flat oscillations
 * while breaking cleanly at genuine trend changes.
 */
export function computeTubeConnectedBlock(points = [], {
  endAt = null,
  eps = 0.30,
  maxLookbackMin = 60,
  maxGapMin = 16,
} = {}) {
  const sorted = (Array.isArray(points) ? points : [])
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL) && (!Number.isFinite(endAt) || p.at <= endAt))
    .slice()
    .sort((a, b) => a.at - b.at);
  const n = sorted.length;
  const endPt = sorted.at(-1) ?? null;
  if (n < 2 || !endPt || (endPt.at - sorted[n - 2].at) / MINUTE > maxGapMin) {
    return {
      seg: endPt ? [endPt] : [],
      dir: 0,
      slopePerMin: 0,
      slopePerHr: 0,
      runMin: 0,
      runPts: endPt ? 1 : 0,
      startAt: endPt?.at ?? null,
      startBg: endPt ? round1(endPt.mmolL) : null,
      endAt: endPt?.at ?? null,
      endBg: endPt ? round1(endPt.mmolL) : null,
      runDelta: 0,
      ols: {slope: 0, ic: endPt?.mmolL ?? 0, maxRes: 0, t0: endPt?.at ?? 0},
      eps,
    };
  }
  let bestStart = n - 2;
  let bestFit = fitSegmentOLS(sorted.slice(bestStart));
  for (let s = n - 3; s >= 0; s--) {
    if ((sorted[s + 1].at - sorted[s].at) / MINUTE > maxGapMin) break;
    if ((endPt.at - sorted[s].at) / MINUTE > maxLookbackMin) break;
    const fit = fitSegmentOLS(sorted.slice(s));
    if (fit.maxRes > eps) break;
    bestStart = s;
    bestFit = fit;
  }
  const seg = sorted.slice(bestStart);
  const slopePerMin = clamp(bestFit.slope, -0.24, 0.24);
  const slopePerHr = round2(slopePerMin * 60);
  const runMin = (endPt.at - seg[0].at) / MINUTE;
  return {
    seg,
    dir: Math.abs(slopePerMin * 60) < 0.2 ? 0 : Math.sign(slopePerMin),
    slopePerMin,
    slopePerHr,
    runMin: Math.round(runMin),
    runPts: seg.length,
    startAt: seg[0].at,
    startBg: round1(seg[0].mmolL),
    endAt: endPt.at,
    endBg: round1(endPt.mmolL),
    runDelta: round2(endPt.mmolL - seg[0].mmolL),
    ols: bestFit,
    eps,
  };
}

/**
 * Classifies a regime shift between a prior stable Tube connected block and
 * the current Tube connected block into reversal_up/down or breakout_surge/drop.
 */
export function classifyTubeBreakout(prevBlock, currBlock) {
  if (!prevBlock || !currBlock) return null;
  const prevS = Number(prevBlock.slopePerHr);
  const currS = Number(currBlock.slopePerHr);
  const rMin = Number(currBlock.runMin) || 0;
  const dM = Number(currBlock.runDelta) || 0;
  if (!Number.isFinite(prevS) || !Number.isFinite(currS)) return null;
  const prevFlat = Math.abs(prevS) < 1.0;
  const deltaSlope = currS - prevS;
  if (!prevFlat && Math.sign(currS) === -Math.sign(prevS) &&
      ((rMin >= 15 && Math.abs(dM) >= 0.7 && Math.abs(currS) >= 1.5) ||
       (rMin >= 10 && Math.abs(dM) >= 0.9 && Math.abs(currS) >= 2.4))) {
    return currS < 0 ? 'reversal_down' : 'reversal_up';
  }
  if (prevFlat && Math.abs(deltaSlope) >= 2.5 &&
      ((rMin >= 10 && Math.abs(dM) >= 0.8 && Math.abs(currS) >= 2.6) ||
       (rMin >= 15 && Math.abs(dM) >= 0.9 && Math.abs(currS) >= 2.2))) {
    return currS > 0 ? 'breakout_surge' : 'breakout_drop';
  }
  return null;
}

/**
 * Simple short-range linear extrapolation (≤ 20 min only; slope capped at ±6 mmol/L/h).
 * Returns null beyond `maxHorizonMin` so no long-range linear extrapolation is produced.
 */
export function evaluateTrendAt(forecast, at) {
  if (!forecast || !Number.isFinite(at)) return null;
  const {endAt, endBg, v0PerMin, maxHorizonMin = MAX_LINEAR_FORECAST_MIN} = forecast;
  if (!Number.isFinite(endAt) || !Number.isFinite(endBg) || !Number.isFinite(v0PerMin)) return null;
  const m = Math.max(0, (at - endAt) / MINUTE);
  if (maxHorizonMin > 0 && m > maxHorizonMin) return null;
  const slope = clamp(v0PerMin, -MAX_LINEAR_SLOPE_PER_MIN, MAX_LINEAR_SLOPE_PER_MIN);
  return round1(clamp(endBg + slope * m, 2.2, 24.0));
}

export function computeTrendForecast({
  points = [],
  endAt = null,
  futureMinutes = 15,
  stepMinutes = 5,
  tubeEps = 0.30,
} = {}) {
  const total = clamp(Math.max(0, futureMinutes), 0, MAX_LINEAR_FORECAST_MIN);
  const block = computeTubeConnectedBlock(points, {endAt, eps: tubeEps});
  if (block.endAt == null || block.endBg == null) {
    return {futurePoints: [], fitPoints: [], tubePoints: [], tangent: null, trendRun: block, endAt: null, endBg: null, futureMinutes: total};
  }
  const g0 = block.seg.at(-1)?.mmolL ?? block.endBg;
  const withinNoise = Math.abs(block.slopePerHr) < 0.6 || (block.runMin <= 12 && Math.abs(block.runDelta) <= 0.25);
  const v0 = withinNoise ? 0 : clamp(block.slopePerMin, -MAX_LINEAR_SLOPE_PER_MIN, MAX_LINEAR_SLOPE_PER_MIN);
  const tubePoints = block.seg.map(pt => ({
    at: pt.at,
    mmolL: round2(block.ols.ic + block.ols.slope * ((pt.at - block.ols.t0) / MINUTE)),
  }));
  const fitPoints = block.seg.map(pt => ({
    at: pt.at,
    mmolL: round2(clamp(g0 + v0 * ((pt.at - block.endAt) / MINUTE), 2.0, 26.0)),
  }));
  const futurePoints = [];
  const step = Math.max(1, stepMinutes);
  const spec = {endAt: block.endAt, endBg: g0, v0PerMin: v0, maxHorizonMin: MAX_LINEAR_FORECAST_MIN};

  for (let m = 0; m <= total; m += step) {
    const ptAt = block.endAt + m * MINUTE;
    futurePoints.push({at: ptAt, mmolL: evaluateTrendAt(spec, ptAt)});
  }
  if (total > 0 && total % step !== 0) {
    const ptAt = block.endAt + total * MINUTE;
    futurePoints.push({at: ptAt, mmolL: evaluateTrendAt(spec, ptAt)});
  }
  const trendRun = {
    dir: Math.abs(v0 * 60) < 0.2 ? 0 : Math.sign(v0),
    slopePerMin: v0,
    slopePerHr: round2(v0 * 60),
    runMin: block.runMin,
    runPts: block.runPts,
    startAt: block.startAt,
    startBg: block.startBg,
    endAt: block.endAt,
    endBg: block.endBg,
    runDelta: block.runDelta,
    eps: block.eps,
  };
  return {
    futurePoints,
    fitPoints,
    tubePoints,
    tangent: {
      v0PerMin: v0,
      v0PerHr: round2(v0 * 60),
      model: 'tube_linear_20m',
      tubeEps,
      maxHorizonMin: MAX_LINEAR_FORECAST_MIN,
    },
    trendRun,
    endAt: block.endAt,
    endBg: round1(g0),
    futureMinutes: total,
  };
}
