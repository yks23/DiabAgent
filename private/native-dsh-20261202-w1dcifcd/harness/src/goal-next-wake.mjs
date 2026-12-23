import {randomUUID} from 'node:crypto';
import {evaluateTrendAt} from './trend-forecast.mjs';

const minute = 60000;
const maxMinutes = 7 * 24 * 60;
const round1 = v => Math.round(v * 10) / 10;
const invalid = message => Object.assign(Error(message), {code: 'INVALID_NEXT_WAKE'});
const numIn = (value, min, max) => {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : NaN;
};

function cleanMeta(condition) {
  const meta = {};
  if (typeof condition?.label === 'string' && condition.label.trim()) {
    meta.label = condition.label.trim().slice(0, 40);
  }
  if (typeof condition?.plan === 'string' && condition.plan.trim()) {
    meta.plan = condition.plan.trim().slice(0, 240);
  }
  return meta;
}

function normalizePoints(entries, now) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const byDate = new Map();
  const minDate = now - 4 * 3600_000;
  for (const point of entries) {
    if (point?.isValid === false) continue;
    if (point?.type != null && point.type !== 'sgv') continue;
    const date = Number(point?.date);
    const sgv = Number(point?.sgv);
    if (!Number.isFinite(date) || !Number.isFinite(sgv) || sgv <= 0) continue;
    if (date > now || date < minDate) continue;
    byDate.set(date, sgv / 18);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a - b)
    .map(([at, mmolL]) => ({at, mmolL}));
}

function windowSlope(pts, fromAt, toAt, minSpanMin = 5) {
  const sub = pts.filter(p => p.at >= fromAt && p.at <= toAt);
  if (sub.length < 2) return null;
  const spanMin = (sub.at(-1).at - sub[0].at) / minute;
  if (spanMin < minSpanMin) return null;
  return round1((sub.at(-1).mmolL - sub[0].mmolL) / (spanMin / 60));
}

function heldMinutes(pts, side, bound) {
  if (!pts.length) return 0;
  const last = pts.at(-1);
  const ok = v => side === 'high' ? v >= bound : v <= bound;
  if (!ok(last.mmolL)) return 0;
  let startAt = last.at;
  for (let i = pts.length - 1; i >= 0; i--) {
    if (ok(pts[i].mmolL)) startAt = pts[i].at;
    else break;
  }
  return Math.round((last.at - startAt) / minute);
}

function checkBgRange(bgMmol, condition) {
  if (condition.minBg != null && bgMmol < condition.minBg) return false;
  if (condition.maxBg != null && bgMmol > condition.maxBg) return false;
  return true;
}

export function inferConditionType(c) {
  if (typeof c?.type === 'string' && c.type) return c.type;
  if (!c || typeof c !== 'object') return undefined;
  if (c.afterMinutes != null) return 'time';
  if (c.operationId != null) return 'operation_terminal';
  if (c.holdMinutes != null || c.waitMinutes != null || c.minSlope30m != null || c.maxSlope30m != null) return 'glucose_hold';
  if (c.deviationMmolL != null || c.aboveMmolL != null || c.belowMmolL != null) return 'forecast_deviation';
  if (c.abovePerHr != null || c.belowPerHr != null) return 'slope_threshold';
  if (c.minDeltaPerHr != null || c.minSlopePerHr != null || c.maxSlopePerHr != null || c.fromBelowPerHr != null || c.fromAbovePerHr != null) return 'slope_inflection';
  if (c.changeMmolL != null) return 'glucose_change';
  if (c.below != null || c.above != null) return 'glucose_threshold';
  return undefined;
}

export function createNextWake({reason, conditions}, {now, cgm, operations = [], trendForecast = null}) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 400 ||
      !Array.isArray(conditions) || !conditions.length || conditions.length > 8) {
    throw invalid('Provide a reason and one to eight conditions');
  }
  const typedConditions = conditions.map(c => (c && typeof c === 'object' ? {...c, ...(inferConditionType(c) ? {type: inferConditionType(c)} : {})} : c));
  const hasTimer = typedConditions.some(c => c?.type === 'time' && Number.isFinite(c.afterMinutes) &&
    c.afterMinutes > 0 && c.afterMinutes <= maxMinutes);
  const omitted = [];
  function unavailable(type, reasonText) {
    if (!hasTimer) throw invalid(reasonText);
    omitted.push({type, reason: reasonText});
    return null;
  }
  let explicitDeviation = null;
  const normalized = typedConditions.map(condition => {
    const {
      type, afterMinutes, direction, changeMmolL, operationId, below, above,
      deviationMmolL, aboveMmolL, belowMmolL, sustainSamples,
      holdMinutes, waitMinutes, minSlope30m, maxSlope30m,
      abovePerHr, belowPerHr, windowMinutes, minBg, maxBg,
      minDeltaPerHr, minSlopePerHr, maxSlopePerHr, fromBelowPerHr, fromAbovePerHr,
    } = condition ?? {};
    const meta = cleanMeta(condition);

    if (type === 'time' && Number.isFinite(afterMinutes) && afterMinutes > 0 && afterMinutes <= maxMinutes) {
      return {type, at: now + Math.ceil(afterMinutes * minute), ...meta};
    }

    if (type === 'glucose_threshold') {
      const lo = numIn(below, 1.5, 20);
      const hi = numIn(above, 2.0, 25);
      if (Number.isNaN(lo) || Number.isNaN(hi) || (lo == null && hi == null) || (lo != null && hi != null && lo >= hi)) {
        throw invalid('glucose_threshold requires valid below (1.5–20) and/or above (2.0–25) with below < above');
      }
      return {
        type,
        ...(lo != null ? {below: round1(lo)} : {}),
        ...(hi != null ? {above: round1(hi)} : {}),
        ...meta,
      };
    }

    if (type === 'glucose_hold') {
      const lo = numIn(below, 1.5, 20);
      const hi = numIn(above, 2.0, 25);
      if (Number.isNaN(lo) || Number.isNaN(hi) || (lo == null && hi == null) || (lo != null && hi != null && lo >= hi)) {
        throw invalid('glucose_hold requires valid below (1.5–20) and/or above (2.0–25) with below < above');
      }
      const hold = holdMinutes == null ? 20 : numIn(holdMinutes, 5, 180);
      const wait = waitMinutes == null ? 15 : numIn(waitMinutes, 0, 120);
      const minS = hi != null ? (minSlope30m == null ? -1.0 : numIn(minSlope30m, -10, 10)) : null;
      const maxS = lo != null ? (maxSlope30m == null ? 1.0 : numIn(maxSlope30m, -10, 10)) : null;
      if ([hold, wait, minS, maxS].some(Number.isNaN)) {
        throw invalid('Invalid glucose_hold parameters (holdMinutes 5–180, waitMinutes 0–120, slope -10–10)');
      }
      return {
        type,
        ...(hi != null ? {above: round1(hi), minSlope30m: round1(minS)} : {}),
        ...(lo != null ? {below: round1(lo), maxSlope30m: round1(maxS)} : {}),
        holdMinutes: Math.round(hold),
        waitMinutes: Math.round(wait),
        ...meta,
      };
    }

    if (type === 'slope_threshold') {
      const up = numIn(abovePerHr, 0.3, 15.0);
      const dn = numIn(belowPerHr, -15.0, -0.3);
      const win = windowMinutes == null ? 15 : numIn(windowMinutes, 10, 60);
      const loBg = numIn(minBg, 1.5, 25.0);
      const hiBg = numIn(maxBg, 1.5, 25.0);
      if ([up, dn, win, loBg, hiBg].some(Number.isNaN) || (up == null && dn == null) ||
          (loBg != null && hiBg != null && loBg > hiBg)) {
        throw invalid('slope_threshold requires abovePerHr (0.3–15) and/or belowPerHr (-15..-0.3) with valid window/bg bounds');
      }
      return {
        type,
        ...(up != null ? {abovePerHr: round1(up)} : {}),
        ...(dn != null ? {belowPerHr: round1(dn)} : {}),
        windowMinutes: Math.round(win),
        ...(loBg != null ? {minBg: round1(loBg)} : {}),
        ...(hiBg != null ? {maxBg: round1(hiBg)} : {}),
        ...meta,
      };
    }

    if (type === 'slope_inflection') {
      if (!['up', 'down'].includes(direction)) {
        throw invalid('slope_inflection requires direction "up" or "down"');
      }
      const delta = minDeltaPerHr == null ? 2.0 : numIn(minDeltaPerHr, 0.5, 15.0);
      const minS = direction === 'up' ? (minSlopePerHr == null ? 1.5 : numIn(minSlopePerHr, -15, 15)) : null;
      const maxS = direction === 'down' ? (maxSlopePerHr == null ? -1.5 : numIn(maxSlopePerHr, -15, 15)) : null;
      const fromLo = direction === 'up' ? numIn(fromBelowPerHr, -15, 15) : null;
      const fromHi = direction === 'down' ? numIn(fromAbovePerHr, -15, 15) : null;
      const loBg = numIn(minBg, 1.5, 25.0);
      const hiBg = numIn(maxBg, 1.5, 25.0);
      if ([delta, minS, maxS, fromLo, fromHi, loBg, hiBg].some(Number.isNaN) ||
          (loBg != null && hiBg != null && loBg > hiBg)) {
        throw invalid('Invalid slope_inflection parameters');
      }
      return {
        type,
        direction,
        minDeltaPerHr: round1(delta),
        ...(minS != null ? {minSlopePerHr: round1(minS)} : {}),
        ...(maxS != null ? {maxSlopePerHr: round1(maxS)} : {}),
        ...(fromLo != null ? {fromBelowPerHr: round1(fromLo)} : {}),
        ...(fromHi != null ? {fromAbovePerHr: round1(fromHi)} : {}),
        ...(loBg != null ? {minBg: round1(loBg)} : {}),
        ...(hiBg != null ? {maxBg: round1(hiBg)} : {}),
        ...meta,
      };
    }

    if (type === 'forecast_deviation') {
      const hasAsym = aboveMmolL != null || belowMmolL != null;
      const upDev = numIn(aboveMmolL, 0.5, 5.0);
      const dnDev = numIn(belowMmolL, 0.5, 5.0);
      const symDev = hasAsym ? numIn(deviationMmolL, 0.5, 5.0) : (deviationMmolL == null ? 1.0 : numIn(deviationMmolL, 0.5, 5.0));
      const samples = sustainSamples == null ? 2 : numIn(sustainSamples, 1, 4);
      if ([upDev, dnDev, symDev, samples].some(Number.isNaN)) {
        throw invalid('forecast_deviation thresholds must be between 0.5 and 5.0 and sustainSamples between 1 and 4');
      }
      if (!hasAsym) explicitDeviation = round1(symDev);
      return {
        type,
        ...(upDev != null ? {aboveMmolL: round1(upDev)} : {}),
        ...(dnDev != null ? {belowMmolL: round1(dnDev)} : {}),
        ...(!hasAsym || symDev != null ? {deviationMmolL: round1(symDev)} : {}),
        sustainSamples: Math.round(samples),
        ...meta,
      };
    }

    if (type === 'glucose_change' && ['up', 'down', 'either'].includes(direction) &&
        Number.isFinite(changeMmolL) && changeMmolL > 0 && changeMmolL <= 30) {
      const anchorAt = Date.parse(cgm?.at);
      if (!Number.isFinite(cgm?.value) || !Number.isFinite(anchorAt) || anchorAt > now || now - anchorAt > 15 * minute) {
        return unavailable(type, 'A fresh CGM anchor from this round is required');
      }
      return {type, direction, changeMmolL, anchorAt, anchorMgdl: cgm.value, ...meta};
    }

    if (type === 'operation_terminal' && typeof operationId === 'string' &&
        /^cmd_[a-zA-Z0-9_-]{1,100}$/.test(operationId)) {
      const operation = operations.find(item => item.operationId === operationId);
      if (!operation) return unavailable(type, 'Operation status is unavailable');
      if (['succeeded', 'failed'].includes(operation.status)) return unavailable(type, 'Operation already ' + operation.status);
      return {type, operationId, ...meta};
    }

    throw invalid('Invalid wake condition or required evidence is unavailable');
  }).filter(Boolean);

  const timerAts = normalized.filter(c => c.type === 'time' && Number.isFinite(c.at)).map(c => c.at);
  const firstTimerAt = timerAts.length ? Math.min(...timerAts) : null;
  let forecast = null;
  if (trendForecast?.tangent && Number.isFinite(trendForecast.endAt) && Number.isFinite(trendForecast.endBg) &&
      Number.isFinite(trendForecast.tangent.v0PerMin)) {
    const spec = {
      endAt: trendForecast.endAt,
      endBg: trendForecast.endBg,
      v0PerMin: trendForecast.tangent.v0PerMin,
      maxHorizonMin: 20,
    };
    forecast = {
      ...spec,
      v0PerHr: round1(trendForecast.tangent.v0PerHr ?? spec.v0PerMin * 60),
      targetAt: firstTimerAt,
      targetBg: firstTimerAt ? evaluateTrendAt(spec, firstTimerAt) : null,
      deviationMmolL: explicitDeviation ?? 1.0,
    };
  }

  return {
    id: randomUUID(),
    reason: reason.trim(),
    createdAt: now,
    conditions: normalized,
    ...(forecast ? {forecast} : {}),
    ...(omitted.length ? {omitted} : {}),
  };
}

export function nextWakeTime(group) {
  if (!group) return Infinity;
  return Math.min(...group.conditions.map(condition => condition.at ?? Infinity));
}

export function matchNextWake(group, {now, cgm, entries = [], receipts = {}}) {
  if (!group) return null;
  const freshCgm = Number.isFinite(cgm?.valueMgdl) && Number.isFinite(cgm?.lastAt) &&
    cgm.lastAt <= now && now - cgm.lastAt <= 15 * minute;
  const bgMmol = freshCgm ? round1(cgm.valueMgdl / 18) : null;
  const createdAt = Number.isFinite(group.createdAt) ? group.createdAt : 0;
  const isNewSample = freshCgm && cgm.lastAt > createdAt;
  const hasCurveCondition = group.conditions.some(c =>
    c.type === 'glucose_hold' || c.type === 'slope_threshold' || c.type === 'slope_inflection');
  const pts = hasCurveCondition && freshCgm ? normalizePoints(entries, now) : [];
  if (hasCurveCondition && freshCgm && (!pts.length || pts.at(-1).at < cgm.lastAt)) {
    pts.push({at: cgm.lastAt, mmolL: cgm.valueMgdl / 18});
  }

  const matches = [];
  let hasExplicitDeviation = false;

  for (const condition of group.conditions) {
    const {type} = condition;
    const meta = cleanMeta(condition);

    if (type === 'time' && now >= condition.at) {
      let extra = {};
      if (group.forecast && freshCgm) {
        const expectedMmolL = evaluateTrendAt(group.forecast, cgm.lastAt);
        if (expectedMmolL != null) {
          extra = {
            expectedMmolL,
            observedMmolL: bgMmol,
            residualMmolL: round1(bgMmol - expectedMmolL),
          };
        }
      }
      matches.push({...condition, ...meta, observedAt: now, ...extra});
    }

    if (type === 'glucose_threshold' && isNewSample) {
      const hitLow = condition.below != null && bgMmol <= condition.below;
      const hitHigh = condition.above != null && bgMmol >= condition.above;
      if (hitLow || hitHigh) {
        matches.push({
          ...condition,
          ...meta,
          observedAt: cgm.lastAt,
          valueMgdl: cgm.valueMgdl,
          observedMmolL: bgMmol,
          side: hitLow ? 'low' : 'high',
        });
      }
    }

    if (type === 'glucose_hold' && freshCgm && now - createdAt >= (condition.waitMinutes ?? 15) * minute) {
      const slope30m = windowSlope(pts, cgm.lastAt - 32 * minute, cgm.lastAt, 12);
      const reqHold = condition.holdMinutes ?? 20;
      if (condition.above != null) {
        const held = heldMinutes(pts, 'high', condition.above);
        const minS = condition.minSlope30m ?? -1.0;
        if (held >= reqHold && (slope30m == null || slope30m >= minS)) {
          matches.push({
            ...condition,
            ...meta,
            observedAt: cgm.lastAt,
            valueMgdl: cgm.valueMgdl,
            observedMmolL: bgMmol,
            side: 'high',
            heldMinutes: held,
            slope30m,
          });
          continue;
        }
      }
      if (condition.below != null) {
        const held = heldMinutes(pts, 'low', condition.below);
        const maxS = condition.maxSlope30m ?? 1.0;
        if (held >= reqHold && (slope30m == null || slope30m <= maxS)) {
          matches.push({
            ...condition,
            ...meta,
            observedAt: cgm.lastAt,
            valueMgdl: cgm.valueMgdl,
            observedMmolL: bgMmol,
            side: 'low',
            heldMinutes: held,
            slope30m,
          });
        }
      }
    }

    if (type === 'slope_threshold' && isNewSample && checkBgRange(bgMmol, condition)) {
      const win = condition.windowMinutes ?? 15;
      const minSpan = Math.max(5, win * 0.4);
      const slopePerHr = windowSlope(pts, cgm.lastAt - (win + 2) * minute, cgm.lastAt, minSpan);
      if (slopePerHr != null) {
        const hitUp = condition.abovePerHr != null && slopePerHr >= condition.abovePerHr;
        const hitDown = condition.belowPerHr != null && slopePerHr <= condition.belowPerHr;
        if (hitUp || hitDown) {
          matches.push({
            ...condition,
            ...meta,
            observedAt: cgm.lastAt,
            valueMgdl: cgm.valueMgdl,
            observedMmolL: bgMmol,
            slopePerHr,
            side: hitUp ? 'up' : 'down',
          });
        }
      }
    }

    if (type === 'slope_inflection' && isNewSample && checkBgRange(bgMmol, condition)) {
      const slopeNow = windowSlope(pts, cgm.lastAt - 16 * minute, cgm.lastAt, 5);
      const slopePrev = windowSlope(pts, cgm.lastAt - 31 * minute, cgm.lastAt - 14 * minute, 5);
      if (slopeNow != null && slopePrev != null) {
        const deltaSlopePerHr = round1(slopeNow - slopePrev);
        const reqDelta = condition.minDeltaPerHr ?? 2.0;
        const hitUp = condition.direction === 'up' &&
          deltaSlopePerHr >= reqDelta &&
          slopeNow >= (condition.minSlopePerHr ?? 1.5) &&
          (condition.fromBelowPerHr == null || slopePrev <= condition.fromBelowPerHr);
        const hitDown = condition.direction === 'down' &&
          deltaSlopePerHr <= -reqDelta &&
          slopeNow <= (condition.maxSlopePerHr ?? -1.5) &&
          (condition.fromAbovePerHr == null || slopePrev >= condition.fromAbovePerHr);
        if (hitUp || hitDown) {
          matches.push({
            ...condition,
            ...meta,
            observedAt: cgm.lastAt,
            valueMgdl: cgm.valueMgdl,
            observedMmolL: bgMmol,
            slopePrevPerHr: slopePrev,
            slopeNowPerHr: slopeNow,
            deltaSlopePerHr,
          });
        }
      }
    }

    if (type === 'forecast_deviation') {
      hasExplicitDeviation = true;
      if (group.forecast && freshCgm && cgm.lastAt > group.forecast.endAt) {
        const expectedMmolL = evaluateTrendAt(group.forecast, cgm.lastAt);
        if (expectedMmolL != null) {
          const residualMmolL = round1(bgMmol - expectedMmolL);
          const upTol = condition.aboveMmolL ?? condition.deviationMmolL ?? null;
          const dnTol = condition.belowMmolL ?? condition.deviationMmolL ?? null;
          const side = upTol != null && residualMmolL >= upTol ? 'above'
            : dnTol != null && residualMmolL <= -dnTol ? 'below'
            : null;
          if (side) {
            const prev = condition.devStreak;
            const count = prev?.side === side
              ? (cgm.lastAt > prev.lastAt ? prev.count + 1 : prev.count)
              : 1;
            condition.devStreak = {side, count, lastAt: cgm.lastAt};
            if (count >= (condition.sustainSamples ?? 2)) {
              const tol = side === 'above' ? upTol : dnTol;
              matches.push({
                ...condition,
                ...meta,
                observedAt: cgm.lastAt,
                valueMgdl: cgm.valueMgdl,
                expectedMmolL,
                observedMmolL: bgMmol,
                residualMmolL,
                deviationMmolL: tol,
                side,
              });
            }
          } else {
            delete condition.devStreak;
          }
        }
      }
    }

    if (type === 'glucose_change' && freshCgm && cgm.lastAt > condition.anchorAt) {
      const change = (cgm.valueMgdl - condition.anchorMgdl) / 18;
      const amplitude = condition.direction === 'up' ? change : condition.direction === 'down' ? -change : Math.abs(change);
      if (amplitude >= condition.changeMmolL) matches.push({...condition, ...meta, observedAt: cgm.lastAt,
        valueMgdl: cgm.valueMgdl, observedChangeMmolL: change});
    }

    if (type === 'operation_terminal') {
      const receipt = receipts[condition.operationId];
      if (['succeeded', 'failed'].includes(receipt?.status)) matches.push({...condition, ...meta,
        observedAt: now, receiptStatus: receipt.status, auditAt: receipt.auditAt ?? null});
    }
  }

  // Forecast deviation early wake (auto-active whenever a frozen local forecast exists and no explicit forecast_deviation condition is set; 2-sample anti-glitch)
  if (!hasExplicitDeviation && group.forecast && group.forecast.deviationMmolL > 0 && freshCgm && cgm.lastAt > group.forecast.endAt) {
    const expectedMmolL = evaluateTrendAt(group.forecast, cgm.lastAt);
    if (expectedMmolL != null) {
      const residualMmolL = round1(bgMmol - expectedMmolL);
      const tol = group.forecast.deviationMmolL;
      if (Math.abs(residualMmolL) >= tol) {
        const side = residualMmolL > 0 ? 'above' : 'below';
        const prev = group.forecast.devStreak;
        const count = prev?.side === side
          ? (cgm.lastAt > prev.lastAt ? prev.count + 1 : prev.count)
          : 1;
        group.forecast.devStreak = {side, count, lastAt: cgm.lastAt};
        if (count >= 2) {
          matches.push({
            type: 'forecast_deviation',
            observedAt: cgm.lastAt,
            valueMgdl: cgm.valueMgdl,
            expectedMmolL,
            observedMmolL: bgMmol,
            residualMmolL,
            deviationMmolL: tol,
            side,
          });
        }
      } else {
        delete group.forecast.devStreak;
      }
    }
  }

  return matches.length ? {type: 'next_wake', at: now, groupId: group.id, reason: group.reason, registeredSessionId: group.registeredSessionId, matches} : null;
}
