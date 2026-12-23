import {currentExcursion} from './device-review-evidence.mjs';
import {matchNextWake} from './goal-next-wake.mjs';
import {recordCgmTriggers} from './goal-wake-triggers.mjs';

export function replaySimulation(next, run, glucose) {
  const start = Math.round(run.start * 1000);
  const end = start + Math.round(run.hours * 3600000);
  if (next.simulation && end <= next.simulation.end) return null;
  const samples = run.points.map(([seconds, value]) => ({date:start + Math.round(seconds * 1000), sgv:value * 18}));
  const events = [];
  const history = (next.simulation?.samples ?? []).filter(p => p.date >= start - 4 * 3600000 && p.date < start);
  let group;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    recordCgmTriggers(next, [sample], sample.date, glucose);
    events.push(...(next.pendingCgmTriggers ?? []));
    delete next.pendingCgmTriggers;
    group ??= matchNextWake(next.nextWakeGroup, {now: sample.date, cgm: next.cgmWake, entries: history.concat(samples.slice(0, i + 1))});
  }
  if (group) delete next.nextWakeGroup;
  const previous = (next.simulation?.samples ?? []).filter(p => p.date >= end - 86400000 && p.date < start);
  next.simulation = {end, offsetMs:run.offsetMs, samples:previous.concat(samples).filter(p => p.date >= end - 86400000)};
  return {end, group, events};
}

export function simulatedObservation(result, simulation, minutes, wallNow) {
  if (Number.isSafeInteger(result.patientClockOffsetMs)) {
    const shift = result.patientClockOffsetMs, h = result.glucoseHistory;
    const project = p => p && {...p, at:p.at+shift};
    return {...result, asOf:new Date(wallNow+shift).toISOString(), deviceStatusReadAt:result.asOf, glucoseHistory:{
      ...h, source:'DiabetSim', timeBasis:'simulation', from:new Date(Date.parse(h.from)+shift).toISOString(),
      currentExcursion:h.currentExcursion ? {...h.currentExcursion, firstSampleAt:h.currentExcursion.firstSampleAt+shift,
        lastSampleAt:h.currentExcursion.lastSampleAt+shift} : null, samples:h.samples.map(project), latest:project(h.latest)}};
  }
  if (!simulation) return result;
  const now = wallNow + simulation.offsetMs;
  const from = now - minutes * 60000;
  const points = simulation.samples.filter(p => p.date >= from && p.date <= now)
    .map(p => ({at:p.date, mmolL:Math.round(p.sgv / 18 * 1000) / 1000}));
  // After the jump, fresh relay reports continue at the same clock offset.
  for (const p of result.glucoseHistory.samples) {
    const at = p.at + simulation.offsetMs;
    if (at > simulation.end && at >= from && at <= now) points.push({...p, at});
  }
  const values = points.map(p => p.mmolL);
  const samples = points.length <= 48 ? points : Array.from({length:48}, (_, i) => points[Math.round(i * (points.length - 1) / 47)]);
  return {...result, asOf:new Date(now).toISOString(), deviceStatusReadAt:result.asOf, glucoseHistory:{
    source:'simulation', timeBasis:'simulation', unit:'mmol/L', status:points.length ? 'available' : result.glucoseHistory.status,
    monitoredRange:result.glucoseHistory.monitoredRange ?? null,
    currentExcursion:currentExcursion(points,result.glucoseHistory.monitoredRange,'simulation'),
    from:new Date(from).toISOString(), count:points.length, samples, latest:points.at(-1) ?? null,
    min:values.length ? Math.min(...values) : null, max:values.length ? Math.max(...values) : null}};
}
