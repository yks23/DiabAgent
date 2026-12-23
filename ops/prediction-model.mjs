import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {appendFile, mkdir, readFile, rm} from 'node:fs/promises';
import {atomicWrite} from '../harness/src/goal-platform.mjs';
import {
  DEFAULT_PREDICTION_PARAMS,
  computePredictedCurve,
  evaluateRollingWindows,
  extractBaseProfile,
  fitPredictionParams,
  normalizePredictionParams,
} from '../harness/goal-console/glucose-prediction.js';
import {postWorkspaceNote, recordWorkspaceAction} from '../private/native-runtime/src/goal-workspace-coordination.mjs';

const FALLBACK_MODELS = ['deepseek-v4.1-flash-1017', 'qwen3.8-flash', 'glm-5.3-flash'];
const MAX_HISTORY = 20;
const MAX_SESSION_MESSAGES = 30;

const safeId = id => String(id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
const modelFile = (dir, workspaceId) => path.join(dir, `${safeId(workspaceId)}.model.json`);
const sessionFile = (dir, workspaceId) => path.join(dir, `${safeId(workspaceId)}.session.json`);
const forecast30mFile = (dir, workspaceId) => path.join(dir, `${safeId(workspaceId)}.forecasts30m.jsonl`);

function nearestActualPoint(points, targetAt, maxDistMs = 6 * 60_000) {
  let best = null;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!Number.isFinite(p?.at) || !Number.isFinite(p?.mmolL)) continue;
    const d = Math.abs(p.at - targetAt);
    if (d <= maxDistMs && (!best || d < best.d)) best = {d, point: p};
  }
  return best ? best.point : null;
}

function localHourCn(ms) {
  return (new Date(ms + 8 * 3_600_000).getUTCHours() + 24) % 24;
}

function recentSlope(points, at) {
  const recent = points.filter(p => p.at <= at && p.at >= at - 20 * 60_000);
  if (recent.length < 2) return null;
  const first = recent[0];
  const last = recent.at(-1);
  const dtMin = (last.at - first.at) / 60_000;
  if (dtMin < 4) return null;
  return Math.round(((last.mmolL - first.mmolL) / dtMin) * 1000) / 1000;
}

function extractLoop30mPred(overview) {
  const dec = overview?.loopUpload?.enacted ?? overview?.loopUpload?.suggested;
  const preds = dec?.predictions;
  if (!preds || typeof preds !== 'object') return null;
  for (const key of ['COB', 'UAM', 'IOB', 'ZT']) {
    const vals = preds[key]?.values;
    if (Array.isArray(vals) && Number.isFinite(vals[6]) && vals[6] > 0) {
      return Math.round((vals[6] / 18) * 10) / 10;
    }
  }
  return null;
}

export async function summarizeForecastTelemetry(dir, workspaceId, {days = 7, now = Date.now()} = {}) {
  let raw = '';
  try { raw = await readFile(forecast30mFile(dir, workspaceId), 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (!raw) {
    return {
      days, totalRecorded: 0, resolved30m: 0, clean30m: 0,
      mae30m: null, bias30m: null, nll30m: null,
      coverage68: null, coverage90: null, outlierCount: 0,
    };
  }
  const since = now - days * 24 * 3_600_000;
  let totalRecorded = 0;
  const outcomes30 = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type === 'outcome') {
      if (row.horizonMin === 30 && Number.isFinite(row.targetAt) && row.targetAt >= since) {
        outcomes30.push(row);
      }
    } else if (Number.isFinite(row?.madeAt) && row.madeAt >= since) {
      totalRecorded++;
    }
  }
  const clean = outcomes30.filter(o => !o.hadInterveningCarbs && !o.hadInterveningBolus);
  const evalSet = clean.length >= 4 ? clean : outcomes30;
  if (!evalSet.length) {
    return {
      days, totalRecorded, resolved30m: outcomes30.length, clean30m: clean.length,
      mae30m: null, bias30m: null, nll30m: null,
      coverage68: null, coverage90: null, outlierCount: 0,
    };
  }
  const LN_2PI = Math.log(2 * Math.PI);
  let sumAbs = 0, sumBias = 0, sumNll = 0, hit68 = 0, hit90 = 0, outliers = 0;
  for (const o of evalSet) {
    const err = Number(o.errorMmolL);
    const std = Math.max(0.2, Number(o.predictedStdMmolL) || 0.6);
    const z = err / std;
    sumAbs += Math.abs(err);
    sumBias += err;
    sumNll += 0.5 * (LN_2PI + 2 * Math.log(std) + z * z);
    if (o.in68) hit68++;
    if (o.in90) hit90++;
    if (o.outlier3Sigma) outliers++;
  }
  const n = evalSet.length;
  const r2 = v => Math.round(v * 100) / 100;
  return {
    days,
    totalRecorded,
    resolved30m: outcomes30.length,
    clean30m: clean.length,
    mae30m: r2(sumAbs / n),
    bias30m: r2(sumBias / n),
    nll30m: r2(sumNll / n),
    coverage68: r2(hit68 / n),
    coverage90: r2(hit90 / n),
    outlierCount: outliers,
  };
}

export async function recordForecast30mSnapshot(dir, workspaceId, overview, savedModel) {
  const trend = overview?.trend;
  const pts = Array.isArray(trend?.points) ? trend.points : [];
  const latest = pts.at(-1);
  if (!latest || !Number.isFinite(latest.at) || !Number.isFinite(latest.mmolL)) return null;

  const paramsSnapshot = normalizePredictionParams(savedModel ?? DEFAULT_PREDICTION_PARAMS);
  const curve = computePredictedCurve({
    points: pts,
    insulin: trend.insulin ?? [],
    basal: trend.basal ?? [],
    carbs: trend.carbs ?? [],
    profile: overview?.profile ?? null,
    deviceProfile: overview?.deviceProfile ?? null,
    params: paramsSnapshot,
    windowStartAt: latest.at - 3 * 3_600_000,
    endAt: latest.at,
    futureMinutes: 90,
  });
  const f30 = curve.futurePoints?.find(p => p.at >= latest.at + 28 * 60_000) ?? curve.futurePoints?.at(-1);
  const f60 = curve.futurePoints?.find(p => p.at >= latest.at + 58 * 60_000) ?? curve.futurePoints?.at(-1);
  if (!f30 || !Number.isFinite(f30.mmolL)) return null;

  // Read recent ledger to dedupe and auto-resolve matured past predictions
  let raw = '';
  try { raw = await readFile(forecast30mFile(dir, workspaceId), 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }

  const pendingPreds = [];
  const resolvedKeys = new Set();
  let dup = false;
  const cutoff = latest.at - 26 * 3_600_000;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type === 'outcome') {
      resolvedKeys.add(`${row.madeAt}:${row.horizonMin}`);
    } else if (Number.isFinite(row?.madeAt)) {
      if (Math.abs(row.madeAt - latest.at) < 4 * 60_000) dup = true;
      if (row.madeAt >= cutoff) pendingPreds.push(row);
    }
  }

  const linesToAppend = [];
  const boluses = Array.isArray(trend.insulin) ? trend.insulin : [];
  const carbs = Array.isArray(trend.carbs) ? trend.carbs : [];
  const basals = Array.isArray(trend.basal) ? trend.basal : [];

  // 1. Resolve matured 30m & 60m predictions with ground-truth CGM + intervening-event flags
  for (const pred of pendingPreds) {
    for (const [horizonMin, targetAt, predMean, predStd] of [
      [30, pred.targetAt, pred.predictedMmolL, pred.predictedStdMmolL ?? 0.6],
      [60, pred.target60At, pred.predicted60mMmolL, pred.predicted60mStdMmolL ?? 0.9],
    ]) {
      if (!Number.isFinite(targetAt) || !Number.isFinite(predMean)) continue;
      if (targetAt > latest.at - 2 * 60_000) continue;
      const rKey = `${pred.madeAt}:${horizonMin}`;
      if (resolvedKeys.has(rKey)) continue;
      const actualPt = nearestActualPoint(pts, targetAt, 6 * 60_000);
      if (!actualPt) continue;
      const err = Math.round((actualPt.mmolL - predMean) * 100) / 100;
      const std = Math.max(0.2, Number(predStd) || 0.6);
      const z = Math.round((err / std) * 100) / 100;
      const hadInterveningBolus = boluses.some(b => b.at > pred.madeAt + 60_000 && b.at < targetAt - 60_000 && Number(b.insulinU) >= 0.3);
      const hadInterveningCarbs = carbs.some(c => c.at > pred.madeAt + 60_000 && c.at < targetAt - 60_000 && Number(c.carbsG) >= 5);
      resolvedKeys.add(rKey);
      linesToAppend.push(JSON.stringify({
        type: 'outcome',
        madeAt: pred.madeAt,
        horizonMin,
        targetAt,
        actualMmolL: actualPt.mmolL,
        predictedMmolL: predMean,
        predictedStdMmolL: std,
        errorMmolL: err,
        zScore: z,
        in68: Math.abs(z) <= 1.0,
        in90: Math.abs(z) <= 1.645,
        outlier3Sigma: Math.abs(z) > 3.0,
        hadInterveningBolus,
        hadInterveningCarbs,
        regime: pred.features?.regime ?? 'unknown',
        localHour: pred.localHour ?? localHourCn(pred.madeAt),
        resolvedAt: Date.now(),
      }));
    }
  }

  // 2. Append new rich Gaussian prediction checkpoint (deduped to >=4 min spacing)
  const bolusLast2hU = Math.round(boluses.filter(b => b.at <= latest.at && b.at >= latest.at - 2 * 3_600_000)
    .reduce((s, b) => s + (Number(b.insulinU) || 0), 0) * 100) / 100;
  const carbsLast2hG = Math.round(carbs.filter(c => c.at <= latest.at && c.at >= latest.at - 2 * 3_600_000)
    .reduce((s, c) => s + (Number(c.carbsG) || 0), 0) * 10) / 10;
  const tempBasalActive = basals.some(b => b.at <= latest.at && b.at + (Number(b.duration) || 0) * 60_000 > latest.at);
  const regime = carbsLast2hG > 0 ? 'postMeal' : (bolusLast2hU > 0 ? 'correction' : 'fasting');

  const snapshot = {
    type: 'prediction',
    madeAt: latest.at,
    targetAt: latest.at + 30 * 60_000,
    target60At: latest.at + 60 * 60_000,
    localHour: localHourCn(latest.at),
    baselineMmolL: latest.mmolL,
    recentSlopeMmolPerMin: recentSlope(pts, latest.at),
    predictedMmolL: f30.mmolL,
    predictedStdMmolL: f30.stdMmolL,
    low68: f30.low68,
    high68: f30.high68,
    low90: f30.low90,
    high90: f30.high90,
    pHypo30m: f30.pHypo,
    predicted60mMmolL: f60?.mmolL ?? null,
    predicted60mStdMmolL: f60?.stdMmolL ?? null,
    pHypo60m: f60?.pHypo ?? null,
    varianceSources30m: f30.varBreakdown ?? null,
    features: {
      insDelta30m: f30.insDelta ?? 0,
      carbDelta30m: f30.carbDelta ?? 0,
      basalDelta30m: f30.basalDelta ?? 0,
      bolusLast2hU,
      carbsLast2hG,
      iobReportedU: overview?.estimates?.iob?.value ?? null,
      cobReportedG: overview?.estimates?.cob?.value ?? null,
      tempBasalActive,
      regime,
    },
    loopPredicted30mMmolL: extractLoop30mPred(overview),
    paramsSnapshot: {
      isfMultiplier: paramsSnapshot.isfMultiplier,
      crMultiplier: paramsSnapshot.crMultiplier,
      basalDriftMmolPerHour: paramsSnapshot.basalDriftMmolPerHour,
      carbAbsorptionMinutes: paramsSnapshot.carbAbsorptionMinutes,
      insulinPeakMinutes: paramsSnapshot.insulinPeakMinutes,
      varianceScale: paramsSnapshot.varianceScale,
    },
  };
  if (!dup) linesToAppend.push(JSON.stringify(snapshot));

  if (linesToAppend.length) {
    await mkdir(dir, {recursive: true, mode: 0o700});
    await appendFile(forecast30mFile(dir, workspaceId), linesToAppend.join('\n') + '\n', {mode: 0o600});
  }
  return snapshot;
}

async function readJsonOptional(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

export async function readPredictionModel(dir, workspaceId) {
  const raw = await readJsonOptional(modelFile(dir, workspaceId));
  const params = normalizePredictionParams(raw ?? DEFAULT_PREDICTION_PARAMS);
  return {
    ...params,
    updatedAt: raw?.updatedAt ?? null,
    updatedBy: raw?.updatedBy ?? null,
    note: raw?.note ?? '',
    history: Array.isArray(raw?.history) ? raw.history.slice(-MAX_HISTORY) : [],
  };
}

export async function savePredictionModel(dir, workspaceId, patch = {}, meta = {}) {
  const current = await readPredictionModel(dir, workspaceId);
  const nextParams = normalizePredictionParams({...current, ...(patch ?? {})});
  const now = new Date().toISOString();
  const by = String(meta.by || '用户').slice(0, 48);
  const reason = String(meta.reason ?? patch?.note ?? '').trim().slice(0, 200);
  const historyEntry = {
    at: now,
    by,
    reason: reason || '手动调整预测系数',
    params: nextParams,
    ...(Number.isFinite(meta.maeBefore) ? {maeBefore: meta.maeBefore} : {}),
    ...(Number.isFinite(meta.maeAfter) ? {maeAfter: meta.maeAfter} : {}),
  };
  const next = {
    ...nextParams,
    updatedAt: now,
    updatedBy: by,
    note: reason,
    history: [...(current.history ?? []), historyEntry].slice(-MAX_HISTORY),
  };
  await mkdir(dir, {recursive: true, mode: 0o700});
  await atomicWrite(modelFile(dir, workspaceId), JSON.stringify(next, null, 2) + '\n');
  return next;
}

export async function readPredictSession(dir, workspaceId) {
  const raw = await readJsonOptional(sessionFile(dir, workspaceId));
  return {
    workspaceId,
    updatedAt: raw?.updatedAt ?? null,
    messages: Array.isArray(raw?.messages) ? raw.messages.slice(-MAX_SESSION_MESSAGES) : [],
  };
}

export async function clearPredictSession(dir, workspaceId) {
  await rm(sessionFile(dir, workspaceId), {force: true}).catch(() => {});
  return {cleared: true};
}

async function savePredictSession(dir, workspaceId, messages) {
  await mkdir(dir, {recursive: true, mode: 0o700});
  const payload = {
    workspaceId,
    updatedAt: new Date().toISOString(),
    messages: messages.slice(-MAX_SESSION_MESSAGES),
  };
  await atomicWrite(sessionFile(dir, workspaceId), JSON.stringify(payload, null, 2) + '\n');
  return payload;
}

const MGDL_PER_MMOL = 18.0182;
const round2 = v => Math.round(Number(v) * 100) / 100;
const round1 = v => Math.round(Number(v) * 10) / 10;
const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function normalizeTimeStr(raw) {
  const s = String(raw ?? '00:00').trim();
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '00:00';
  const hh = Math.min(23, Math.max(0, Number(m[1])));
  const mm = Math.min(59, Math.max(0, Number(m[2])));
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function timeToMinutes(timeStr) {
  const norm = normalizeTimeStr(timeStr);
  const [hh, mm] = norm.split(':').map(Number);
  return hh * 60 + mm;
}

function normalizeScheduleEntries(entries, {min = 0.05, max = 1000, scale = 1} = {}) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const byTime = new Map();
  for (const item of entries) {
    const val = Number(item?.value);
    if (!Number.isFinite(val) || val <= 0) continue;
    const scaled = val * scale;
    if (!Number.isFinite(scaled) || scaled <= 0) continue;
    const t = normalizeTimeStr(item?.time);
    byTime.set(t, {time: t, value: clampNum(scaled, min, max)});
  }
  return [...byTime.values()].sort((a, b) => a.time.localeCompare(b.time));
}

function lookupScheduleAt(schedule, timeStr, fallback = null) {
  if (!Array.isArray(schedule) || !schedule.length) return fallback;
  const targetMin = timeToMinutes(timeStr);
  let active = schedule[0].value;
  for (const seg of schedule) {
    if (timeToMinutes(seg.time) <= targetMin) {
      active = seg.value;
    } else {
      break;
    }
  }
  return Number.isFinite(active) ? active : fallback;
}

function timeWeightedMean(schedule, fallback) {
  if (!Array.isArray(schedule) || !schedule.length) return fallback;
  const sorted = [...schedule].sort((a, b) => timeToMinutes(a.time) - timeToMinutes(b.time));
  let weightedSum = 0;
  let totalMin = 0;
  for (let i = 0; i < sorted.length; i++) {
    const startMin = i === 0 ? 0 : timeToMinutes(sorted[i].time);
    const endMin = i + 1 < sorted.length ? timeToMinutes(sorted[i + 1].time) : 1440;
    const dur = Math.max(0, endMin - startMin);
    if (dur > 0 && Number.isFinite(sorted[i].value)) {
      weightedSum += sorted[i].value * dur;
      totalMin += dur;
    }
  }
  return totalMin > 0 ? weightedSum / totalMin : fallback;
}

function ensureMidnightAnchor(entries, baseSchedule, {min, max, roundFn}) {
  if (!entries.length) return entries;
  if (entries[0].time === '00:00') return entries;
  const anchorVal = lookupScheduleAt(baseSchedule, '00:00', entries[0].value);
  return [{time: '00:00', value: roundFn(clampNum(anchorVal, min, max))}, ...entries];
}

function normalizeBaseSchedules(liveProfile, overviewProfile) {
  const lp = liveProfile?.profile ?? liveProfile;
  if (lp && typeof lp === 'object' && (Array.isArray(lp.basal) || Array.isArray(lp.isf) || Array.isArray(lp.ic))) {
    const basal = normalizeScheduleEntries(lp.basal, {min: 0.05, max: 10});
    const isf = normalizeScheduleEntries(lp.isf, {min: 5, max: 500});
    const ic = normalizeScheduleEntries(lp.ic, {min: 1, max: 200});
    const target_low = normalizeScheduleEntries(lp.target_low, {min: 60, max: 250});
    const target_high = normalizeScheduleEntries(lp.target_high, {min: 70, max: 300});
    return {
      source: 'device_relay',
      platform: liveProfile?.platform || 'unknown',
      revision: liveProfile?.revision ?? null,
      reportedAt: liveProfile?.reported_at ?? null,
      profileName: lp.profile_name || 'Active',
      displayUnits: lp.display_units || 'mmol/L',
      diaHours: Number.isFinite(Number(lp.dia_hours)) ? Number(lp.dia_hours) : null,
      basal,
      isf,
      ic,
      target_low,
      target_high,
    };
  }
  const op = overviewProfile;
  if (op && typeof op === 'object') {
    const units = String(op.units || '').toLowerCase();
    const isMmol = units.includes('mmol');
    const sensArr = Array.isArray(op.sens) ? op.sens : (Array.isArray(op.isf) ? op.isf : []);
    const sensSample = Number(sensArr[0]?.value);
    const sensScale = (isMmol || (Number.isFinite(sensSample) && sensSample > 0 && sensSample < 18)) ? MGDL_PER_MMOL : 1;
    const basal = normalizeScheduleEntries(op.basal, {min: 0.05, max: 10});
    const isf = normalizeScheduleEntries(sensArr, {min: 5, max: 500, scale: sensScale});
    const ic = normalizeScheduleEntries(op.carbratio ?? op.ic, {min: 1, max: 200});
    const target_low = normalizeScheduleEntries(op.target_low, {min: 60, max: 250, scale: sensScale});
    const target_high = normalizeScheduleEntries(op.target_high, {min: 70, max: 300, scale: sensScale});
    return {
      source: op.source || 'overview_profile',
      platform: op.platform || 'unknown',
      revision: null,
      reportedAt: op.updatedAt ?? null,
      profileName: op.name || op.profile_name || 'Default',
      displayUnits: isMmol ? 'mmol/L' : (op.units || 'mmol/L'),
      diaHours: Number.isFinite(Number(op.dia)) ? Number(op.dia) : null,
      basal,
      isf,
      ic,
      target_low,
      target_high,
    };
  }
  return null;
}

export async function fetchLiveRelayProfile(workspace, fetcher = fetch) {
  const relay = workspace?.relay;
  if (!relay?.baseUrl || !relay?.deviceId || !relay?.aiKey) {
    return {ok: false, reason: 'no_relay', data: null};
  }
  const base = relay.baseUrl.replace(/\/+$/, '');
  const dev = encodeURIComponent(relay.deviceId);
  try {
    const res = await fetcher(`${base}/api/v1/device/${dev}/profile`, {
      method: 'GET',
      headers: {'X-AI-Key': relay.aiKey, Accept: 'application/json'},
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        reason: res.status === 404 ? 'not_reported' : `http_${res.status}`,
        detail: typeof json?.detail === 'string' ? json.detail : json?.detail?.message || null,
        data: null,
      };
    }
    const data = json?.data ?? json;
    return {ok: true, status: res.status, data};
  } catch (err) {
    return {ok: false, reason: err?.name === 'TimeoutError' ? 'timeout' : 'network_error', data: null};
  }
}

function summarizeLiveProfileForTool(base) {
  if (!base) return null;
  return {
    source: base.source,
    platform: base.platform,
    profile_name: base.profileName,
    display_units: base.displayUnits,
    revision: base.revision,
    reported_at: base.reportedAt,
    dia_hours: base.diaHours,
    basal_U_per_h: base.basal.map(s => ({time: s.time, value: round2(s.value)})),
    isf_mmol_per_U: base.isf.map(s => ({time: s.time, value: round2(s.value / MGDL_PER_MMOL), mgdl: round1(s.value)})),
    ic_g_per_U: base.ic.map(s => ({time: s.time, value: round1(s.value)})),
  };
}

function computeDeltaPct(before, after) {
  if (!Number.isFinite(before) || before <= 0 || !Number.isFinite(after)) return 0;
  return Math.round(((after - before) / before) * 1000) / 10;
}

export function buildDeviceProfileProposal({
  liveProfile = null,
  overviewProfile = null,
  deviceId = null,
  currentParams = DEFAULT_PREDICTION_PARAMS,
  targetParams = null,
  damping = 0.5,
  maxStepPct = 20,
  fields = null,
  explicitOverrides = null,
  allowExactUserValues = false,
  reason = '',
} = {}) {
  const base = normalizeBaseSchedules(liveProfile, overviewProfile);
  if (!base || (!base.basal.length && !base.isf.length && !base.ic.length)) {
    return {error: '未获取到设备有效治疗配置文件（basal / isf / ic 均为空），无法生成手机调参方案。'};
  }

  const damp = clampNum(Number.isFinite(Number(damping)) ? Number(damping) : 0.5, 0.1, 1.0);
  const stepPct = clampNum(Number.isFinite(Number(maxStepPct)) ? Number(maxStepPct) : 20, 5, 30);
  const maxFrac = stepPct / 100;
  const target = normalizePredictionParams({...currentParams, ...(targetParams ?? {})});
  const allowedFields = Array.isArray(fields) && fields.length
    ? new Set(fields.map(f => String(f).toLowerCase()))
    : new Set(['isf', 'ic', 'basal']);

  const warnings = [];
  let stepClamped = false;
  let anyScheduleChanged = false;
  let usedMultiplierMode = false;
  const patch = {};
  const diffs = [];

  // Track 24h time-weighted effective factors for post-apply local model reset
  let appliedIsfFactor = 1.0;
  let appliedCrFactor = 1.0;
  let appliedBasalDeltaUph = 0.0;
  const baseIsfMmol = timeWeightedMean(base.isf, 54) / MGDL_PER_MMOL;

  const explicit = explicitOverrides && typeof explicitOverrides === 'object' ? explicitOverrides : null;

  function clampCustomSegments(entries, baseArr, {min, max, roundFn}) {
    const anchored = ensureMidnightAnchor(entries, baseArr, {min, max, roundFn});
    if (allowExactUserValues) {
      return anchored.map(s => ({time: s.time, value: roundFn(clampNum(s.value, min, max))}));
    }
    return anchored.map(s => {
      const refVal = lookupScheduleAt(baseArr, s.time, s.value);
      const lo = Math.max(min, refVal * (1 - maxFrac));
      const hi = Math.min(max, refVal * (1 + maxFrac));
      const clamped = clampNum(s.value, lo, hi);
      if (Math.abs(clamped - s.value) > Math.max(0.005, Math.abs(refVal) * 0.005)) {
        stepClamped = true;
      }
      return {time: s.time, value: roundFn(clamped)};
    });
  }

  function buildSegmentDiffs(nextArr, baseArr, {roundRaw, formatDisplay, minAbsDiff}) {
    const baseTimes = new Set(baseArr.map(b => b.time));
    const nextTimes = new Set(nextArr.map(n => n.time));
    const removedTimes = baseArr.filter(b => !nextTimes.has(b.time)).map(b => b.time);
    const addedCount = nextArr.filter(n => !baseTimes.has(n.time)).length;
    const scheduleChanged = addedCount > 0 || removedTimes.length > 0;
    const segments = nextArr.map(s => {
      const beforeVal = lookupScheduleAt(baseArr, s.time, s.value);
      const isAdded = !baseTimes.has(s.time);
      const deltaPct = computeDeltaPct(beforeVal, s.value);
      const valueChanged = Math.abs(s.value - beforeVal) >= minAbsDiff && Math.abs(deltaPct) >= 0.5;
      const segmentChange = isAdded ? 'added' : (valueChanged ? 'modified' : 'unchanged');
      return {
        time: s.time,
        before: roundRaw(beforeVal),
        after: roundRaw(s.value),
        beforeDisplay: formatDisplay(beforeVal),
        afterDisplay: formatDisplay(s.value),
        deltaPct,
        segmentChange,
      };
    });
    const hasMeaningfulChange = scheduleChanged || segments.some(r => r.segmentChange !== 'unchanged');
    return {segments, scheduleChanged, removedTimes, hasMeaningfulChange};
  }

  // 1. ISF (mg/dL canonical)
  if (allowedFields.has('isf') && base.isf.length) {
    let nextIsf = null;
    if (Array.isArray(explicit?.isf_mmol) && explicit.isf_mmol.length) {
      const norm = normalizeScheduleEntries(explicit.isf_mmol, {min: 10, max: 400, scale: MGDL_PER_MMOL});
      nextIsf = clampCustomSegments(norm, base.isf, {min: 10, max: 400, roundFn: round1});
    } else if (Array.isArray(explicit?.isf_mgdl) && explicit.isf_mgdl.length) {
      const norm = normalizeScheduleEntries(explicit.isf_mgdl, {min: 10, max: 400});
      nextIsf = clampCustomSegments(norm, base.isf, {min: 10, max: 400, roundFn: round1});
    } else if (Math.abs(target.isfMultiplier - 1) >= 0.03) {
      usedMultiplierMode = true;
      const rawFactor = target.isfMultiplier;
      const dampedFactor = 1 + (rawFactor - 1) * damp;
      const clampedFactor = clampNum(dampedFactor, 1 - maxFrac, 1 + maxFrac);
      if (Math.abs(clampedFactor - dampedFactor) > 1e-4) stepClamped = true;
      if (Math.abs(clampedFactor - 1) >= 0.02) {
        const factor = round2(clampedFactor);
        nextIsf = base.isf.map(s => ({
          time: s.time,
          value: round1(clampNum(s.value * factor, 10, 400)),
        }));
      }
    }
    if (nextIsf && nextIsf.length) {
      const built = buildSegmentDiffs(nextIsf, base.isf, {
        roundRaw: round1,
        formatDisplay: v => (v / MGDL_PER_MMOL).toFixed(2),
        minAbsDiff: 0.5,
      });
      if (built.hasMeaningfulChange) {
        patch.isf = nextIsf;
        if (built.scheduleChanged) anyScheduleChanged = true;
        const oldMean = timeWeightedMean(base.isf, baseIsfMmol * MGDL_PER_MMOL);
        const newMean = timeWeightedMean(nextIsf, oldMean);
        appliedIsfFactor = round2(clampNum(newMean / oldMean, 0.5, 2.0));
        diffs.push({
          field: 'isf',
          label: '胰岛素敏感度 ISF',
          unit: 'mmol/L/U',
          canonicalUnit: 'mg/dL/U',
          scheduleChanged: built.scheduleChanged,
          removedTimes: built.removedTimes,
          segments: built.segments,
        });
      }
    }
  }

  // 2. IC / CR (g/U)
  if (allowedFields.has('ic') && base.ic.length) {
    let nextIc = null;
    if (Array.isArray(explicit?.ic) && explicit.ic.length) {
      const norm = normalizeScheduleEntries(explicit.ic, {min: 2, max: 150});
      nextIc = clampCustomSegments(norm, base.ic, {min: 2, max: 150, roundFn: round1});
    } else if (Math.abs(target.crMultiplier - 1) >= 0.03) {
      usedMultiplierMode = true;
      const rawFactor = target.crMultiplier;
      const dampedFactor = 1 + (rawFactor - 1) * damp;
      const clampedFactor = clampNum(dampedFactor, 1 - maxFrac, 1 + maxFrac);
      if (Math.abs(clampedFactor - dampedFactor) > 1e-4) stepClamped = true;
      if (Math.abs(clampedFactor - 1) >= 0.02) {
        const factor = round2(clampedFactor);
        nextIc = base.ic.map(s => ({
          time: s.time,
          value: round1(clampNum(s.value * factor, 2, 150)),
        }));
      }
    }
    if (nextIc && nextIc.length) {
      const built = buildSegmentDiffs(nextIc, base.ic, {
        roundRaw: round1,
        formatDisplay: v => `${round1(v)}`,
        minAbsDiff: 0.2,
      });
      if (built.hasMeaningfulChange) {
        patch.ic = nextIc;
        if (built.scheduleChanged) anyScheduleChanged = true;
        const oldMean = timeWeightedMean(base.ic, 10);
        const newMean = timeWeightedMean(nextIc, oldMean);
        appliedCrFactor = round2(clampNum(newMean / oldMean, 0.5, 2.0));
        diffs.push({
          field: 'ic',
          label: '碳水比 CR',
          unit: 'g/U',
          canonicalUnit: 'g/U',
          scheduleChanged: built.scheduleChanged,
          removedTimes: built.removedTimes,
          segments: built.segments,
        });
      }
    }
  }

  // 3. Basal (U/h)
  const effectiveIsfMmol = Math.max(0.8, baseIsfMmol * appliedIsfFactor);
  if (allowedFields.has('basal') && base.basal.length) {
    let nextBasal = null;
    if (Array.isArray(explicit?.basal) && explicit.basal.length) {
      const norm = normalizeScheduleEntries(explicit.basal, {min: 0.05, max: 10});
      nextBasal = clampCustomSegments(norm, base.basal, {min: 0.05, max: 10, roundFn: round2});
    } else if (Math.abs(target.basalDriftMmolPerHour) >= 0.04) {
      usedMultiplierMode = true;
      const rawDeltaUph = target.basalDriftMmolPerHour / effectiveIsfMmol;
      const dampedDeltaUph = rawDeltaUph * damp;
      nextBasal = base.basal.map(s => {
        const rawNext = s.value + dampedDeltaUph;
        const lo = Math.max(0.05, s.value * (1 - maxFrac));
        const hi = Math.min(10, s.value * (1 + maxFrac));
        const clamped = clampNum(rawNext, lo, hi);
        if (Math.abs(clamped - rawNext) > 0.005) stepClamped = true;
        return {time: s.time, value: round2(clamped)};
      });
    }
    if (nextBasal && nextBasal.length) {
      const built = buildSegmentDiffs(nextBasal, base.basal, {
        roundRaw: round2,
        formatDisplay: v => round2(v).toFixed(2),
        minAbsDiff: 0.01,
      });
      if (built.hasMeaningfulChange) {
        patch.basal = nextBasal;
        if (built.scheduleChanged) anyScheduleChanged = true;
        const oldMean = timeWeightedMean(base.basal, 0);
        const newMean = timeWeightedMean(nextBasal, oldMean);
        appliedBasalDeltaUph = round2(newMean - oldMean);
        diffs.push({
          field: 'basal',
          label: '基础率 Basal',
          unit: 'U/h',
          canonicalUnit: 'U/h',
          scheduleChanged: built.scheduleChanged,
          removedTimes: built.removedTimes,
          segments: built.segments,
        });
      }
    }
  }

  if (!diffs.length) {
    return {
      error: '当前拟合偏差过小（单次变化不足 2% / 0.01 U/h 且未调整时间分段），无需修改手机配置文件。',
    };
  }

  if (anyScheduleChanged) {
    warnings.push('本提案包含时间分段拆分/调整（按该时刻原生效值对比变化），下发后将覆盖对应参数的 24 小时分段表。');
  }
  if (stepClamped) {
    warnings.push(`单次步长已按安全护栏限制在 ±${stepPct}% 以内，建议观察 24–48 小时后再二次微调。`);
  }
  if (damp < 0.99 && usedMultiplierMode) {
    warnings.push(`已采用 ${Math.round(damp * 100)}% 保守阻尼系数平滑过渡，避免一次调过头。`);
  }
  if (base.source !== 'device_relay') {
    warnings.push('当前基线来自 Nightscout 配置快照（非设备直报），请核对各时段原值一致后再下发。');
  }

  const cleanReason = String(reason || '').trim().slice(0, 180) ||
    `曲线复盘建议：${diffs.map(d => d.label).join(' / ')}微调`;

  return {
    proposal: {
      id: 'prop_' + randomUUID().replace(/-/g, '').slice(0, 12),
      status: 'pending_confirmation',
      createdAt: new Date().toISOString(),
      deviceId: deviceId || null,
      platform: base.platform,
      profileName: base.profileName,
      source: base.source,
      displayUnits: base.displayUnits,
      damping: usedMultiplierMode ? damp : 1,
      maxStepPct: stepPct,
      stepClamped,
      scheduleChanged: anyScheduleChanged,
      warnings,
      reason: cleanReason,
      patch,
      diffs,
      appliedFactors: {
        isfFactor: appliedIsfFactor,
        crFactor: appliedCrFactor,
        basalDeltaUph: appliedBasalDeltaUph,
        effectiveIsfMmolPerU: round2(effectiveIsfMmol),
      },
      commandId: null,
      submittedAt: null,
      completedAt: null,
      receipt: null,
      modelSynced: false,
    },
  };
}

export function computePostApplyPredictionParams(currentParams, appliedFactors = {}) {
  const cur = normalizePredictionParams(currentParams ?? DEFAULT_PREDICTION_PARAMS);
  const isfFactor = Number(appliedFactors?.isfFactor);
  const crFactor = Number(appliedFactors?.crFactor);
  const basalDeltaUph = Number(appliedFactors?.basalDeltaUph);
  const effIsf = Number(appliedFactors?.effectiveIsfMmolPerU);

  const next = {...cur};
  if (Number.isFinite(isfFactor) && isfFactor > 0.1 && Math.abs(isfFactor - 1) >= 0.01) {
    const ratio = cur.isfMultiplier / isfFactor;
    next.isfMultiplier = Math.abs(ratio - 1) < 0.03 ? 1 : round2(clampNum(ratio, 0.45, 2.0));
  }
  if (Number.isFinite(crFactor) && crFactor > 0.1 && Math.abs(crFactor - 1) >= 0.01) {
    const ratio = cur.crMultiplier / crFactor;
    next.crMultiplier = Math.abs(ratio - 1) < 0.03 ? 1 : round2(clampNum(ratio, 0.45, 2.0));
  }
  if (Number.isFinite(basalDeltaUph) && Math.abs(basalDeltaUph) >= 0.005 && Number.isFinite(effIsf) && effIsf > 0) {
    const absorbedDrift = basalDeltaUph * effIsf;
    const rawRemaining = cur.basalDriftMmolPerHour - absorbedDrift;
    if ((cur.basalDriftMmolPerHour > 0 && rawRemaining < 0) || (cur.basalDriftMmolPerHour < 0 && rawRemaining > 0)) {
      next.basalDriftMmolPerHour = 0;
    } else {
      next.basalDriftMmolPerHour = Math.abs(rawRemaining) < 0.02 ? 0 : round2(clampNum(rawRemaining, -1.5, 1.5));
    }
  }
  return normalizePredictionParams(next);
}

function buildPredictTools({hasRelay = false} = {}) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'preview_prediction_params',
        description: '用候选系数在近 24 小时真实血糖与操作历史上跑生理预测回测，返回精确的调整前后误差 MAE 与各时段（含 5 个昼夜分段）偏差，不保存。',
        parameters: {
          type: 'object',
          properties: {
            isfMultiplier: {type: 'number', description: '胰岛素敏感度倍率（0.45–2.0，1.0=按Profile，0.8=胰岛素偏弱）'},
            crMultiplier: {type: 'number', description: '碳水比倍率（0.45–2.0，0.85=餐前需更多胰岛素）'},
            basalDriftMmolPerHour: {type: 'number', description: '基础率净漂移（-1.5 至 +1.5 mmol/L/h，正值=基础偏低自然走高）'},
            carbAbsorptionMinutes: {type: 'integer', description: '碳水吸收时长（60–360 分钟，高脂高蛋白可调至 210–270）'},
            insulinPeakMinutes: {type: 'integer', description: '胰岛素起效峰值时间（35–95 分钟，默认 65）'},
            varianceScale: {type: 'number', description: '高斯方差缩放（0.4–2.5，90% 置信带覆盖率偏低时调大，偏保守时调小）'},
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_auto_fit',
        description: '对近 24 小时预测-实际残差执行坐标下降自动拟合，得出推荐的最优系数与误差改善幅度。',
        parameters: {type: 'object', properties: {}},
      },
    },
    {
      type: 'function',
      function: {
        name: 'apply_prediction_params',
        description: '保存并立即应用新的本地预测曲线校准系数到当前工作区（仅更新网页预测曲线与守护助手备忘，不会直接修改手机泵/Loop/AAPS 配置）。',
        parameters: {
          type: 'object',
          properties: {
            isfMultiplier: {type: 'number'},
            crMultiplier: {type: 'number'},
            basalDriftMmolPerHour: {type: 'number'},
            carbAbsorptionMinutes: {type: 'integer'},
            insulinPeakMinutes: {type: 'integer'},
            varianceScale: {type: 'number'},
            reason: {type: 'string', description: '简短调整原因（中文，<=100字）'},
          },
          required: ['reason'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'post_workspace_note',
        description: '将复盘得出的临时规律或患者解释（如贴片泵第3天吸收变慢、晚餐高脂延迟吸收）写入工作区共享黑板供守护助手参考。',
        parameters: {
          type: 'object',
          properties: {
            kind: {type: 'string', enum: ['patient_fact', 'handoff', 'constraint']},
            text: {type: 'string', description: '简短中文说明（<=160字）'},
            ttlMinutes: {type: 'integer', description: '有效分钟数（60–1440，默认360）'},
          },
          required: ['text'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'aaps_get_profile',
        description: '读取手机端当前生效的治疗配置文件（各时段基础率 basal、胰岛素敏感度 ISF、碳水比 CR/IC 及其时间分段），用于对比并生成手机配置修改提案。',
        parameters: {type: 'object', properties: {}},
      },
    },
    {
      type: 'function',
      function: {
        name: 'propose_device_profile_update',
        description: '生成「手机配置变更对比确认卡片」（半自动：不会直接下发，须用户在卡片点击确认后才写入手机）。支持两种模式：1) 局部时段调参或拆分/合并时间分段（传入 basal_schedule / isf_mmol_schedule / ic_schedule，须从 00:00 开始，工具会自动按每段原生效值做 ±20% 安全限幅）；2) 全天统一保守缩放（传入 isfMultiplier / crMultiplier / basalDriftMmolPerHour）。',
        parameters: {
          type: 'object',
          properties: {
            isfMultiplier: {type: 'number', description: '全天统一缩放 ISF 的目标倍率（仅在全天偏差一致时使用）'},
            crMultiplier: {type: 'number', description: '全天统一缩放 CR 的目标倍率（仅在全天各餐偏差一致时使用）'},
            basalDriftMmolPerHour: {type: 'number', description: '全天基础率净漂移 mmol/L/h（仅在全天一致漂移时使用）'},
            damping: {type: 'number', description: '保守阻尼系数（0.1–1.0，默认 0.5，仅用于全天倍率模式）'},
            maxStepPct: {type: 'number', description: '单次每段最大改动百分比（5–30，默认 20，同时约束分段模式和倍率模式）'},
            fields: {
              type: 'array',
              items: {type: 'string', enum: ['isf', 'ic', 'basal']},
              description: '只调整指定项目（默认同时评估 isf/ic/basal）',
            },
            basal_schedule: {
              type: 'array',
              description: '完整 24h 基础率分段表（单位 U/h，须含 00:00）。当偏差集中在特定时段（如黎明现象 04:00-08:00 或夜间偏低）时，用此字段只调整对应时段或新增/拆分时间段！',
              items: {
                type: 'object',
                properties: {time: {type: 'string', description: 'HH:MM，从 00:00 开始递增'}, value: {type: 'number'}},
                required: ['time', 'value'],
              },
            },
            isf_mmol_schedule: {
              type: 'array',
              description: '完整 24h ISF 分段表（单位 mmol/L/U，工具自动转 mg/dL，须含 00:00）。当仅部分时段敏感度异常或需拆分时段时使用。',
              items: {
                type: 'object',
                properties: {time: {type: 'string'}, value: {type: 'number'}},
                required: ['time', 'value'],
              },
            },
            ic_schedule: {
              type: 'array',
              description: '完整 24h 碳水比 CR 分段表（单位 g/U，须含 00:00）。例如仅早餐/晚餐后偏高时，拆分 06:00 / 11:00 / 17:00 等时段分别调整。',
              items: {
                type: 'object',
                properties: {time: {type: 'string'}, value: {type: 'number'}},
                required: ['time', 'value'],
              },
            },
            allowExactUserValues: {
              type: 'boolean',
              description: '默认 false（所有时段仍受 ±20% 安全护栏限幅）。仅当用户本人在对话中明确指定了精确目标数值时才设 true。',
            },
            reason: {type: 'string', description: '简短调参理由（中文，<=100字，如有拆分/调整分段请说明原因）'},
          },
          required: ['reason'],
        },
      },
    },
  ];
  void hasRelay;
  return tools;
}

const PREDICT_SESSION_PROMPT = `你是该控糖工作区的「预期血糖曲线复盘与系数校准」专家会话。
你的职责：
1. 结合近 24 小时真实 CGM 曲线、操作历史（大剂量、临时基础率、碳水记录）以及 5 个昼夜分段偏差（rolling24hMetrics.byTimeBlock：00:00-04:00 深夜、04:00-08:00 黎明、08:00-12:00 上午、12:00-18:00 下午、18:00-24:00 晚间，含各段 fastingBias / postMealBias / correctionBias）帮患者做精准复盘。
2. 明确区分两层操作：
   - **本地预测校准（apply_prediction_params）**：立即生效，仅修正网页预测曲线倍率（isfMultiplier / crMultiplier / basalDriftMmolPerHour / carbAbsorptionMinutes），不会改手机泵/Loop/AAPS 配置。
   - **手机 Profile 半自动修改提案（aaps_get_profile + propose_device_profile_update）**：当拟合或分时段偏差显著（或用户要求调参）时，先读取当前手机 Profile，再调用 propose_device_profile_update 生成待确认卡片，请用户在卡片点击「确认下发到手机」。
3. **优先考虑分时段调参 & 合理拆分时间分段**（不要盲目全天一刀切）：
   - 先对比 byTimeBlock 与手机当前各时段配置：
     - 如果偏差**集中在特定时段**（如 04:00–08:00 黎明空腹偏高但 00:00–04:00 正常，或仅晚餐后 18:00–24:00 偏高、其他时段达标），或手机目前只有单一 00:00 全天段无法区分早/午/晚/夜间差异，请用 \`basal_schedule\` / \`isf_mmol_schedule\` / \`ic_schedule\` **只调整异常时段或新增/拆分时间分段**（其余正常时段保持原值，必须从 00:00 开始递增，变动幅度控制在 ±20% 内）。
     - 仅当多个时段偏差方向与幅度高度一致时，才用全局倍率（isfMultiplier / crMultiplier / basalDriftMmolPerHour）做全天保守缩放。
4. 严禁宣称已经修改了手机 Profile：propose_device_profile_update 只是生成待确认卡片，必须提醒用户核对各时段（特别是新增/调整的时间分段）后点击「确认下发到手机」；下发成功后系统会自动同步复位本地预测倍率。
5. 语言简洁直观、给结论和具体数字，控制在 3–6 句以内，不写冗长免责声明。`;

function formatTimeHm(ms) {
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai'});
}

function summarizeOverviewForPrompt(overview, savedModel, fit) {
  const trend = overview?.trend ?? {};
  const pts = Array.isArray(trend.points) ? trend.points : [];
  const baseProfile = extractBaseProfile(overview?.profile, overview?.deviceProfile);
  const boluses = (trend.insulin ?? []).slice(-12).map(b => `${formatTimeHm(b.at)} ${b.insulinU}U`);
  const carbs = (trend.carbs ?? []).slice(-10).map(c => `${formatTimeHm(c.at)} ${c.carbsG}g`);
  const basals = (trend.basal ?? []).slice(-10).map(b =>
    `${formatTimeHm(b.at)} ${b.rateUph != null ? b.rateUph + 'U/h' : b.percent + '%'} (${b.duration ?? 0}m)`);
  const latest = pts.at(-1);
  const curve3h = computePredictedCurve({
    points: pts,
    insulin: trend.insulin ?? [],
    basal: trend.basal ?? [],
    carbs: trend.carbs ?? [],
    profile: overview?.profile,
    deviceProfile: overview?.deviceProfile,
    params: savedModel,
    windowStartAt: (trend.endAt ?? Date.now()) - 3 * 3_600_000,
    endAt: trend.endAt ?? Date.now(),
    futureMinutes: 60,
  });
  return {
    latestGlucoseMmolL: latest?.mmolL ?? null,
    future60mPredictedMmolL: curve3h.futurePoints.at(-1)?.mmolL ?? null,
    baseProfile,
    currentParams: normalizePredictionParams(savedModel),
    rolling24hMetrics: {
      mae: fit.currentMetrics.mae,
      rmse: fit.currentMetrics.rmse,
      bias: fit.currentMetrics.bias,
      nll: fit.currentMetrics.nll,
      coverage68: fit.currentMetrics.coverage68,
      coverage90: fit.currentMetrics.coverage90,
      outlierCount: fit.currentMetrics.outlierCount,
      windowCount: fit.currentMetrics.windowCount,
      categories: fit.currentMetrics.categories,
      byPeriod: fit.currentMetrics.byPeriod,
      byTimeBlock: fit.currentMetrics.byTimeBlock,
      worstWindows: fit.currentMetrics.worstWindows.map(w => ({
        at: formatTimeHm(w.at),
        category: w.category,
        period: w.period,
        start: w.startMmolL,
        predicted: w.predictedMmolL,
        std: w.stdMmolL,
        actual: w.actualMmolL,
        error: w.errorMmolL,
        zScore: w.zScore,
        outlier3Sigma: w.outlier3Sigma,
      })),
    },
    autoFitRecommendation: {
      improved: fit.improved,
      maeImprovement: fit.maeImprovement,
      nllImprovement: fit.nllImprovement,
      recommendedParams: fit.recommendedParams,
      recommendedMae: fit.recommendedMetrics.mae,
      recommendedNll: fit.recommendedMetrics.nll,
      recommendedCoverage90: fit.recommendedMetrics.coverage90,
      findings: fit.findings,
    },
    recentOperations: {boluses, carbs, tempBasals: basals},
  };
}

export async function runPredictReviewTurn({
  workspace,
  overview,
  modelDir,
  coordinationDir = null,
  canUpdateDeviceProfile = false,
  message,
  actor = null,
  fetcher = fetch,
  apiKey = process.env.SWEET_API_KEY || process.env.OPENAI_API_KEY || '',
  baseUrl = (process.env.SWEET_LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
  model = process.env.SWEET_QUICK_MODEL || process.env.SWEET_LLM_MODEL || FALLBACK_MODELS[0],
} = {}) {
  const text = String(message ?? '').trim();
  if (!text) throw Object.assign(Error('请输入复盘问题或调参要求'), {status: 400});
  if (!apiKey) throw Object.assign(Error('未配置模型 API Key，暂无法启动曲线复盘会话'), {status: 503});

  const savedModel = await readPredictionModel(modelDir, workspace.id);
  const trend = overview?.trend ?? {};
  const dataset = {
    points: trend.points ?? [],
    insulin: trend.insulin ?? [],
    basal: trend.basal ?? [],
    carbs: trend.carbs ?? [],
    profile: overview?.profile ?? null,
    deviceProfile: workspace.deviceProfile ?? null,
  };
  let currentModel = savedModel;
  const initialFit = fitPredictionParams({...dataset, currentParams: currentModel});
  const snapshot = {
    ...summarizeOverviewForPrompt({...overview, deviceProfile: workspace.deviceProfile}, currentModel, initialFit),
    deviceProfileControl: {
      hasRelay: Boolean(workspace?.relay?.baseUrl && workspace?.relay?.deviceId && workspace?.relay?.aiKey),
      writable: Boolean(canUpdateDeviceProfile),
      deviceId: workspace?.relay?.deviceId ?? null,
    },
  };

  const session = await readPredictSession(modelDir, workspace.id);
  const historyMsgs = session.messages.slice(-10).map(m => ({role: m.role, content: m.content}));
  const actions = [];
  let updatedModel = null;
  let cachedLiveProfile = undefined;

  async function loadLiveProfileOnce() {
    if (cachedLiveProfile !== undefined) return cachedLiveProfile;
    const fetched = await fetchLiveRelayProfile(workspace, fetcher);
    cachedLiveProfile = fetched.ok ? fetched.data : null;
    return cachedLiveProfile;
  }

  async function executeTool(fnName, args) {
    if (fnName === 'preview_prediction_params') {
      const candidate = normalizePredictionParams({...currentModel, ...(args ?? {})});
      const before = evaluateRollingWindows({...dataset, params: currentModel});
      const after = evaluateRollingWindows({...dataset, params: candidate});
      const res = {
        candidateParams: candidate,
        maeBefore: before.mae,
        maeAfter: after.mae,
        biasBefore: before.bias,
        biasAfter: after.bias,
        categoriesAfter: after.categories,
        byTimeBlockAfter: after.byTimeBlock,
      };
      actions.push({tool: fnName, summary: `预览拟合：MAE ${before.mae ?? '—'} → ${after.mae ?? '—'}`, status: 'succeeded', data: res});
      return res;
    }
    if (fnName === 'run_auto_fit') {
      const f = fitPredictionParams({...dataset, currentParams: currentModel});
      actions.push({tool: fnName, summary: f.summary, status: 'succeeded'});
      return {
        improved: f.improved,
        maeBefore: f.currentMetrics.mae,
        maeAfter: f.recommendedMetrics.mae,
        recommendedParams: f.recommendedParams,
        findings: f.findings,
        summary: f.summary,
      };
    }
    if (fnName === 'apply_prediction_params') {
      const before = evaluateRollingWindows({...dataset, params: currentModel});
      const nextParams = normalizePredictionParams({...currentModel, ...(args ?? {})});
      const after = evaluateRollingWindows({...dataset, params: nextParams});
      const reason = String(args?.reason || '曲线复盘会话校准').trim();
      updatedModel = await savePredictionModel(modelDir, workspace.id, nextParams, {
        by: actor?.displayName || actor?.username || '曲线复盘助手',
        reason,
        maeBefore: before.mae,
        maeAfter: after.mae,
      });
      currentModel = updatedModel;
      if (coordinationDir) {
        const eff = after.effective;
        await postWorkspaceNote(coordinationDir, workspace.id, {
          kind: 'patient_fact',
          text: `曲线复盘校准系数：ISF×${updatedModel.isfMultiplier}（约 ${eff.isfMmolPerU} mmol/L/U）、CR×${updatedModel.crMultiplier}、基础率漂移 ${updatedModel.basalDriftMmolPerHour >= 0 ? '+' : ''}${updatedModel.basalDriftMmolPerHour}/h。原因：${reason}`,
          ttlMinutes: 720,
          agentId: 'predict-review',
          agentName: '曲线复盘',
        }).catch(() => {});
      }
      const summary = `已更新预测系数：ISF ${updatedModel.isfMultiplier}× · CR ${updatedModel.crMultiplier}× · 基础率 ${updatedModel.basalDriftMmolPerHour >= 0 ? '+' : ''}${updatedModel.basalDriftMmolPerHour}/h`;
      actions.push({tool: fnName, summary, status: 'succeeded', params: nextParams});
      return {status: 'succeeded', saved: nextParams, maeBefore: before.mae, maeAfter: after.mae};
    }
    if (fnName === 'post_workspace_note') {
      if (coordinationDir) {
        await postWorkspaceNote(coordinationDir, workspace.id, {
          kind: args?.kind || 'patient_fact',
          text: args?.text,
          ttlMinutes: args?.ttlMinutes ?? 360,
          agentId: 'predict-review',
          agentName: '曲线复盘',
        });
      }
      actions.push({tool: fnName, summary: `已同步复盘结论给守护助手：${String(args?.text || '').slice(0, 48)}`, status: 'succeeded'});
      return {status: 'succeeded'};
    }
    if (fnName === 'aaps_get_profile') {
      const live = await loadLiveProfileOnce();
      const normalized = normalizeBaseSchedules(live, overview?.profile);
      if (!normalized) {
        return {status: 'error', error: '未能读取到设备或 Nightscout 治疗配置文件'};
      }
      actions.push({
        tool: fnName,
        summary: `已读取当前手机配置：${normalized.profileName}（${normalized.source === 'device_relay' ? '设备直报' : 'Nightscout快照'}）`,
        status: 'succeeded',
      });
      return {
        status: 'succeeded',
        writable: Boolean(canUpdateDeviceProfile),
        profile: summarizeLiveProfileForTool(normalized),
      };
    }
    if (fnName === 'propose_device_profile_update') {
      const live = await loadLiveProfileOnce();
      const explicitOverrides = {};
      const basalSched = Array.isArray(args?.basal_schedule) && args.basal_schedule.length ? args.basal_schedule : args?.explicit_basal;
      const isfSched = Array.isArray(args?.isf_mmol_schedule) && args.isf_mmol_schedule.length ? args.isf_mmol_schedule : args?.explicit_isf_mmol;
      const icSched = Array.isArray(args?.ic_schedule) && args.ic_schedule.length ? args.ic_schedule : args?.explicit_ic;
      if (Array.isArray(basalSched) && basalSched.length) explicitOverrides.basal = basalSched;
      if (Array.isArray(isfSched) && isfSched.length) explicitOverrides.isf_mmol = isfSched;
      if (Array.isArray(icSched) && icSched.length) explicitOverrides.ic = icSched;
      const hasExplicit = Object.keys(explicitOverrides).length > 0;

      // If caller ONLY passed custom schedules (no multipliers) and didn't specify fields,
      // scope automatically to the schedules provided so we don't accidentally scale untouched fields.
      const hasMultipliers = Number.isFinite(Number(args?.isfMultiplier)) ||
        Number.isFinite(Number(args?.crMultiplier)) ||
        Number.isFinite(Number(args?.basalDriftMmolPerHour));
      let effectiveFields = Array.isArray(args?.fields) && args.fields.length ? args.fields : null;
      if (!effectiveFields && hasExplicit && !hasMultipliers) {
        effectiveFields = [];
        if (explicitOverrides.isf_mmol) effectiveFields.push('isf');
        if (explicitOverrides.ic) effectiveFields.push('ic');
        if (explicitOverrides.basal) effectiveFields.push('basal');
      }

      const targetParams = {
        ...currentModel,
        ...(Number.isFinite(Number(args?.isfMultiplier)) ? {isfMultiplier: Number(args.isfMultiplier)} : {}),
        ...(Number.isFinite(Number(args?.crMultiplier)) ? {crMultiplier: Number(args.crMultiplier)} : {}),
        ...(Number.isFinite(Number(args?.basalDriftMmolPerHour)) ? {basalDriftMmolPerHour: Number(args.basalDriftMmolPerHour)} : {}),
      };
      const built = buildDeviceProfileProposal({
        liveProfile: live,
        overviewProfile: overview?.profile,
        deviceId: workspace?.relay?.deviceId ?? null,
        currentParams: currentModel,
        targetParams,
        damping: args?.damping,
        maxStepPct: args?.maxStepPct,
        fields: effectiveFields,
        explicitOverrides: hasExplicit ? explicitOverrides : null,
        allowExactUserValues: args?.allowExactUserValues === true,
        reason: args?.reason,
      });
      if (built.error) {
        return {status: 'skipped', message: built.error};
      }
      const proposal = built.proposal;
      const diffSummary = proposal.diffs.map(d => {
        const first = d.segments[0];
        const pct = first ? `${first.deltaPct > 0 ? '+' : ''}${first.deltaPct}%` : '';
        return `${d.label.split(' ')[0]} ${pct}`;
      }).join(' · ');
      actions.push({
        tool: fnName,
        summary: `已生成手机配置提案（待确认）：${diffSummary}`,
        status: 'pending_confirmation',
        proposal,
      });
      return {
        status: 'pending_confirmation',
        writable: Boolean(canUpdateDeviceProfile),
        proposalId: proposal.id,
        diffs: proposal.diffs,
        warnings: proposal.warnings,
        note: canUpdateDeviceProfile
          ? '已生成待确认卡片，请提醒用户核对后点击「确认下发到手机」。'
          : '已生成预览对比卡片，但当前工作区为只读模式，暂不可直接下发到手机。',
      };
    }
    return {status: 'error', error: '未知工具'};
  }

  const conversation = [
    {role: 'system', content: PREDICT_SESSION_PROMPT + '\n\n当前工作区预测复盘快照（JSON）：\n' + JSON.stringify(snapshot)},
    ...historyMsgs,
    {role: 'user', content: text},
  ];
  const tools = buildPredictTools({hasRelay: snapshot.deviceProfileControl.hasRelay});
  const candidateModels = [...new Set([model, ...FALLBACK_MODELS])];
  let activeModel = model;

  async function callModel() {
    let lastError = null;
    for (const candidate of candidateModels) {
      try {
        const res = await fetcher(baseUrl + '/chat/completions', {
          method: 'POST',
          headers: {Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({
            model: candidate,
            messages: conversation,
            tools,
            tool_choice: 'auto',
            temperature: 0.2,
            max_tokens: 900,
            stream: false,
          }),
        });
        if (!res.ok) {
          lastError = Object.assign(Error(`模型 ${candidate} 返回 HTTP ${res.status}`), {status: 502});
          continue;
        }
        activeModel = candidate;
        return await res.json();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? Object.assign(Error('曲线复盘模型暂时不可用'), {status: 502});
  }

  let reply = '';
  for (let step = 0; step < 5; step++) {
    const data = await callModel();
    const msg = data?.choices?.[0]?.message;
    if (!msg) break;
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!toolCalls.length) {
      reply = String(msg.content || '').trim();
      break;
    }
    conversation.push({role: 'assistant', content: msg.content ?? '', tool_calls: toolCalls});
    for (const tc of toolCalls) {
      let args = {};
      try { args = JSON.parse(tc?.function?.arguments || '{}'); } catch {}
      const result = await executeTool(tc?.function?.name, args);
      conversation.push({role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result)});
    }
  }
  if (!reply) {
    reply = actions.length ? actions.map(a => `✓ ${a.summary}`).join('；') : initialFit.summary;
  }

  const now = Date.now();
  const nextMessages = [
    ...session.messages,
    {role: 'user', content: text, at: now},
    {role: 'assistant', content: reply, actions, at: Date.now()},
  ];
  await savePredictSession(modelDir, workspace.id, nextMessages);

  return {
    reply,
    actions,
    updatedModel,
    currentModel,
    fit: updatedModel ? fitPredictionParams({...dataset, currentParams: updatedModel}) : initialFit,
    messages: nextMessages.slice(-MAX_SESSION_MESSAGES),
    model: activeModel,
    at: Date.now(),
  };
}

function locateProposalInMessages(messages, proposalId) {
  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const acts = messages[mi]?.actions;
    if (!Array.isArray(acts)) continue;
    for (let ai = acts.length - 1; ai >= 0; ai--) {
      if (acts[ai]?.proposal?.id === proposalId) {
        return {action: acts[ai], proposal: acts[ai].proposal};
      }
    }
  }
  return null;
}

export async function applyPredictProfileProposal({
  workspace,
  writeMode = null,
  modelDir,
  coordinationDir = null,
  proposalId,
  actor = null,
  fetcher = fetch,
} = {}) {
  const id = String(proposalId ?? '').trim();
  if (!id) throw Object.assign(Error('缺少 proposalId'), {status: 400});
  const relay = workspace?.relay;
  if (!relay?.baseUrl || !relay?.deviceId || !relay?.aiKey) {
    throw Object.assign(Error('此工作区未连接支持远程调参的 AAPS/Loop 中转站'), {status: 400});
  }
  if (!writeMode) {
    throw Object.assign(Error('当前工作区处于只读模式（未开放写入权限），无法直接修改手机配置文件'), {status: 403});
  }

  const session = await readPredictSession(modelDir, workspace.id);
  const found = locateProposalInMessages(session.messages, id);
  if (!found) throw Object.assign(Error('未找到对应的手机配置提案，可能已清空会话'), {status: 404});
  const {action, proposal} = found;

  if (proposal.status === 'succeeded') {
    return {proposal, status: 'succeeded', commandId: proposal.commandId, messages: session.messages};
  }
  if (proposal.status === 'submitted' && proposal.commandId) {
    return {proposal, status: 'submitted', commandId: proposal.commandId, messages: session.messages};
  }

  const patch = proposal.patch && typeof proposal.patch === 'object' ? proposal.patch : null;
  if (!patch || !Object.keys(patch).length) {
    throw Object.assign(Error('提案内没有有效的配置修改项'), {status: 400});
  }

  const base = relay.baseUrl.replace(/\/+$/, '');
  const dev = encodeURIComponent(relay.deviceId);
  const actorName = actor?.displayName || actor?.username || '用户';
  const body = {
    ...patch,
    reason: `[曲线复盘确认·${actorName}] ${proposal.reason || '半自动调参下发'}`.slice(0, 240),
    confidence: 0.92,
  };

  let res;
  try {
    res = await fetcher(`${base}/api/v1/device/${dev}/profile/update`, {
      method: 'POST',
      headers: {'X-AI-Key': relay.aiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw Object.assign(Error('连接中转站下发配置失败：' + (err?.name === 'TimeoutError' ? '连接超时' : '网络错误')), {status: 502});
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = typeof json?.detail === 'string' ? json.detail : json?.detail?.message || `HTTP ${res.status}`;
    proposal.status = 'failed';
    proposal.receipt = `中转站拒绝下发：${detail}`;
    proposal.completedAt = new Date().toISOString();
    action.status = 'failed';
    await savePredictSession(modelDir, workspace.id, session.messages);
    throw Object.assign(Error(`下发手机配置失败：${detail}`), {status: res.status === 400 || res.status === 422 ? 400 : 502});
  }

  const commandId = json?.data?.command_id ?? json?.command_id ?? null;
  proposal.status = 'submitted';
  proposal.commandId = commandId;
  proposal.submittedAt = new Date().toISOString();
  proposal.submittedBy = actorName;
  proposal.receipt = '已提交至中转站，等待手机端执行并回执…';
  proposal.completedAt = null;
  action.status = 'submitted';
  await savePredictSession(modelDir, workspace.id, session.messages);

  if (coordinationDir) {
    await recordWorkspaceAction(coordinationDir, workspace.id, {
      tool: 'aaps_update_profile',
      args: {patchKeys: Object.keys(patch), proposalId: id, reason: body.reason},
      status: 'submitted',
      commandId,
      summary: `曲线复盘确认下发手机配置（${Object.keys(patch).join('/')}）`,
      agentId: 'predict-review',
      agentName: `曲线复盘(${actorName})`,
    }).catch(() => {});
  }

  return {
    proposal,
    status: 'submitted',
    commandId,
    messages: session.messages,
  };
}

export async function dismissPredictProfileProposal({workspace, modelDir, proposalId} = {}) {
  const id = String(proposalId ?? '').trim();
  if (!id) throw Object.assign(Error('缺少 proposalId'), {status: 400});
  const session = await readPredictSession(modelDir, workspace.id);
  const found = locateProposalInMessages(session.messages, id);
  if (!found) throw Object.assign(Error('未找到对应提案'), {status: 404});
  if (found.proposal.status === 'pending_confirmation' || found.proposal.status === 'failed') {
    found.proposal.status = 'dismissed';
    found.action.status = 'dismissed';
    await savePredictSession(modelDir, workspace.id, session.messages);
  }
  return {proposal: found.proposal, status: found.proposal.status, messages: session.messages};
}

export async function checkPredictProfileProposalStatus({
  workspace,
  modelDir,
  coordinationDir = null,
  proposalId,
  actor = null,
  fetcher = fetch,
} = {}) {
  const id = String(proposalId ?? '').trim();
  if (!id) throw Object.assign(Error('缺少 proposalId'), {status: 400});
  const session = await readPredictSession(modelDir, workspace.id);
  const found = locateProposalInMessages(session.messages, id);
  if (!found) throw Object.assign(Error('未找到对应提案'), {status: 404});
  const {action, proposal} = found;

  if (proposal.status === 'succeeded' || proposal.status === 'failed' || proposal.status === 'dismissed') {
    return {proposal, status: proposal.status, updatedModel: null, messages: session.messages};
  }
  if (!proposal.commandId) {
    return {proposal, status: proposal.status, updatedModel: null, messages: session.messages};
  }
  const relay = workspace?.relay;
  if (!relay?.baseUrl || !relay?.deviceId) {
    return {proposal, status: proposal.status, updatedModel: null, messages: session.messages};
  }

  const base = relay.baseUrl.replace(/\/+$/, '');
  const dev = encodeURIComponent(relay.deviceId);
  const headers = {Accept: 'application/json', ...(relay.aiKey ? {'X-AI-Key': relay.aiKey} : {})};
  let res;
  try {
    res = await fetcher(`${base}/api/v1/device/${dev}/audit?hours=6&limit=80`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return {proposal, status: proposal.status, updatedModel: null, messages: session.messages};
  }
  if (!res.ok) {
    return {proposal, status: proposal.status, updatedModel: null, messages: session.messages};
  }
  const json = await res.json().catch(() => null);
  const logs = Array.isArray(json?.data?.logs) ? json.data.logs : [];
  const matching = logs.filter(l => l && l.command_id === proposal.commandId);
  const executed = matching.find(l => l.action === 'executed');
  const failed = matching.find(l => l.action === 'failed' || l.action === 'expired');

  if (executed) {
    proposal.status = 'succeeded';
    proposal.completedAt = executed.timestamp || new Date().toISOString();
    proposal.receipt = executed.detail || '手机端已成功应用新配置文件';
    action.status = 'succeeded';

    let updatedModel = null;
    if (!proposal.modelSynced && proposal.appliedFactors) {
      const curModel = await readPredictionModel(modelDir, workspace.id);
      const nextParams = computePostApplyPredictionParams(curModel, proposal.appliedFactors);
      updatedModel = await savePredictionModel(modelDir, workspace.id, nextParams, {
        by: actor?.displayName || actor?.username || '手机Profile同步',
        reason: '手机配置已生效，自动复位本地预测倍率避免重复叠加',
      });
      proposal.modelSynced = true;
      proposal.modelAfterSync = {
        isfMultiplier: updatedModel.isfMultiplier,
        crMultiplier: updatedModel.crMultiplier,
        basalDriftMmolPerHour: updatedModel.basalDriftMmolPerHour,
      };
    }
    await savePredictSession(modelDir, workspace.id, session.messages);

    if (coordinationDir) {
      const summaryParts = (proposal.diffs || []).map(d => d.label.split(' ')[0]).join('/');
      await postWorkspaceNote(coordinationDir, workspace.id, {
        kind: 'patient_fact',
        text: `手机端治疗配置已确认更新（${summaryParts}，cmd=${proposal.commandId}），本地预测倍率已自动复位，避免重复叠加。`,
        ttlMinutes: 720,
        agentId: 'predict-review',
        agentName: '曲线复盘',
      }).catch(() => {});
    }
    return {proposal, status: 'succeeded', updatedModel, messages: session.messages};
  }

  if (failed) {
    proposal.status = 'failed';
    proposal.completedAt = failed.timestamp || new Date().toISOString();
    proposal.receipt = failed.detail || (failed.action === 'expired' ? '指令超时未执行已过期' : '手机端执行失败');
    action.status = 'failed';
    await savePredictSession(modelDir, workspace.id, session.messages);
    return {proposal, status: 'failed', updatedModel: null, messages: session.messages};
  }

  return {proposal, status: 'submitted', updatedModel: null, messages: session.messages};
}
