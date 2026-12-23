import {currentExcursion, recentDeviceCommands, reconcileTimedOutCommands} from './device-review-evidence.mjs';
import {AapsRelayClient} from '../dist/goal-shared.mjs';
import {NightscoutReader} from '../skill-source/skills/blood-glucose-management/runtime/dist/index.js';
import {deviceEquipment} from './dsh-device-equipment.mjs';
import {deviceTrend} from './dsh-device-trend.mjs';
import {managedDeviceWriteMode} from './dsh-goal-config.mjs';
import {profileAt} from './goal-decision-facts.mjs';
import {projectDeviceEvidence, reportedAapsLoop} from './goal-device-policy.mjs';
import {profileForSnapshot} from './goal-instance-config.mjs';

const hour = 3_600_000;
const day = 24 * hour;
const optional = task => task.catch(() => null);
const stamp = value => typeof value === 'number' ? value : Date.parse(value);
const VIRTUAL_PUMP_TYPES = new Set(['GENERIC_AAPS', 'VIRTUAL_PUMP', 'DEMO', 'SIMULATION']);
const normalizePumpType = value => String(value ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');

function treatmentTimeMs(row) {
  const s = row?.date ?? row?.created_at ?? row?.dateString ?? row?.mills;
  const n = typeof s === 'number' ? s : Date.parse(s);
  return Number.isFinite(n) ? n : null;
}

export function filterMixedVirtualPumpTreatments(treatments = []) {
  const valid = (Array.isArray(treatments) ? treatments : [])
    .filter(row => row && !row.cmd && row.kind !== 'command_record' && row.isValid !== false);
  const hasRealPhysicalPump = valid.some(row => {
    const pt = normalizePumpType(row.pumpType);
    return Boolean(pt) && !VIRTUAL_PUMP_TYPES.has(pt) && (Number(row.insulin) > 0 || row.eventType === 'Temp Basal');
  });
  if (!hasRealPhysicalPump) return {treatments: valid, hasRealPhysicalPump: false, filteredVirtualCount: 0, virtualTimes: [], realTimes: []};
  const kept = [];
  const virtualTimes = [];
  const realTimes = [];
  let filteredVirtualCount = 0;
  let latestRealPump = null;
  let latestSiteChangeAt = null;
  const realSerialFirstAt = new Map();
  for (const row of valid) {
    const pt = normalizePumpType(row.pumpType);
    const at = treatmentTimeMs(row);
    const evType = String(row.eventType ?? '');
    if (at !== null && !VIRTUAL_PUMP_TYPES.has(pt) && /^(Site Change|Insulin Change|Pod Change|Sensor Start)$/i.test(evType) && !/Sensor/i.test(evType)) {
      if (latestSiteChangeAt === null || at > latestSiteChangeAt) latestSiteChangeAt = at;
    }
    if (VIRTUAL_PUMP_TYPES.has(pt)) {
      filteredVirtualCount++;
      if (at !== null && (Number(row.insulin) > 0 || row.eventType === 'Temp Basal')) virtualTimes.push(at);
    } else {
      kept.push(row);
      if (pt && at !== null && (Number(row.insulin) > 0 || row.eventType === 'Temp Basal')) {
        realTimes.push(at);
        const serial = typeof row.pumpSerial === 'string' && row.pumpSerial.trim() ? row.pumpSerial.trim() : null;
        if (serial) {
          const prevFirst = realSerialFirstAt.get(serial);
          if (prevFirst === undefined || at < prevFirst) realSerialFirstAt.set(serial, at);
        }
        if (!latestRealPump || at > latestRealPump.lastAt) {
          latestRealPump = {pumpType: pt, pumpSerial: serial, lastAt: at};
        }
      }
    }
  }
  const pumpIdentity = latestRealPump
    ? {
      pumpType: latestRealPump.pumpType,
      pumpSerial: latestRealPump.pumpSerial,
      lastAt: latestRealPump.lastAt,
      firstAt: latestRealPump.pumpSerial ? (realSerialFirstAt.get(latestRealPump.pumpSerial) ?? latestRealPump.lastAt) : latestRealPump.lastAt,
    }
    : null;
  return {treatments: kept, hasRealPhysicalPump: true, filteredVirtualCount, virtualTimes, realTimes, pumpIdentity, latestSiteChangeAt};
}

/**
 * Isolates the real bound device's Nightscout `devicestatus` when multiple uploaders
 * (such as a virtual GENERIC_AAPS phone/simulator alongside a physical EOPatch/Medtronic phone)
 * share the same Nightscout database.
 */
export function selectMatchingDeviceStatus(devices = [], {
  relayDeviceName = null,
  hasRealPhysicalPump = false,
  virtualTimes = [],
  realTimes = [],
} = {}) {
  const list = Array.isArray(devices) ? devices.filter(r => r && r.isValid !== false) : [];
  if (!list.length) {
    return {status: undefined, selectedDevice: null, excludedVirtualDevices: [], allDevices: [], matchedRelayDevice: false};
  }

  const allDevices = [...new Set(list.map(r => String(r.device || '').trim()).filter(Boolean))];
  const virtualDevices = new Set();

  // 1. Detect uploaders explicitly configured as virtual pumps or correlating exclusively with GENERIC_AAPS treatments
  const nearAny = (ts, arr, tolMs = 20_000) => Number.isFinite(ts) && arr.some(t => Math.abs(t - ts) <= tolMs);
  const virtHits = new Map();
  const realHits = new Map();
  for (const row of list) {
    const dev = String(row.device || '').trim();
    if (!dev) continue;
    const cfgPump = normalizePumpType(row.configuration?.pump);
    if (VIRTUAL_PUMP_TYPES.has(cfgPump)) virtualDevices.add(dev);
    const oa = row.openaps;
    const enactedAt = oa?.enacted ? Date.parse(oa.enacted.timestamp || oa.enacted.deliverAt || row.created_at) : NaN;
    const sugAt = oa?.suggested?.units > 0 ? Date.parse(oa.suggested.timestamp || oa.suggested.deliverAt || row.created_at) : NaN;
    for (const ts of [enactedAt, sugAt]) {
      if (!Number.isFinite(ts)) continue;
      if (nearAny(ts, virtualTimes)) virtHits.set(dev, (virtHits.get(dev) || 0) + 1);
      if (nearAny(ts, realTimes)) realHits.set(dev, (realHits.get(dev) || 0) + 1);
    }
  }
  if (hasRealPhysicalPump) {
    for (const [dev, vCount] of virtHits.entries()) {
      if (vCount >= 1 && !(realHits.get(dev) > 0)) virtualDevices.add(dev);
    }
  }

  // 2. If Relay reports the exact bound phone name (e.g. "Xiaomi 24094RAD4C"), strongly match it
  const needle = String(relayDeviceName || '').trim().toLowerCase();
  const matchedRelayRows = needle
    ? list.filter(r => {
      const dev = String(r.device || '').trim().toLowerCase();
      return dev && (dev === needle || dev.endsWith('//' + needle) || dev.includes(needle));
    })
    : [];

  if (matchedRelayRows.length) {
    // Only use openaps/loop from the matched relay device itself — NEVER fall back to another polluted virtual device
    const preferred = matchedRelayRows.findLast(r => r.openaps || r.loop) ?? matchedRelayRows.at(-1);
    const excluded = allDevices.filter(d => d !== preferred.device);
    return {
      status: preferred,
      selectedDevice: preferred.device ?? null,
      excludedVirtualDevices: excluded,
      allDevices,
      matchedRelayDevice: true,
    };
  }

  // 3. Otherwise, when a real physical pump is present, strip out all virtual-pump uploader devices
  if (hasRealPhysicalPump && virtualDevices.size) {
    const nonVirtual = list.filter(r => !virtualDevices.has(String(r.device || '').trim()));
    const chosen = nonVirtual.findLast(r => r.openaps || r.loop) ?? nonVirtual.at(-1);
    return {
      status: chosen,
      selectedDevice: chosen?.device ?? null,
      excludedVirtualDevices: [...virtualDevices],
      allDevices,
      matchedRelayDevice: false,
    };
  }

  // 4. Default single-source / pure virtual behavior
  const chosen = list.findLast(r => r.openaps || r.loop) ?? list.at(-1);
  return {
    status: chosen,
    selectedDevice: chosen?.device ?? null,
    excludedVirtualDevices: [],
    allDevices,
    matchedRelayDevice: false,
  };
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function normalizeTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return 'Asia/Shanghai';
  const trimmed = tz.trim();
  try {
    new Intl.DateTimeFormat('en-CA', {timeZone: trimmed});
    return trimmed;
  } catch {}
  const m = /^GMT([+-])(\d{2}):?(\d{2})$/i.exec(trimmed);
  if (m && m[2] === '08' && m[3] === '00' && m[1] === '+') return 'Asia/Shanghai';
  if (m && m[3] === '00') {
    const sign = m[1] === '+' ? '-' : '+';
    const candidate = `Etc/GMT${sign}${Number(m[2])}`;
    try {
      new Intl.DateTimeFormat('en-CA', {timeZone: candidate});
      return candidate;
    } catch {}
  }
  return 'Asia/Shanghai';
}

function scheduleEntriesToNs(entries = []) {
  if (!Array.isArray(entries)) return [];
  return entries.map(row => {
    const val = Number(row?.value);
    const timeStr = String(row?.time ?? '00:00').trim();
    const parts = timeStr.split(':').map(Number);
    const sec = Number.isFinite(Number(row?.timeAsSeconds))
      ? Number(row.timeAsSeconds)
      : ((parts[0] || 0) * 3600) + ((parts[1] || 0) * 60);
    if (!Number.isFinite(val) || !Number.isFinite(sec)) return null;
    const hh = String(Math.floor(sec / 3600) % 24).padStart(2, '0');
    const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    return {time: `${hh}:${mm}`, timeAsSeconds: sec, value: round3(val)};
  }).filter(Boolean).sort((a, b) => a.timeAsSeconds - b.timeAsSeconds);
}

function shiftAndScaleSchedule(entries, {multiplier = 1, timeShiftHours = 0} = {}) {
  const base = scheduleEntriesToNs(entries);
  if (!base.length) return [];
  const shiftSec = Number.isFinite(timeShiftHours) ? Math.trunc(timeShiftHours) * 3600 : 0;
  if (!shiftSec) {
    return base.map(row => ({...row, value: round3(row.value * multiplier)}));
  }
  const shifted = base.map(row => {
    const sec = ((row.timeAsSeconds + shiftSec) % 86400 + 86400) % 86400;
    const hh = String(Math.floor(sec / 3600)).padStart(2, '0');
    const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    return {time: `${hh}:${mm}`, timeAsSeconds: sec, value: round3(row.value * multiplier)};
  }).sort((a, b) => a.timeAsSeconds - b.timeAsSeconds);
  if (shifted[0].timeAsSeconds !== 0) {
    shifted.unshift({time: '00:00', timeAsSeconds: 0, value: shifted.at(-1).value});
  }
  return shifted;
}

export function relayDeviceProfileToDoc(relayProfilePayload) {
  const data = relayProfilePayload?.data ?? relayProfilePayload;
  const prof = data?.profile;
  if (!prof || typeof prof !== 'object') return null;
  const basal = scheduleEntriesToNs(prof.basal);
  const sens = scheduleEntriesToNs(prof.isf ?? prof.sens);
  const carbratio = scheduleEntriesToNs(prof.ic ?? prof.carbratio);
  const target_low = scheduleEntriesToNs(prof.target_low);
  const target_high = scheduleEntriesToNs(prof.target_high);
  if (!basal.length && !sens.length && !carbratio.length) return null;
  const name = String(prof.profile_name || prof.profileName || 'DeviceProfile');
  return {
    defaultProfile: name,
    startDate: data?.updated_at ?? new Date().toISOString(),
    created_at: data?.updated_at ?? new Date().toISOString(),
    units: 'mg/dL',
    _source: 'device_relay',
    _platform: data?.platform ?? prof.platform ?? null,
    _revision: data?.revision ?? null,
    store: {
      [name]: {
        units: 'mg/dL',
        display_units: prof.display_units ?? null,
        timezone: normalizeTimeZone(prof.timezone),
        dia: Number.isFinite(Number(prof.dia)) ? Number(prof.dia) : null,
        insulin_model: prof.insulin_model ?? null,
        max_bolus: Number.isFinite(Number(prof.max_bolus)) ? Number(prof.max_bolus) : null,
        max_basal: Number.isFinite(Number(prof.max_basal)) ? Number(prof.max_basal) : null,
        suspend_threshold: Number.isFinite(Number(prof.suspend_threshold)) ? Number(prof.suspend_threshold) : null,
        basal,
        sens,
        carbratio,
        target_low,
        target_high,
      },
    },
  };
}

export function resolveActiveNightscoutProfile(baseProfile, treatments = [], now = Date.now()) {
  const baseAt = Date.parse(baseProfile?.startDate || baseProfile?.created_at || '') || 0;
  const switches = (Array.isArray(treatments) ? treatments : [])
    .filter(row => row && row.eventType === 'Profile Switch' && row.isValid !== false && row.profileJson)
    .map(row => ({row, at: stamp(row.date ?? row.created_at ?? row.dateString ?? row.mills)}))
    .filter(item => Number.isFinite(item.at) && item.at <= now)
    .sort((a, b) => b.at - a.at);

  for (const {row, at} of switches) {
    const durationMin = Number(row.duration ?? 0);
    if (Number.isFinite(durationMin) && durationMin > 0 && at + durationMin * 60_000 <= now) {
      continue; // Temporary profile switch has expired
    }
    if (baseProfile && at < baseAt) {
      break; // Base profile.json is newer than this switch
    }
    let parsed = null;
    if (typeof row.profileJson === 'string') {
      try { parsed = JSON.parse(row.profileJson); } catch { parsed = null; }
    } else if (row.profileJson && typeof row.profileJson === 'object') {
      parsed = row.profileJson;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const pct = Number.isFinite(Number(row.percentage)) && Number(row.percentage) > 0 ? Number(row.percentage) : 100;
    const shift = Number.isFinite(Number(row.timeshift)) ? Number(row.timeshift) : 0;
    const scale = pct / 100;
    const name = String(row.profile || row.originalProfileName || 'ProfileSwitch');
    const basal = shiftAndScaleSchedule(parsed.basal, {multiplier: scale, timeShiftHours: shift});
    const sens = shiftAndScaleSchedule(parsed.sens, {multiplier: 1 / scale, timeShiftHours: shift});
    const carbratio = shiftAndScaleSchedule(parsed.carbratio, {multiplier: 1 / scale, timeShiftHours: shift});
    const target_low = shiftAndScaleSchedule(parsed.target_low, {multiplier: 1, timeShiftHours: shift});
    const target_high = shiftAndScaleSchedule(parsed.target_high, {multiplier: 1, timeShiftHours: shift});
    if (!basal.length && !sens.length && !carbratio.length) continue;
    const rawUnits = parsed.units ?? baseProfile?.units ?? baseProfile?.store?.[baseProfile?.defaultProfile]?.units ?? 'mg/dL';
    return {
      defaultProfile: name,
      startDate: new Date(at).toISOString(),
      created_at: new Date(at).toISOString(),
      units: rawUnits,
      _source: 'nightscout_profile_switch',
      _profileSwitch: {
        name,
        originalProfileName: row.originalProfileName ?? null,
        percentage: pct,
        timeshiftHours: shift,
        durationMinutes: Number.isFinite(durationMin) ? durationMin : 0,
        switchedAt: new Date(at).toISOString(),
        baseBasal: scheduleEntriesToNs(parsed.basal),
      },
      store: {
        [name]: {
          units: rawUnits,
          timezone: normalizeTimeZone(parsed.timezone ?? baseProfile?.store?.[baseProfile?.defaultProfile]?.timezone),
          dia: Number.isFinite(Number(parsed.dia)) ? Number(parsed.dia) : null,
          basal,
          sens,
          carbratio,
          target_low,
          target_high,
        },
      },
    };
  }
  return baseProfile ?? null;
}

function extractProfileSchedule(profileDoc) {
  const def = profileDoc?.store?.[profileDoc?.defaultProfile];
  if (!def || typeof def !== 'object') return null;
  const pickList = arr => Array.isArray(arr)
    ? arr.map(s => {
        const val = Number(s?.value);
        const sec = Number.isFinite(Number(s?.timeAsSeconds))
          ? Number(s.timeAsSeconds)
          : (() => {
              const parts = String(s?.time ?? '00:00').split(':').map(Number);
              return ((parts[0] || 0) * 3600) + ((parts[1] || 0) * 60);
            })();
        return Number.isFinite(val) && Number.isFinite(sec) ? {timeAsSeconds: sec, value: val} : null;
      }).filter(Boolean).sort((a, b) => a.timeAsSeconds - b.timeAsSeconds)
    : [];
  const sens = pickList(def.sens);
  const carbratio = pickList(def.carbratio);
  const basal = pickList(def.basal);
  if (!sens.length && !carbratio.length && !basal.length) return null;
  return {
    units: def.units ?? null,
    timezone: def.timezone ?? null,
    sens,
    carbratio,
    basal,
  };
}

// Relay GlucoseEntry.time is a UTC database timestamp. Some servers serialize it without a zone.
function relayTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/i.test(value)) return NaN;
  return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : value + 'Z');
}

function mgdl(value, unit) {
  if (!Number.isFinite(value) || value <= 0) return NaN;
  const label = String(unit ?? 'mg/dL').trim().toLowerCase();
  if (label === 'mg/dl' || label === 'mgdl') return value;
  if (label === 'mmol/l' || label === 'mmol') return value * 18;
  return NaN;
}

export async function relayGlucose(client, get, now, hours) {
  // At the relay's 30-second reporting cadence a 24-hour response needs about 2880 rows.
  const windowMs = Math.max(1, hours) * hour;
  const response = await get(client.deviceUrl + '/glucose', {
    headers: client.headers, params: {hours, limit: Math.min(8192, Math.max(4096, hours * 120))},
  });
  const envelope = response.data;
  const data = envelope?.data;
  if (envelope?.status !== 'ok' || data?.device_id !== client.deviceId || !Array.isArray(data.entries)) return null;
  const measured = data.entries.some(row => row?.sampled_at != null);
  const byTime = new Map();
  let invalid = false;
  for (const row of data.entries) {
    if (!row || typeof row !== 'object') { invalid = true; continue; }
    if (row.device_id != null && row.device_id !== client.deviceId) return null;
    // Never insert a report timestamp into a series of sensor sample timestamps.
    if (measured && row.sampled_at == null) continue;
    const reported = relayTime(row.time);
    const at = measured ? relayTime(row.sampled_at) : reported;
    const sgv = mgdl(row.value, row.unit ?? row.units ?? data.unit ?? data.units);
    if (![at, reported, sgv].every(Number.isFinite) || at > reported) { invalid = true; continue; }
    if (at < now - windowMs || at > now || reported > now) continue;
    if (!byTime.has(at) || reported >= byTime.get(at).reported) byTime.set(at, {date: at, sgv, reported});
  }
  if (!byTime.size && invalid) return null;
  const clockJumps = data.model === 'DiabetSim' && Array.isArray(data.clockJumps) && data.clockJumps.every(
    row => Number.isSafeInteger(row?.wallAt) && Number.isSafeInteger(row?.jumpMs) && row.jumpMs > 0) ? data.clockJumps : null;
  return {clockJumps, patientClock: data.model === 'DiabetSim' && Number.isSafeInteger(data.offsetMs) ? data.offsetMs : null, entries: [...byTime.values()], timeBasis: measured ? 'sampled' : 'reported'};
}

async function pumpConfiguration(reader, status, now) {
  const end = Date.parse(status?.created_at);
  const start = now - day;
  if (!reader || status?.configuration?.pump || typeof status?.device !== 'string' || !status.device ||
      !Number.isFinite(end) || end < start || end > now) return null;
  const rows = await reader.request('devicestatus', {count: 1, 'find[device]': status.device,
    'find[configuration.pump][$exists]': true, 'find[created_at][$gte]': new Date(start).toISOString(),
    'find[created_at][$lte]': new Date(end).toISOString()});
  return rows.find(row => row.device === status.device && (!status.app || row.app === status.app) &&
    row.isValid !== false && typeof row.configuration?.pump === 'string' &&
    Date.parse(row.created_at) >= start && Date.parse(row.created_at) <= end) ?? null;
}

async function readNightscout(config, fetcher, signal, now, glucoseFrom, treatmentsFrom = now - day) {
  const reader = new NightscoutReader(config, (url, options) => {
    const headers = new Headers(options.headers);
    if (config.authType === 'access_token' && config.apiToken &&
        new URL(url).origin === new URL(config.url).origin) headers.set('api-secret', config.apiToken);
    return fetcher(url, {...options, headers, redirect: 'error', signal: AbortSignal.any(
      [signal, options.signal, AbortSignal.timeout(12_000)].filter(Boolean))});
  });
  const chunkMs = 48 * hour;
  const readChunkedRange = async (collection, fromMs, toMs) => {
    if (toMs - fromMs <= chunkMs + hour) {
      return optional(reader.range(collection, fromMs, toMs));
    }
    const windows = [];
    for (let t = fromMs; t < toMs; t += chunkMs) {
      windows.push([t, Math.min(toMs, t + chunkMs)]);
    }
    const parts = await Promise.all(windows.map(([a, b]) => optional(reader.range(collection, a, b))));
    if (parts.every(p => p === null)) return null;
    const byKey = new Map();
    for (const part of parts) {
      for (const row of part ?? []) {
        const key = row?._id ?? `${row?.date ?? row?.created_at ?? row?.timestamp ?? ''}|${row?.eventType ?? row?.sgv ?? ''}|${row?.insulin ?? ''}|${row?.carbs ?? ''}|${row?.rate ?? ''}|${row?.pumpType ?? ''}`;
        byKey.set(key, row);
      }
    }
    return [...byKey.values()];
  };
  const [raw, treatments, profileSwitches, profiles, devices] = await Promise.all([
    readChunkedRange('entries', glucoseFrom, now + 1),
    readChunkedRange('treatments', treatmentsFrom, now + 1),
    optional(reader.request('treatments', {'find[eventType]': 'Profile Switch', count: 10})),
    optional(reader.request('profile', {count: 1000})),
    optional(reader.range('devicestatus', now - day, now + 1)),
  ]);
  const applicable = (profiles || []).filter(p => p.isValid !== false && Date.parse(p.startDate || p.created_at) <= now)
    .sort((a, b) => Date.parse(b.startDate || b.created_at) - Date.parse(a.startDate || a.created_at));
  const combinedSwitches = [...(Array.isArray(profileSwitches) ? profileSwitches : []), ...(Array.isArray(treatments) ? treatments : [])];
  const effectiveProfile = resolveActiveNightscoutProfile(applicable[0], combinedSwitches, now);
  const filteredTr = filterMixedVirtualPumpTreatments(treatments);
  const statusPick = selectMatchingDeviceStatus(devices, {
    hasRealPhysicalPump: filteredTr.hasRealPhysicalPump,
    virtualTimes: filteredTr.virtualTimes,
    realTimes: filteredTr.realTimes,
  });
  const status = statusPick.status;
  const pumpReport = await optional(pumpConfiguration(reader, status, now));
  const samples = raw?.filter(row => row.type == null || row.type === 'sgv');
  const entries = [];
  for (const row of samples ?? []) {
    const value = typeof row.sgv === 'string' && row.sgv.trim() ? Number(row.sgv) : row.sgv;
    const sgv = mgdl(value, row.units);
    const date = stamp(row.date ?? row.timestamp ?? row.created_at ?? row.dateString ?? row.mills);
    if (Number.isFinite(sgv) && Number.isFinite(date)) entries.push({...row, date, sgv});
  }
  return {
    snapshot: {entries, treatments: filteredTr.treatments, profile: effectiveProfile, deviceStatus: status},
    rawDevices: Array.isArray(devices) ? devices : [],
    treatmentFilter: {
      hasRealPhysicalPump: filteredTr.hasRealPhysicalPump,
      filteredVirtualCount: filteredTr.filteredVirtualCount,
      virtualTimes: filteredTr.virtualTimes,
      realTimes: filteredTr.realTimes,
      pumpIdentity: filteredTr.pumpIdentity ?? null,
      latestSiteChangeAt: filteredTr.latestSiteChangeAt ?? null,
    },
    statusPick,
    treatmentsAvailable: Array.isArray(treatments),
    glucoseAvailable: raw !== null && (!samples.length || entries.length > 0),
    pumpReport,
  };
}

export async function readWorkspaceDeviceOverview({relay, monitoring = {}}, {
  fetcher = fetch, now = Date.now(), signal, observationMinutes, historyHours, treatmentHours,
} = {}) {
  const end = typeof now === 'function' ? now() : now;
  if (observationMinutes !== undefined && (!Number.isInteger(observationMinutes) || observationMinutes < 60 || observationMinutes > 1440))
    throw Error('historyMinutes must be an integer from 60 to 1440');
  const asOf = new Date(end).toISOString();
  const ns = monitoring?.nightscout;
  async function get(address, {headers, params, timeout = 12_000}) {
    const url = new URL(address);
    for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value);
    const response = await fetcher(url, {headers, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)].filter(Boolean))});
    if (!response.ok) throw Error('中转站 HTTP ' + response.status);
    return {data: await response.json(), status: response.status};
  }
  const client = relay && new AapsRelayClient({...relay, mode: 'read'}, {get});
  const auditHours = Math.max(3, Math.ceil((observationMinutes ?? 60) / 60));
  const auditLimit = 120;
  const glucoseHours = observationMinutes
    ? Math.ceil(observationMinutes / 60)
    : (Number.isFinite(historyHours) && historyHours > 0 ? Math.min(168, Math.max(1, Math.ceil(historyHours))) : 72);
  const trHours = observationMinutes
    ? (observationMinutes >= 720 ? 27 : 24)
    : (Number.isFinite(treatmentHours) && treatmentHours > 0 ? Math.min(168, Math.max(24, Math.ceil(treatmentHours))) : 72);
  const [nightscout, glucose, status, history, audit, directDeviceProfile, relayConfig] = await Promise.all([
    ns && optional(readNightscout(ns, fetcher, signal, end, end - glucoseHours * hour, end - trHours * hour)),
    !ns && client && optional(relayGlucose(client, get, end, glucoseHours)),
    client && optional(client.invoke({name: 'aaps_read_pump_status'})),
    (!observationMinutes || relay?.mode === 'virtual-write') && client && optional(client.readTreatments({arguments: {historyMinutes: 1440, limit: 500}})),
    observationMinutes && client && optional(get(client.deviceUrl + '/audit', {headers:client.headers,
      params:{hours:auditHours, limit:auditLimit}, timeout:4000})),
    client && optional(get(client.deviceUrl + '/profile', {headers: client.headers, timeout: 4000})),
    ns && client && optional(get(client.deviceUrl + '/config', {headers: client.headers, timeout: 3000})),
  ]);
  signal?.throwIfAborted();
  const snapshot = nightscout?.snapshot ?? {entries: [], treatments: []};
  const relayDeviceName = relayConfig?.data?.data?.name ?? relayConfig?.data?.name ?? null;
  let statusPick = nightscout?.statusPick ?? null;
  if (nightscout?.rawDevices?.length && relayDeviceName) {
    const refined = selectMatchingDeviceStatus(nightscout.rawDevices, {
      relayDeviceName,
      hasRealPhysicalPump: Boolean(nightscout.treatmentFilter?.hasRealPhysicalPump),
      virtualTimes: nightscout.treatmentFilter?.virtualTimes ?? [],
      realTimes: nightscout.treatmentFilter?.realTimes ?? [],
    });
    if (refined.matchedRelayDevice || refined.excludedVirtualDevices.length) {
      snapshot.deviceStatus = refined.status;
      statusPick = refined;
    }
  }
  const deviceRelayDoc = relayDeviceProfileToDoc(directDeviceProfile?.data);
  const relayProfile = status?.status === 'succeeded' && status.data?.therapy_profile;
  if (deviceRelayDoc) {
    snapshot.profile = deviceRelayDoc;
  } else if (!snapshot.profile && relayProfile?.store?.[relayProfile.defaultProfile]) {
    snapshot.profile = relayProfile;
  }
  const profileSource = monitoring?.profile
    ? 'workspace'
    : snapshot.profile === deviceRelayDoc
      ? 'device_relay'
      : snapshot.profile?._source === 'nightscout_profile_switch'
        ? 'nightscout_profile_switch'
        : snapshot.profile === relayProfile
          ? 'relay'
          : 'nightscout';
  if (monitoring?.profile) snapshot.profile = profileForSnapshot(monitoring.profile, asOf);
  const profile = snapshot.profile && profileAt(snapshot.profile, asOf);
  const profileSchedule = extractProfileSchedule(snapshot.profile);
  const target = monitoring?.glucose;
  const patientRecords = !ns && history?.data?.model === 'DiabetSim' && managedDeviceWriteMode(relay) === 'virtual-write'
    ? history.data.treatments.map(row => ({...row, date: Date.parse(row.time)})) : null;
  const trend = deviceTrend(ns ? snapshot : {...snapshot, entries: glucose?.entries ?? [], treatments:patientRecords ?? []}, end,
    Number.isFinite(target?.min) && Number.isFinite(target?.max) ? target : null, profile);
  const device = projectDeviceEvidence('aaps_read_pump_status', status, end);
  const simulationModel = glucose?.patientClock != null || history?.data?.model === 'DiabetSim';
  const matchedPumpReport = nightscout?.pumpReport &&
    (!snapshot.deviceStatus?.device || nightscout.pumpReport.device === snapshot.deviceStatus.device)
    ? nightscout.pumpReport
    : null;
  const equipment = deviceEquipment(snapshot, status, managedDeviceWriteMode(relay) ?? relay?.mode, matchedPumpReport, simulationModel);
  const filteredVirtualCount = nightscout?.treatmentFilter?.filteredVirtualCount ?? 0;
  const excludedVirtualDevices = statusPick?.excludedVirtualDevices ?? [];
  const allNsDevices = statusPick?.allDevices ?? [];
  const dataSourceIntegrity = (filteredVirtualCount > 0 || excludedVirtualDevices.length > 0 || allNsDevices.length > 1)
    ? {
      mixedSourcesDetected: filteredVirtualCount > 0 || excludedVirtualDevices.length > 0 || allNsDevices.length > 1,
      relayDeviceName: relayDeviceName ?? null,
      selectedNightscoutDevice: statusPick?.selectedDevice ?? null,
      matchedRelayDevice: Boolean(statusPick?.matchedRelayDevice),
      excludedVirtualDevices,
      filteredVirtualTreatmentsCount: filteredVirtualCount,
      allNightscoutDevices: allNsDevices,
      warning: excludedVirtualDevices.length || filteredVirtualCount > 0
        ? `Nightscout 混入了虚拟泵/其他设备数据（已过滤 ${filteredVirtualCount} 条虚拟泵记录${excludedVirtualDevices.length ? `，并屏蔽 ${excludedVirtualDevices.join('、')} 的闭环状态` : ''}）；请以中转站实时状态和绑定真泵记录为准。`
        : `Nightscout 检测到多台上报设备（${allNsDevices.join('、')}），已优先对齐中转站绑定设备 ${relayDeviceName || statusPick?.selectedDevice || ''}。`,
    }
    : null;
  if (observationMinutes) {
    const start = end - observationMinutes * 60000;
    const points = trend.points.filter(p => p.at >= start);
    const basis = ns ? 'sampled' : glucose?.timeBasis ?? null;
    const available = ns ? nightscout?.glucoseAvailable : Boolean(glucose);
    const count = points.length;
    const samples = count <= 48 ? points : Array.from({length:48}, (_, i) => points[Math.round(i * (count - 1) / 47)]);
    const values = points.map(p => p.mmolL);
    const observationResult = {asOf, ...(glucose?.patientClock != null && {patientClockOffsetMs:glucose.patientClock}),
      ...(patientRecords && {treatmentHistory:patientRecords.filter(r=>r.date>=start).slice(0,48)}), glucoseHistory: {
      source: ns ? 'nightscout' : relay ? 'relay' : null, timeBasis: basis,
      monitoredRange: target ?? null, currentExcursion: currentExcursion(points, target, glucose?.patientClock != null ? 'simulation' : basis),
      status: count ? 'available' : available ? 'empty' : 'unavailable', unit: 'mmol/L',
      from: new Date(start).toISOString(), count, latest: points.at(-1) ?? null,
      min: count ? Math.min(...values) : null, max: count ? Math.max(...values) : null, samples},
      ...(ns && {reportedInsulinHistory: nightscout?.treatmentsAvailable ? {
        source:'nightscout', status:'available', evidence:'patient_or_device_manual_records',
        note:'未带 Agent 指令编号的记录默认视为患者本人或泵端正常手动操作，仅作 IOB 与走势参考，无需追问患者确认操作者。',
        from:Math.min(start, end - 4 * hour), boluses:trend.insulin.filter(row => row.at >= Math.min(start, end - 4 * hour)).slice(-12),
        temporaryBasals:trend.basal.filter(row => row.at >= Math.min(start, end - 3 * hour)).slice(-12), limitPerType:12,
      } : {source:'nightscout',status:'unavailable'}}),
      recentDeviceCommands: relay
        ? reconcileTimedOutCommands(recentDeviceCommands(audit?.data, relay.deviceId, Math.min(start, end - 3 * hour), end, auditLimit), ns ? trend.insulin : [])
        : {status:'unconfigured'},
      deviceStatus: relay ? device : {status:'unavailable'},
      equipment,
      profile: profile ? {...profile, source: profileSource, ...(snapshot.profile?._profileSwitch ? {profileSwitch: snapshot.profile._profileSwitch} : {}), ...(profileSchedule ? {schedule: profileSchedule} : {})} : {status:'unavailable'},
      ...(dataSourceIntegrity ? {dataSourceIntegrity} : {}),
      ...(nightscout?.treatmentFilter?.pumpIdentity ? {pumpIdentity: nightscout.treatmentFilter.pumpIdentity} : {}),
      ...(Number.isFinite(nightscout?.treatmentFilter?.latestSiteChangeAt) ? {nightscoutSiteChangeAt: nightscout.treatmentFilter.latestSiteChangeAt} : {}),
      ...(snapshot.deviceStatus?.openaps && {loopUpload: reportedAapsLoop({...snapshot, asOf}, end)})};
    Object.defineProperty(observationResult, '_simulationContext', {
      value: {points: trend.points, insulin: trend.insulin, basal: trend.basal, carbs: trend.carbs},
      enumerable: false,
    });
    return observationResult;
  }
  const records = history && projectDeviceEvidence('aaps_read_history', history).data?.treatments;
  const estimate = field => Number.isFinite(device?.data?.[field]) ?
    {value: device.data[field], at: device.sourceTimestamps?.[field] ?? null} : null;
  const suggested = snapshot.deviceStatus?.openaps?.suggested;
  const readingAvailable = ns ? nightscout?.glucoseAvailable : Boolean(glucose);
  return {
    equipment,
    ...(dataSourceIntegrity ? {dataSourceIntegrity} : {}),
    ...(nightscout?.treatmentFilter?.pumpIdentity ? {pumpIdentity: nightscout.treatmentFilter.pumpIdentity} : {}),
    ...(snapshot.deviceStatus?.openaps && {loopUpload: reportedAapsLoop({...snapshot, asOf}, end)}),
    profile: profile ? {...profile, source: profileSource, diaHours:snapshot.profile.store?.[snapshot.profile.defaultProfile]?.dia, ...(profileSchedule ? {schedule: profileSchedule} : {})} : null,
    trend,
    ...(glucose?.patientClock != null && {clockJumps: glucose.clockJumps}),
    glucose: trend.points.filter(p => p.at >= end - hour).slice(-12).reverse(),
    glucoseSource: ns ? 'nightscout' : relay ? 'relay' : null,
    glucoseTimeBasis: ns ? 'sampled' : glucose?.timeBasis ?? null,
    glucoseStatus: readingAvailable ? (trend.points.length ? 'available' : 'empty') : 'unavailable',
    estimates: {iob: estimate('iob'), cob: estimate('cob'),
      sensitivityRatio: Number.isFinite(suggested?.sensitivityRatio) && suggested.sensitivityRatio > 0 ?
        {value: suggested.sensitivityRatio, at: suggested.timestamp ?? null} : null},
    basal: {reportedUph: device?.data?.currentBasalUph ?? null, reportedAt: device?.data?.currentBasalAt ?? null,
      scheduledUph: profile?.values?.basal?.value ?? null},
    operations: (records ?? []).toSorted((a, b) => (Date.parse(b.eventAt) || 0) - (Date.parse(a.eventAt) || 0)).slice(0, 12)
      .map(row => ({at: row.eventAt, type: String(row.cmd ?? row.eventType ?? row.type ?? '设备命令').slice(0, 100),
        status: typeof row.status === 'string' ? row.status.slice(0, 40) : null, amount: null,
        requestedAmount: typeof row.value === 'number' && typeof row.valueUnit === 'string'
          ? String(row.value) + ' ' + row.valueUnit.slice(0, 16) : null})),
    operationsAvailable: Boolean(records),
  };
}
