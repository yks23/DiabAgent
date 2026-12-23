import {glucoseReadings} from './goal-activity-evidence.mjs';

const minute = 60000;
const horizons = [15, 30, 60];
const tolerance = 2.5 * minute;
const round = value => Math.round(value * 10) / 10;
const iso = value => new Date(value).toISOString();

// Diagnostic trajectories deliberately have no physiological or treatment inputs.
function forecastTrend(readings, asOf) {
  const latest = readings.at(-1);
  if (!latest || asOf - latest[0] > 10 * minute) return {status: 'no_recent_cgm'};
  const [anchor, value] = latest;
  const recent = readings.filter(([at]) => at >= anchor - 20 * minute);
  if (recent.length < 3 || anchor - recent[0][0] < 10 * minute ||
      recent.some(([at], index) => index > 0 && at - recent[index - 1][0] > 10 * minute)) {
    return {status: 'insufficient_contiguous_cgm'};
  }
  // Estimate a local slope on irregular CGM timestamps, anchored at the latest value.
  let xy = 0, xx = 0;
  for (const [at, sgv] of recent) {
    const dt = (at - anchor) / minute;
    xy += dt * (sgv - value);
    xx += dt * dt;
  }
  const slope = xy / xx;
  const points = horizons.map(minutes => ({minutes, at: iso(anchor + minutes * minute),
    projectedMgdl: Object.fromEntries([
      ['continues', value + slope * minutes],
      ['tapers', value + slope * 15 * -Math.expm1(-minutes / 15)],
      ['levels_off', value],
    ].map(([key, projection]) => [key, Number.isFinite(projection) && round(projection) > 0 ? round(projection) : null])),
  }));
  return {status: 'available', issuedAt: iso(asOf), anchorAt: iso(anchor), anchorMgdl: value,
    slopeMgdlPerMinute: round(slope), samples: recent.length, points};
}

export function goalTrendReview(snapshot, priorRuns) {
  const scope = {source: 'nightscout', kind: 'illustrative_trend_comparison', treatmentUse: false};
  const asOf = Date.parse(snapshot?.asOf);
  if (!Number.isFinite(asOf)) return {...scope, forecast: {status: 'snapshot_unavailable'}, checks: []};
  const readings = glucoseReadings(snapshot, asOf - 4 * 60 * minute, asOf);
  const completed = priorRuns.filter(run => run.status === 'completed');
  const previous = completed.filter(run => run.trendForecast?.status === 'available').reverse();
  let forecast = forecastTrend(readings, asOf);
  if (forecast.status === 'available' && previous.some(run => run.trendForecast.anchorAt === forecast.anchorAt)) {
    forecast = {status: 'no_new_cgm', anchorAt: forecast.anchorAt};
  }
  const evaluated = new Map();
  for (const run of completed) for (const check of run.trendChecks ?? []) {
    evaluated.set(JSON.stringify([check.forecastRunId, check.minutes, check.targetAt]), check);
  }
  const checks = horizons.flatMap(minutes => {
    const matches = [];
    for (const run of previous) {
      const old = run.trendForecast;
      const issued = Date.parse(old.issuedAt);
      const point = old.points.find(item => item.minutes === minutes);
      const target = Date.parse(point?.at);
      if (!Number.isFinite(target) || target <= issued || target > asOf || target < asOf - 4 * 60 * minute) continue;
      const observed = readings.reduce((best, reading) => {
        const distance = Math.abs(reading[0] - target);
        return reading[0] > issued && distance <= tolerance && (!best || distance < Math.abs(best[0] - target)) ? reading : best;
      }, null);
      if (!observed) continue;
      const key = JSON.stringify([run.id, minutes, point.at]);
      const prior = evaluated.get(key);
      if (prior?.observedAt === iso(observed[0]) && prior.observedMgdl === observed[1]) continue;
      const errorsMgdl = Object.fromEntries(Object.entries(point.projectedMgdl)
        .map(([key, predicted]) => [key, predicted === null ? null : round(observed[1] - predicted)]));
      matches.push({forecastRunId: run.id, comparisonId: key, observationId: iso(observed[0]),
        anchorAt: old.anchorAt, minutes, targetAt: point.at,
        observedAt: iso(observed[0]), observedMgdl: observed[1], projectedMgdl: point.projectedMgdl, errorsMgdl,
        ...(prior ? {revision: (prior.revision ?? 1) + 1, supersedesObservation: {at: prior.observedAt, mgdl: prior.observedMgdl}} : {})});
    }
    return matches;
  });
  const pending = previous.flatMap(run => run.trendForecast.points.filter(point => Date.parse(point.at) > asOf)
    .map(point => ({forecastRunId: run.id, minutes: point.minutes, targetAt: point.at, status: 'target_not_reached'})));
  return {...scope, forecast, checks, pending,
    comparisonMeaning: 'branches_are_alternatives_not_independent_trials; shared_observationId_is_one_measurement',
    errorMeaning: 'observed_minus_projected_mgdl',
    reviewStatus: checks.length ? 'matched_cgm' : previous.length ? 'no_matching_cgm' : 'no_prior_forecast'};
}
