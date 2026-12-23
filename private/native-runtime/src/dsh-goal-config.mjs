import path from 'node:path';
import {validateMonitorInterval} from './monitor-deadline.mjs';
import {readFile} from 'node:fs/promises';
import {resolveDshHome} from '@deepseek-ai/dsh-home-paths';
import {validateProfile} from './goal-instance-config.mjs';
import {goalToolSpecs, isGoalAction} from './goal-tool-specs.mjs';

export const configFile = () => process.env.SWEET_DSH_CONFIG ?? path.join(resolveDshHome(), 'glucose.json');

export function grantedDeviceTools(config) {
  const mode = config.relay?.mode;
  if (mode === 'record-only') return ['aaps_record_carbs'];
  if (mode !== 'virtual-write' && mode !== 'bench-write') return [];
  if (config.deviceTools !== undefined) return config.deviceTools;
  return mode === 'virtual-write' ? goalToolSpecs.map(spec => spec.name)
    .filter(name => isGoalAction(name) && name !== 'aaps_get_operation_status') : [];
}

function registeredTestMode(relay) {
  const baseUrl = relay?.baseUrl?.replace(/\/+$/, '');
  const registered = JSON.parse(process.env.SWEET_TEST_DEVICE_BINDINGS ?? '[]').find(binding =>
    binding.baseUrl === baseUrl && binding.deviceId === relay?.deviceId &&
    ['bench-write', 'virtual-write'].includes(binding.mode));
  return registered?.mode;
}

export function managedDeviceWriteMode(relay) {
  const registered = registeredTestMode(relay);
  if (registered) return registered;
  if (relay?.mode === 'virtual-write') return 'virtual-write';
  return null;
}

export async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export function validateGoalConfig(config) {
  const {nightscout, relay, scanSeconds = 15, sessionId, timeZone = 'Asia/Shanghai', dailyReview, glucose} = config;
  if (sessionId != null && !/^session-(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(sessionId)) {
    throw Error('Invalid DSH sessionId');
  }
  if (!Number.isInteger(scanSeconds) || scanSeconds < 1 || scanSeconds > 300) throw Error('scanSeconds must be 1–300');
  try { new Intl.DateTimeFormat('en', {timeZone}); }
  catch { throw Error('Invalid timeZone'); }
  const monitorIntervalMinutes = validateMonitorInterval(config.monitorIntervalMinutes);
  if (dailyReview != null && !/^([01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?$/.test(dailyReview)) {
    throw Error('dailyReview must be HH:mm or HH:mm:ss');
  }
  if (glucose && (!['mg/dL', 'mmol/L'].includes(glucose.unit) || !Number.isFinite(glucose.min) ||
      !Number.isFinite(glucose.max) || glucose.min <= 0 || glucose.max <= glucose.min)) {
    throw Error('glucose needs an explicit unit and a positive min < max');
  }
  for (const [label, value] of [['Nightscout', nightscout?.url], ['AAPS relay', relay?.baseUrl]]) {
    if (!value) continue;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw Error(label + ' must be an HTTPS base URL without URL credentials, query or fragment');
    }
  }
  if (nightscout && !nightscout.url) throw Error('Nightscout needs a url');
  if (relay && (!relay.baseUrl || !relay.aiKey || !/^[a-zA-Z0-9_-]+$/.test(relay.deviceId) ||
      !['read', 'record-only', 'virtual-write', 'bench-write'].includes(relay.mode ?? 'read'))) {
    throw Error('AAPS relay needs baseUrl, aiKey, deviceId and a supported mode');
  }
  if (relay?.mode === 'virtual-write' && registeredTestMode(relay) !== 'virtual-write' && (!relay.deviceId.startsWith('virtual-simulation-') ||
      new URL(relay.baseUrl).pathname.replace(/\/+$/, '') !== '/aapssim')) {
    throw Error('Virtual writes require a virtual device on the /aapssim relay');
  }
  const {deviceTools} = config;
  if (relay?.mode === 'bench-write' &&
      (registeredTestMode(relay) !== 'bench-write' || !deviceTools?.length)) {
    throw Error('Bench writes require the registered isolated bench and explicit device tools');
  }
  if (deviceTools !== undefined && (!Array.isArray(deviceTools) ||
      new Set(deviceTools).size !== deviceTools.length || deviceTools.some(name => !isGoalAction(name) ||
        name === 'aaps_get_operation_status') ||
      (deviceTools.length > 0 && !['virtual-write', 'bench-write'].includes(relay?.mode)))) {
    throw Error('Invalid device write tool permissions');
  }
  if (config.shadowActions !== undefined && typeof config.shadowActions !== 'boolean') {
    throw Error('shadowActions must be a boolean');
  }
  if (config.shadowActions && (!relay || (relay.mode ?? 'read') !== 'read')) {
    throw Error('Shadow decisions require a read-only relay');
  }
  return {...config, scanSeconds, timeZone, monitorIntervalMinutes, profile: validateProfile(config.profile)};
}
