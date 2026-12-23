import {glucoseScore} from './glucose-score.mjs';
import {glucoseReadings} from './goal-activity-evidence.mjs';
import {simulateInsulinEffect} from './insulin-effect-simulation.mjs';

const hour = 60 * 60_000;
const boluses = new Set(['Bolus', 'Meal Bolus', 'Correction Bolus', 'SMB', 'Combo Bolus']);
const value = x => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null;
const mmol = mgdl => Math.round(mgdl / 1.8) / 10;

function insulinActivity(insulin, now, diaHours) {
  const duration = diaHours * 60;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 1440) {
    return {status: 'missing-duration'};
  }
  const startAt = now - 3 * hour;
  const doses = insulin.filter(row => row.type !== 'Combo Bolus' && row.at + duration * 60_000 >= startAt);
  if (!doses.length) return {status: 'missing-doses'};
  const endAt = Math.max(now + hour, ...doses.map(row => row.at + duration * 60_000));
  const curve = [[0, 0], [duration / 3, 1], [duration, 0]];
  const times = Array.from({length: Math.ceil((endAt - startAt) / 300_000) + 1},
    (_, i) => Math.min(endAt, startAt + i * 300_000));
  times.push(now);
  const points = [...new Set(times)].sort((a, b) => a - b).map(at => ({at, activity: 0}));
  for (const dose of doses) {
    const indices = points.map((p, index) => [p.at, index]).filter(([at]) => at >= dose.at);
    const contribution = simulateInsulinEffect({curve, sensitivityMmolPerU: 1, delivery: {units: dose.insulinU},
      sampleMinutes: indices.map(([at]) => (at - dose.at) / 60_000)});
    for (const [i, result] of contribution.entries()) points[indices[i][1]].activity += result.activityUPerMinute;
  }
  return {status: 'estimated', now, durationMinutes: duration,
    points: points.map(p => ({...p, activity: Math.round(p.activity * 1e6) / 1e6}))};
}

function readingDistribution(readings, profile) {
  const low = profile?.values?.target_low?.value;
  const high = profile?.values?.target_high?.value;
  const units = String(profile?.units ?? '').trim().toLowerCase();
  const unit = ['mg/dl', 'mgdl'].includes(units) ? 'mg/dL' :
    ['mmol/l', 'mmol'].includes(units) ? 'mmol/L' : null;
  if (!unit || !Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high < low) return null;
  const result = {low, high, unit};
  if (low === high) return result;
  // Compare the original CGM readings before rounding them for chart labels.
  const counts = {below: 0, within: 0, above: 0};
  for (const [, mgdl] of readings) {
    const reading = unit === 'mg/dL' ? mgdl : mgdl / 18;
    counts[reading < low ? 'below' : reading > high ? 'above' : 'within']++;
  }
  return {...result, counts};
}

// Uploading app and pump identity identify a data source, not who initiated a treatment.
export function treatmentOrigin(row) {
  const roles = new Set();
  const owners = [row.source,row.origin,row.actor];
  if (owners.some(owner=>['manual','user','patient'].includes(owner)) || row.isManual === true) roles.add('manual');
  if (owners.includes('agent')) roles.add('agent');
  if (owners.some(owner=>['loop','closed_loop','automated'].includes(owner)) || row.isAutomated === true || row.isSMB === true ||
      row.type === 'SMB' || row.bolusType === 'SMB' || row.eventType === 'SMB') roles.add('loop');
  const command = row.operationId ?? row.command_id ?? row.commandId;
  const request = row.clientRequestId ?? row.client_request_id;
  return {actor:roles.size === 1 ? [...roles][0] : 'unknown',
    ...(roles.size > 1 && {actorConflict:true}),
    ...(typeof request === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request) && {clientRequestId:request.toLowerCase()}),
    ...(typeof command === 'string' && /^cmd_[a-zA-Z0-9_-]{1,100}$/.test(command) && {operationId:command})};
}

function priorDaySeries(snapshot, now, daysAgo) {
  if (!snapshot?.entries?.length) return [];
  const shiftMs = daysAgo * 24 * hour;
  // Include +2h lookahead so prior-day curves align through today's future forecast zone as well
  const from = now - shiftMs - 24 * hour;
  const to = Math.min(now, now - shiftMs + 2 * hour);
  const raw = glucoseReadings({...snapshot, entries: snapshot.entries.filter(row => row.isValid !== false)}, from, to);
  const out = [];
  let lastKept = -Infinity;
  for (const [origAt, mgdl] of raw) {
    if (origAt - lastKept < 4.5 * 60_000) continue;
    lastKept = origAt;
    out.push({at: origAt + shiftMs, origAt, mmolL: mmol(mgdl)});
  }
  return out;
}

export function deviceTrend(snapshot, now, target, profile) {
  const start = now - 72 * hour;
  const scoreStart = now - 24 * hour;
  const readings = snapshot ? glucoseReadings({...snapshot,
    entries: snapshot.entries?.filter(row => row.isValid !== false)}, start, now) : [];
  const scoreReadings = readings.filter(([at]) => at >= scoreStart);
  const points = readings.map(([at, mgdl]) => ({at, mmolL: mmol(mgdl)}));
  const priorDays = {
    yesterday: priorDaySeries(snapshot, now, 1),
    dayBefore: priorDaySeries(snapshot, now, 2),
  };
  const insulin = [];
  const basal = [];
  const carbs = [];
  const seen = new Set();
  for (const row of snapshot?.treatments ?? []) {
    if (row.isValid === false || row.cmd || row.kind === 'command_record') continue;
    const stamp = row.date ?? row.created_at ?? row.dateString;
    const at = typeof stamp === 'number' ? stamp : Date.parse(stamp);
    if (!Number.isFinite(at) || at < start || at > now) continue;
    const id = row._id ?? row.id ?? JSON.stringify([at, row.eventType, row.insulin, row.carbs, row.absolute, row.percent, row.duration]);
    if (seen.has(id)) continue;
    seen.add(id);
    const insulinU = value(row.insulin) ?? (row.eventType === 'Combo Bolus' ? value(row.enteredinsulin) : null);
    if (boluses.has(row.eventType) && insulinU > 0) {
      const duration = row.eventType === 'Combo Bolus' ? value(row.duration) : null;
      insulin.push({at, insulinU, type: row.eventType, ...(duration > 0 ? {duration} : {}), ...treatmentOrigin(row)});
    }
    const carbsG = value(row.carbs);
    const fatG = value(row.fat ?? row.fatG);
    const proteinG = value(row.protein ?? row.proteinG);
    if (carbsG > 0 || fatG > 0 || proteinG > 0) {
      const notes = typeof row.notes === 'string' && row.notes.trim() ? row.notes.trim().slice(0, 120) : '';
      const food = typeof row.food === 'string' && row.food.trim() ? row.food.trim().slice(0, 80) : (notes ? notes.slice(0, 60) : '');
      const tagMatch = `${food} ${notes}`.match(/\[(?:absorption|meal):([a-z_]+)\]/i);
      const absorptionType = typeof row.absorptionType === 'string' && row.absorptionType.trim()
        ? row.absorptionType.trim().toLowerCase()
        : (tagMatch?.[1]?.toLowerCase() ?? null);
      carbs.push({
        at,
        carbsG: carbsG ?? 0,
        ...(fatG > 0 ? {fatG} : {}),
        ...(proteinG > 0 ? {proteinG} : {}),
        ...(food ? {food} : {}),
        ...(notes && notes !== food ? {notes} : {}),
        ...(absorptionType ? {absorptionType} : {}),
        ...treatmentOrigin(row),
      });
    }
    if (row.eventType === 'Temp Basal') {
      const rateUph = value(row.absolute) ?? (row.temp === 'absolute' ? value(row.rate) : null);
      const percent = value(row.percent) ?? (row.temp === 'percent' ? value(row.rate) : null);
      const duration = value(row.duration);
      if (rateUph !== null || percent !== null || duration === 0) {
        basal.push({at, rateUph, percent, duration, ...treatmentOrigin(row)});
      }
    }
  }
  const dia = snapshot?.profile?.store?.[snapshot.profile.defaultProfile]?.dia;
  return {endAt: now, points, priorDays, glucoseScore:glucoseScore(scoreReadings,now), distribution: readingDistribution(scoreReadings, profile),
    insulin: insulin.sort((a, b) => a.at - b.at),
    basal: basal.sort((a, b) => a.at - b.at),
    carbs: carbs.sort((a, b) => a.at - b.at),
    insulinActivity: insulinActivity(insulin, now, typeof dia === 'number' || typeof dia === 'string' && dia.trim() ? Number(dia) : NaN),
    target: target ? {
      low: target.unit === 'mg/dL' ? mmol(target.min) : target.min,
      high: target.unit === 'mg/dL' ? mmol(target.max) : target.max,
    } : {low: 4.0, high: 8.0}};
}
