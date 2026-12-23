import {createHash} from 'node:crypto';
import {glucoseReadings} from './goal-activity-evidence.mjs';

const minute = 60000;
const iso = at => new Date(at).toISOString();
const round = value => Math.round(value * 100) / 100;
const fields = {basal: 'U/h', sens: 'glucose/U', carbratio: 'g/U', target_low: 'glucose', target_high: 'glucose'};
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const timestamp = row => {
  const at = row.date ?? row.created_at ?? row.dateString;
  return typeof at === 'number' ? at : Date.parse(at);
};

export function profileAt(profile, asOf) {
  const unavailable = reason => ({status: 'unavailable', reason, evidenceId: 'ns.profile.active'});
  const now = Date.parse(asOf);
  if (!Number.isFinite(now)) return unavailable('invalid_time');
  const selected = profile?.store?.[profile.defaultProfile];
  if (!selected) return unavailable('missing_named_profile');
  let format;
  try { format = new Intl.DateTimeFormat('en-CA', {timeZone: selected.timezone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'}); }
  catch { return unavailable('invalid_timezone'); }
  if (!selected.timezone) return unavailable('missing_timezone');
  const local = at => {
    const parts = Object.fromEntries(format.formatToParts(at).map(part => [part.type, part.value]));
    return {date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}`,
      seconds: +parts.hour * 3600 + +parts.minute * 60 + +parts.second};
  };
  const current = local(now);
  const values = {};
  const schedules = {};
  for (const [key, unit] of Object.entries(fields)) {
    const schedule = selected[key];
    if (!Array.isArray(schedule) || !schedule.length) { values[key] = {status: 'unavailable'}; continue; }
    const rows = schedule.map(row => {
      const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(row.time ?? '');
      const seconds = Number.isFinite(row.timeAsSeconds) ? row.timeAsSeconds : match
        ? +match[1] * 3600 + +match[2] * 60 + +(match[3] ?? 0) : NaN;
      return {seconds, value: typeof row.value === 'number' ? row.value : Number(row.value),
        validValue: typeof row.value === 'number' || (typeof row.value === 'string' && row.value.trim().length > 0)};
    }).sort((a, b) => a.seconds - b.seconds);
    if (rows.some((row, i) => !Number.isInteger(row.seconds) || row.seconds % 60 !== 0 || row.seconds < 0 || row.seconds >= 86400 ||
        !row.validValue || !Number.isFinite(row.value) || row.value < 0 || (key !== 'basal' && row.value === 0) ||
        (i > 0 && row.seconds === rows[i - 1].seconds))) {
      values[key] = {status: 'unavailable', reason: 'invalid_schedule'}; continue;
    }
    const active = rows.findLast(row => row.seconds <= current.seconds) ?? rows.at(-1);
    const displayTime = seconds => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map(value => String(value).padStart(2, '0')).join(':');
    values[key] = {status: 'available', value: active.value,
      unit: unit.replace('glucose', selected.units ?? profile.units ?? 'unknown_glucose_unit'),
      segmentStartLocal: displayTime(active.seconds), nextChange: null};
    schedules[key] = {rows, active};
  }
  // Scan actual UTC minutes so DST gaps/folds and reversed Etc/GMT signs follow Intl rules.
  for (let at = Math.floor(now / minute) * minute + minute; at <= now + 26 * 60 * minute; at += minute) {
    if (Object.keys(schedules).every(key => values[key].nextChange || schedules[key].rows.every(row => row.value === schedules[key].active.value))) break;
    const future = local(at);
    for (const [key, {rows, active}] of Object.entries(schedules)) {
      if (values[key].nextChange) continue;
      const next = rows.findLast(row => row.seconds <= future.seconds) ?? rows.at(-1);
      if (next.value !== active.value) values[key].nextChange = {at: iso(at), localDate: future.date, localTime: future.time, value: next.value};
    }
  }
  return {evidenceId: 'ns.profile.active', source: 'nightscout', status: 'available',
    name: profile.defaultProfile, timezone: selected.timezone, localDate: current.date, localTime: current.time,
    meaning: 'scheduled_profile_not_measured_delivery', units: selected.units ?? profile.units ?? null,
    diaHours: selected.dia ?? null, values};
}

export function observationIndex(snapshot) {
  const collections = {};
  for (const key of ['entries', 'treatments']) {
    const unavailable = snapshot.unavailableCollections?.includes(key) || !Array.isArray(snapshot[key]);
    collections[key] = {available: !unavailable, rows: unavailable ? [] : snapshot[key].map(row => ({
      id: String(row._id ?? row.id ?? hash(row)), at: timestamp(row), hash: hash(row),
      stableId: row._id != null || row.id != null,
    }))};
  }
  return {asOf: snapshot.asOf, rangeStart: snapshot.rangeStart, collections};
}

export function windowChanges(current, previous) {
  const since = Date.parse(current.rangeStart);
  const until = Date.parse(current.asOf);
  const output = {evidenceId: 'ns.window.changes', source: 'nightscout', since: current.rangeStart ?? null,
    asOf: current.asOf, previousAsOf: previous?.asOf ?? null, collections: {}};
  for (const [name, collection] of Object.entries(current.collections)) {
    const old = previous?.collections?.[name];
    if (!old?.available || !collection.available || !Number.isFinite(since) || !Number.isFinite(until)) {
      output.collections[name] = {status: 'not_comparable'}; continue;
    }
    const before = new Map(old.rows.map(row => [row.id, row]));
    const after = new Map(collection.rows.map(row => [row.id, row]));
    const added = collection.rows.filter(row => !before.has(row.id)).length;
    const modified = collection.rows.filter(row => row.stableId && before.has(row.id) && before.get(row.id).hash !== row.hash).length;
    const removed = old.rows.filter(row => !after.has(row.id));
    const agedOut = removed.filter(row => Number.isFinite(row.at) && row.at < since).length;
    const inWindowMissing = removed.filter(row => Number.isFinite(row.at) && row.at >= since && row.at <= until).length;
    output.collections[name] = {status: 'compared', added, modified, agedOut, inWindowMissing,
      unclassifiedMissing: removed.length - agedOut - inWindowMissing,
      deletionProven: false, identityLimit: 'Rows without stable IDs cannot distinguish edits from replacement.'};
  }
  return output;
}

export function cgmFacts(snapshot) {
  const asOf = Date.parse(snapshot.asOf);
  const points = glucoseReadings(snapshot, asOf - 4 * 60 * minute, asOf);
  const episodes = [];
  let episode;
  for (let index = 0; index < points.length; index++) {
    const [at, value] = points[index];
    const prev = points[index - 1];
    const contiguous = prev && at - prev[0] <= 10 * minute;
    if (episode && !contiguous) episode = undefined;
    if (value < 70) {
      if (!episode) {
        episode = {firstLowAt: iso(at), lastLowAt: iso(at), lowSampleCount: 0, observedSpanMinutes: 0,
          onsetBracket: contiguous && prev[1] >= 70 ? [iso(prev[0]), iso(at)] : null, recoveryBracket: null};
        episodes.push(episode);
      }
      episode.lastLowAt = iso(at);
      episode.lowSampleCount++;
      episode.observedSpanMinutes = (at - Date.parse(episode.firstLowAt)) / minute;
    } else if (episode) {
      episode.recoveryBracket = [episode.lastLowAt, iso(at)];
      episode = undefined;
    }
  }
  const latest = points.at(-1);
  const rates = [5, 15, 30].map(minutes => {
    if (!latest) return {minutes, status: 'unavailable'};
    const target = latest[0] - minutes * minute;
    const earlier = points.filter(([at]) => at < latest[0] && Math.abs(at - target) <= 2.5 * minute)
      .sort((a, b) => Math.abs(a[0] - target) - Math.abs(b[0] - target))[0];
    return earlier ? {minutes, from: iso(earlier[0]), to: iso(latest[0]),
      elapsedMinutes: (latest[0] - earlier[0]) / minute, deltaMgdl: round(latest[1] - earlier[1]),
      rateMgdlPerMinute: round((latest[1] - earlier[1]) / ((latest[0] - earlier[0]) / minute))} : {minutes, status: 'unavailable'};
  });
  return {evidenceId: 'ns.cgm.facts', source: 'nightscout', units: 'mg/dL',
    current: latest ? {at: iso(latest[0]), value: latest[1], ageMinutes: round((asOf - latest[0]) / minute)} : null,
    recent: points.slice(-12).map(([at, value]) => ({at: iso(at), value})), rates,
    thresholdMgdl: 70, lowEpisodes: episodes, durationMeaning: 'sample_span_not_exact_threshold_crossing'};
}

export function decisionFacts(snapshot, previousIndex) {
  if (!snapshot || !Number.isFinite(Date.parse(snapshot.asOf))) return {status: 'unavailable'};
  const index = observationIndex(snapshot);
  return {status: 'available', asOf: snapshot.asOf, revision: hash(index),
    profile: profileAt(snapshot.profile, snapshot.asOf), treatments: treatmentFacts(snapshot),
    cgm: cgmFacts(snapshot), window: windowChanges(index, previousIndex)};
}

export function treatmentFacts(snapshot) {
  if (!Array.isArray(snapshot.treatments) || snapshot.unavailableCollections?.includes('treatments')) {
    return {status: 'unavailable', source: 'nightscout'};
  }
  const now = Date.parse(snapshot.asOf);
  const byId = new Map(), conflicts = new Set();
  let invalidTimeRows = 0;
  for (const row of snapshot.treatments) {
    const at = timestamp(row);
    if (!Number.isFinite(at)) { invalidTimeRows++; continue; }
    if (at > now) continue;
    const id = String(row._id ?? row.id ?? hash(row));
    if (byId.has(id) && hash(byId.get(id).row) !== hash(row)) conflicts.add(id);
    byId.set(id, {id, at, row});
  }
  const rows = [...byId.values()].filter(item => !conflicts.has(item.id)).sort((a, b) => a.at - b.at);
  const summarize = since => {
    const selected = rows.filter(item => item.at >= since);
    return {from: iso(since), through: snapshot.asOf, scope: 'available_records_only',
      byEventType: ['Meal Bolus', 'Correction Bolus', 'Bolus', 'Carb Correction', 'Bolus Wizard'].map(eventType => {
        const events = selected.filter(item => item.row.eventType === eventType);
        const doses = events.filter(item => typeof item.row.insulin === 'number' && Number.isFinite(item.row.insulin) && item.row.insulin >= 0);
        const carbs = events.filter(item => typeof item.row.carbs === 'number' && Number.isFinite(item.row.carbs) && item.row.carbs > 0);
        const recordedInsulinU = ['Bolus Wizard', 'Carb Correction'].includes(eventType)
          ? null : doses.length ? Math.round(doses.reduce((sum, item) => sum + item.row.insulin, 0) * 1e6) / 1e6 : 0;
        const recordedCarbsG = carbs.length ? Math.round(carbs.reduce((sum, item) => sum + item.row.carbs, 0) * 1e6) / 1e6 : 0;
        return {eventType, recordCount: events.length, insulinRecordCount: doses.length,
          missingInsulinCount: events.length - doses.length,
          insulinU: ['Bolus Wizard', 'Carb Correction'].includes(eventType) || doses.length !== events.length
            ? null : recordedInsulinU,
          recordedInsulinU,
          carbRecordCount: carbs.length,
          recordedCarbsG,
          meaning: eventType === 'Bolus Wizard' ? 'calculator_records_not_delivered_boluses' : 'recorded_not_independently_verified_delivery'};
      })};
  };
  const meal = rows.findLast(item => item.row.eventType === 'Meal Bolus');
  const basals = rows.filter(item => item.row.eventType === 'Temp Basal');
  const tempBasals = basals.slice(-4).map(item => {
    const duration = item.row.duration;
    const end = typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? item.at + duration * minute : NaN;
    const next = basals.find(candidate => candidate.at > item.at);
    return {id: item.id, startAt: iso(item.at), durationMinutes: Number.isFinite(end) ? duration : null,
      absoluteUph: item.row.absolute ?? null, percent: item.row.percent ?? null,
      nominalEndAt: Number.isFinite(end) ? iso(end) : null,
      minutesUntilNominalEnd: Number.isFinite(end) ? round((end - now) / minute) : null,
      subsequentTempBasalAt: next ? iso(next.at) : null, endId: item.row.endId ?? null,
      currentDeliveryVerified: false, meaning: 'record_schedule_not_current_pump_state'};
  });
  return {status: 'available', source: 'nightscout', asOf: snapshot.asOf,
    invalidTimeRows, conflictingIdsExcluded: conflicts.size, duplicateIdentity: 'stable_id_or_identical_row',
    last4Hours: summarize(now - 240 * minute),
    sinceLatestMealBolus: meal ? {...summarize(meal.at), mealId: meal.id,
      profileScheduleAtMeal: profileAt(snapshot.profile, iso(meal.at)),
      profileScope: 'current_profile_evaluated_at_event_time_not_verified_historical_profile'} : null,
    tempBasals};
}
