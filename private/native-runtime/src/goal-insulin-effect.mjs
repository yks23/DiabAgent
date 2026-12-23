import {simulateInsulinEffect} from './insulin-effect-simulation.mjs';

const horizons = [0, 5, 30, 60, 120];
const rounded = value => Math.round(value * 1000) / 1000;

function activeExtendedBolus(previous, nowMs) {
  if (!Array.isArray(previous)) return null;
  let active = null;
  const ordered = [...previous]
    .filter(item => item && ['succeeded', 'accepted'].includes(item.status))
    .sort((a, b) => Date.parse(a.submittedAt ?? 0) - Date.parse(b.submittedAt ?? 0));
  for (const item of ordered) {
    const startMs = Date.parse(item.commandEvidence?.executed_at ?? item.commandEvidence?.auditAt ?? item.submittedAt ?? '');
    if (!Number.isFinite(startMs) || startMs > nowMs + 60000) continue;
    const elapsedMin = (nowMs - startMs) / 60000;
    if (item.action === 'aaps_extended_bolus') {
      const duration = Number(item.requestedParameters?.durationMinutes);
      if (Number.isFinite(duration) && elapsedMin >= 0 && elapsedMin < duration) {
        active = {
          operationId: item.operationId ?? null,
          insulinU: item.requestedParameters?.insulinU ?? null,
          durationMinutes: duration,
          remainingMinutes: Math.round((duration - elapsedMin) * 10) / 10,
          status: item.status,
        };
      }
    } else if (item.action === 'aaps_cancel_extended_bolus') {
      active = null;
    }
  }
  return active;
}

function sensitivitySchedule(defaultValue, schedule, now) {
  if (!Number.isFinite(defaultValue) || defaultValue <= 0 || !Array.isArray(schedule)) {
    throw new RangeError('Expected positive default sensitivity and a sensitivity schedule');
  }
  const changes = schedule.map(({at, value}) => ({at: Date.parse(at), value}));
  if (changes.some(({at, value}, i) => !Number.isFinite(at) ||
      !Number.isFinite(value) || value <= 0 || (i > 0 && at <= changes[i - 1].at))) {
    throw new RangeError('Expected increasing sensitivity timestamps and positive values');
  }
  const current = changes.findLast(change => change.at <= now)?.value ?? defaultValue;
  return [{minutes: 0, value: current}, ...changes.filter(change => change.at > now)
    .map(({at, value}) => ({minutes: (at - now) / 60000, value}))];
}

export function insulinEffectEvidence({pump, profile, previous = [], journalAvailable, simulation, now = Date.now()}) {
  const relay = pump?.data;
  const report = Number.isFinite(relay?.iob) ? {
    units: relay.iob, reportedAt: pump.sourceTimestamps?.iob ?? null,
    freshness: pump.fieldFreshness?.iob ?? 'unknown', source: 'aaps_relay',
  } : null;
  const relevant = previous.filter(item => item.action !== 'aaps_cancel_extended_bolus' || item.status === 'succeeded');
  const inFlight = activeExtendedBolus(relevant, now);
  const wave = inFlight ? {
    operationId: inFlight.operationId, status: inFlight.status, requestedUnits: inFlight.insulinU,
    nominalMinutesRemaining: Math.max(0, inFlight.remainingMinutes),
    nominalUnitsRemaining: Number.isFinite(inFlight.insulinU)
      ? rounded(inFlight.insulinU * Math.max(0, inFlight.remainingMinutes) / inFlight.durationMinutes) : null,
    actualDeliveredUnits: null, meaning: 'nominal_uniform_plan_from_action_journal',
  } : null;
  const unresolved = previous.filter(item =>
    ['aaps_bolus', 'aaps_extended_bolus', 'aaps_cancel_extended_bolus'].includes(item.action) &&
    !['failed', 'succeeded'].includes(item.status))
    .map(item => ({operationId: item.operationId ?? null, action: item.action, status: item.status}));

  let effect = {status: 'unavailable', reason: 'no_validated_curve_and_measured_delivery_timeline'};
  if (simulation) {
    const {curve, sensitivityMmolPerU, sensitivityChanges = [], deliveries, baselineBasal} = simulation;
    if (baselineBasal !== undefined && (!Array.isArray(baselineBasal) ||
        baselineBasal.some(({delivery}) => !(delivery?.durationMinutes > 0)))) {
      throw new RangeError('Baseline basal must contain continuous delivery segments');
    }
    const netAboveBaseline = baselineBasal !== undefined;
    const components = [...deliveries.map(entry => ({...entry, sign: 1})),
      ...(baselineBasal ?? []).map(entry => ({...entry, sign: -1}))];
    const schedule = sensitivitySchedule(sensitivityMmolPerU, sensitivityChanges, now);
    const agedDeliveries = components.map(({startedAt, delivery, sign}) => {
      const age = (now - startedAt) / 60000;
      if (!Number.isFinite(age) || age < 0) throw new RangeError('Invalid simulated delivery time');
      return {age, delivery, sign, stop: delivery.stopMinute ?? delivery.durationMinutes ?? 0};
    });
    const end = agedDeliveries.reduce((latest, {age, stop}) => Math.max(latest, curve.at(-1)[0] + stop - age),
      horizons.at(-1));
    const steps = schedule.filter(point => point.minutes <= end);
    const times = [...new Set([...horizons, ...steps.map(point => point.minutes), end])].sort((a, b) => a - b);
    const committedU = times.map(() => 0);
    const plannedU = times.map(() => 0);
    let residualU = 0;
    let deliveredU = 0;
    let pendingU = 0;
    let activity = 0;
    for (const {age, delivery, sign, stop} of agedDeliveries) {
      const sampleMinutes = times.map(minutes => age + minutes);
      // Integrate the unit-area activity kernel with scale 1 first. Apply
      // sensitivity on the effect timeline, not at the time of injection.
      const full = simulateInsulinEffect({curve, sensitivityMmolPerU: 1, delivery, sampleMinutes});
      const completed = simulateInsulinEffect({curve, sensitivityMmolPerU: 1,
        delivery: {...delivery, stopMinute: Math.min(age, stop)}, sampleMinutes});
      const current = completed[0];
      if (sign === 1) {
        deliveredU += current.simulatedDeliveredU;
        pendingU += full[0].plannedRemainingU;
      }
      residualU += sign * current.remainingEffectOfDeliveredMmolL;
      activity += sign * current.activityUPerMinute;
      for (const [i, point] of completed.entries()) {
        committedU[i] += sign * (point.cumulativeGlucoseChangeMmolL - current.cumulativeGlucoseChangeMmolL);
        plannedU[i] += sign * (full[i].cumulativeGlucoseChangeMmolL - point.cumulativeGlucoseChangeMmolL);
      }
    }
    const committed = [0];
    const planned = [0];
    let segment = 0;
    for (let i = 1; i < times.length; i++) {
      while (steps[segment + 1]?.minutes <= times[i - 1]) segment++;
      const {value} = steps[segment];
      committed.push(committed[i - 1] + (committedU[i] - committedU[i - 1]) * value);
      planned.push(planned[i - 1] + (plannedU[i] - plannedU[i - 1]) * value);
    }
    effect = {status: 'estimated', source: 'synthetic_delivery_timeline',
      calculationBasis: netAboveBaseline ? 'net_of_configured_basal' : 'absolute_delivery',
      simulatedDeliveredU: rounded(deliveredU), simulatedPlannedRemainingU: rounded(pendingU),
      estimatedResidualEquivalentU: rounded(residualU), remainingEffectMmolL: rounded(-committed.at(-1)),
      currentActivityUPerMinute: rounded(activity),
      currentGlucoseRateMmolLPerMinute: rounded(-activity * steps[0].value),
      sensitivity: {unit: 'mmol/L/U', defaultValue: sensitivityMmolPerU, currentValue: steps[0].value,
        changes: steps, throughMinutes: end},
      next: horizons.slice(1).map((minutes, index) => {
        const i = times.indexOf(minutes);
        const fromMinutes = horizons[index];
        const previousIndex = times.indexOf(fromMinutes);
        return {minutes, fromMinutes,
          estimatedGlucoseChangeMmolL: rounded(committed[i]),
          plannedOnlyGlucoseChangeMmolL: rounded(planned[i]),
          combinedGlucoseChangeMmolL: rounded(committed[i] + planned[i]),
          intervalDeliveredEffectMmolL: rounded(committed[i] - committed[previousIndex]),
          intervalPlannedEffectMmolL: rounded(planned[i] - planned[previousIndex])};
      })};
  }
  return {asOf: new Date(now).toISOString(), relayIob: report, profileDiaHours: profile?.diaHours ?? null,
    journalAvailable: Boolean(journalAvailable), nominalExtendedPlan: wave, unresolvedOperations: unresolved, effect};
}
