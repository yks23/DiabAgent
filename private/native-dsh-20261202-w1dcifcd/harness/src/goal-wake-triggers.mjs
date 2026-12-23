import {classifyTubeBreakout, computeTubeConnectedBlock} from './trend-forecast.mjs';

const minute = 60000;
const round1 = v => Math.round(v * 10) / 10;

export function recordCgmTriggers(state, entries, now, glucose, {emitTriggers = false, emitTubeBreakout = false, emitLowSafety = false} = {}) {
  const scale = glucose?.unit === 'mg/dL' ? 1 : 18;
  const lower = glucose?.min == null ? 72 : glucose.min * scale;
  const upper = glucose?.max == null ? 144 : glucose.max * scale;
  const points = [...new Map(entries.filter(point => point?.isValid !== false &&
    (point.type == null || point.type === 'sgv') && Number.isFinite(point.date) && Number.isFinite(point.sgv) &&
    point.sgv > 0 && point.date > now - 60 * minute && point.date <= now)
    .map(point => [point.date, point.sgv])).entries()].sort(([a], [b]) => a - b);
  const [at, value] = points.at(-1) ?? [];
  const prior = state.cgmWake ?? {};
  if (!Number.isFinite(at) || now - at > 15 * minute || at <= (prior.lastAt ?? -Infinity)) return false;

  const isInitialBaseline = !Number.isFinite(prior.lastAt);
  const pending = new Map((state.pendingCgmTriggers ?? []).map(trigger => [trigger.type, trigger]));
  const side = value < lower ? 'low' : value > upper ? 'high' : null;
  let episode = prior.episode ?? null;
  let episodeId = prior.episodeId ?? null;
  let recoverySamples = 0;
  if (side && episode !== side) {
    episodeId = side + '-' + at;
    if ((emitTriggers || (emitLowSafety && side === 'low')) && !isInitialBaseline) {
      pending.set('glucose_out_of_range', {type: 'glucose_out_of_range', at, side, episodeId, valueMgdl: value,
        limitMgdl: side === 'low' ? lower : upper});
    }
    episode = side;
  } else if (!side && episode) {
    recoverySamples = (prior.recoverySamples ?? 0) + 1;
    if (recoverySamples >= 2) { episode = null; episodeId = null; }
  }
  // Tube ±0.30 connected-block breakout detection (reversals + flat-to-surge/drop breakouts)
  const ptsMmol = points.map(([t, sgv]) => ({at: t, mmolL: sgv / 18}));
  const blk = computeTubeConnectedBlock(ptsMmol, {endAt: at, eps: 0.30});
  const priorTube = prior.tube ?? {};
  const confirmed = priorTube.confirmed ?? null;
  let nextConfirmed = confirmed;
  let lastBreakoutWakeAt = priorTube.lastBreakoutWakeAt ?? -Infinity;
  const kind = (confirmed && (at - lastBreakoutWakeAt) >= 45 * minute && blk.startAt >= confirmed.startAt)
    ? classifyTubeBreakout(confirmed, blk)
    : null;
  if (kind) {
    if ((emitTriggers || emitTubeBreakout) && !isInitialBaseline) {
      pending.set('tube_breakout', {
        type: 'tube_breakout',
        kind,
        at,
        prevBlock: {runMin: confirmed.runMin, slopePerHr: round1(confirmed.slopePerHr)},
        currBlock: {runMin: blk.runMin, slopePerHr: round1(blk.slopePerHr), runDeltaMmolL: round1(blk.runDelta)},
        deltaSlopePerHr: round1(blk.slopePerHr - confirmed.slopePerHr),
        valueMgdl: value,
        valueMmolL: round1(value / 18),
      });
    }
    nextConfirmed = {startAt: blk.startAt, endAt: at, runMin: blk.runMin, slopePerHr: blk.slopePerHr, runDelta: blk.runDelta};
    lastBreakoutWakeAt = at;
  } else if (blk.runMin >= 20) {
    nextConfirmed = {startAt: blk.startAt, endAt: at, runMin: blk.runMin, slopePerHr: blk.slopePerHr, runDelta: blk.runDelta};
  }

  state.cgmWake = {
    lastAt: at,
    valueMgdl: value,
    episode,
    episodeId,
    recoverySamples,
    tube: {
      confirmed: nextConfirmed,
      ...(Number.isFinite(lastBreakoutWakeAt) ? {lastBreakoutWakeAt} : {}),
      current: {
        startAt: blk.startAt,
        runMin: blk.runMin,
        slopePerHr: blk.slopePerHr,
        runDelta: blk.runDelta,
        at,
      },
    },
  };
  if ((emitTriggers || emitTubeBreakout || emitLowSafety) && state.wakeMode !== 'periodic') {
    state.pendingCgmTriggers = [...pending.values()];
  } else {
    delete state.pendingCgmTriggers;
  }
  return true;
}
