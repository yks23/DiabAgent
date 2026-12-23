import path from 'node:path';
import {isIP} from 'node:net';

export const SIMULATOR = 'https://relay.example.com/simulation';
export const VIRTUAL_DEVICE = 'virtual-simulation-relocated-20261116';
export const isWriteMode = relay => Boolean(relay && (relay.mode ?? 'write') === 'write');
export const isSimulator = relay => relay?.baseUrl === SIMULATOR && relay.deviceId === VIRTUAL_DEVICE;
export const denyRelayWrite = () => false;

export function stateDirectory(base, revision) {
  if (revision === undefined) return path.resolve(base);
  if (typeof revision !== 'string' || !/^[a-f0-9]{32}$/.test(revision)) throw Error('Invalid configuration revision');
  return path.resolve(base, revision);
}

function reject(message) { throw Object.assign(Error(message), {status: 400}); }
function str(value, label, max, optional = false) {
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > max || /[\u0000-\u001f]/.test(value)) reject(label + '无效');
  return value.trim();
}
function num(value, label, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) reject(label + '超出填写范围');
  return value;
}
function url(value, label) {
  let parsed;
  try { parsed = new URL(str(value, label, 1000)); } catch { reject(label + '必须是有效的 HTTPS 地址'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash ||
    !parsed.hostname.includes('.') || isIP(parsed.hostname) || /^(?:localhost\.|.*\.(?:local|internal|localhost)\.?$)/i.test(parsed.hostname)) reject(label + '必须是外部 HTTPS 地址，不能包含凭据、查询或片段');
  return parsed.href.replace(/\/+$/, '');
}
function credential(value, previous, preserve, label, optional = false, clear = false) {
  return str(clear && optional ? '' : (value || (preserve && previous) || ''), label, 8192, optional);
}
export function validateName(value) { return str(value, 'Agent 名称', 64); }

export function parseRelayIdentity(input) {
  if (!input || typeof input !== 'object') reject('中转站配置无效');
  const baseUrl = url(input.baseUrl, 'AAPS 中转站地址');
  if (/(?:\/docs|\/api\/v\d+(?:\/.*)?)$/.test(new URL(baseUrl).pathname)) reject('请填写中转站根地址，不含 /docs 或 API 路径');
  const deviceId = str(input.deviceId, '设备 ID', 128);
  if (!/^[a-zA-Z0-9_-]+$/.test(deviceId)) reject('设备 ID 格式无效');
  return {baseUrl, deviceId};
}

export function parseRelayConfig(input, previous, automatic = true, permits = isSimulator) {
  if (!input || input.mode === 'none') return null;
  const relay = parseRelayIdentity(input);
  const {baseUrl, deviceId} = relay;
  const mode = automatic ? (permits(relay) ? 'write' : 'read') : input.mode;
  if (!['read', 'write'].includes(mode)) reject('AAPS 配置无效');
  if (mode === 'write' && !permits(relay)) reject('此中转站和设备组合不在写入白名单');
  const aiKey = credential(input.aiKey, previous?.aiKey, baseUrl === previous?.baseUrl && deviceId === previous?.deviceId, 'AAPS AI Key');
  return {...relay, mode, aiKey};
}

export function parseModelConfig(input, previous, {list = false, allowEmptyKey = false} = {}) {
  const baseUrl = url(input?.baseUrl, '模型服务地址').replace(/\/chat\/completions$/, '');
  const apiKey = credential(input?.apiKey, previous?.apiKey, baseUrl === previous?.baseUrl, '模型 API Key', allowEmptyKey);
  if (list) return {baseUrl, apiKey};
  const contextWindow = num(input.contextWindow, '上下文预算', 8192, 2097152, true);
  const maxTokens = num(input.maxTokens, '最大输出', 1024, Math.min(32768, Math.floor(contextWindow / 4)), true);
  return {baseUrl, apiKey, contextWindow, maxTokens, model: str(input.model, '模型名称', 128)};
}

export function validateProfile(profile) {
  if (!profile) return undefined;
  const name = str(profile.name, 'Profile 名称', 80);
  const timezone = str(profile.timezone, 'Profile 时区', 100);
  try { new Intl.DateTimeFormat('en', {timeZone: timezone}); } catch { reject('Profile 时区无效'); }
  const units = profile.units;
  if (!['mg/dL', 'mmol/L'].includes(units)) reject('Profile 单位无效');
  const dia = num(profile.dia, 'DIA', 0.1, 48);
  if (!Array.isArray(profile.rows) || !profile.rows.length || profile.rows.length > 48) reject('Profile 需要 1 至 48 个分时段');
  let last = '';
  const rows = profile.rows.map((row, index) => {
    const time = row?.time;
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ||
        time <= last || (!index && time !== '00:00')) reject('Profile 必须从 00:00 开始，时间按顺序且不重复');
    last = time;
    const basal = num(row.basal, '基础率', 0, 100);
    const sens = num(row.sens, 'ISF', 0.001, 2000);
    const ratio = num(row.ratio, '碳水比', 0.001, 1000);
    const low = num(row.low, '目标下限', 0.001, 2000);
    const high = num(row.high, '目标上限', low, 2000);
    return {time, basal, sens, ratio, low, high};
  });
  return {name, timezone, units, dia, rows};
}

export function profileForSnapshot(profile, asOf) {
  if (!profile) return undefined;
  const schedule = key => profile.rows.map(row => {
    const [hour, minute] = row.time.split(':').map(Number);
    return {time: row.time + ':00', timeAsSeconds: hour * 3600 + minute * 60, value: row[key]};
  });
  const {name, units, dia, timezone} = profile;
  return {defaultProfile: name, startDate: asOf, units, enteredBy: 'sweet-goal-console-local-override',
    store: {[name]: {units, dia, timezone, basal: schedule('basal'), sens: schedule('sens'),
      carbratio: schedule('ratio'), target_low: schedule('low'), target_high: schedule('high')}}};
}

export function parseInstanceConfig(input, previous, {allowEmptyModelKey = false, permits = isSimulator} = {}) {
  if (!input || typeof input !== 'object') reject('配置无效');
  const m = input.model ?? {}, n = input.nightscout ?? {}, r = input.relay ?? {mode: 'none'};
  const model = parseModelConfig(m, previous?.model, {allowEmptyKey: allowEmptyModelKey});
  const nsBase = url(n.url, 'Nightscout 地址');
  const authType = n.authType ?? 'api_secret';
  if (!['api_secret', 'access_token'].includes(authType)) reject('Nightscout 认证方式无效');
  const relay = parseRelayConfig(r, previous?.relay, r.mode === undefined, permits);
  const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
  if (!objective || objective.length > 2000 || /\u0000/.test(objective)) reject('持续目标须为 1 至 2000 字');
  const patient = {};
  const p = input.patient ?? {};
  for (const [key, label, min, max] of [['ageYears', '年龄', 0, 130], ['heightCm', '身高', 1, 300], ['weightKg', '体重', 0.1, 700]]) {
    if (p[key] != null) patient[key] = num(p[key], label, min, max, key === 'ageYears');
  }
  if (p.sex != null && p.sex !== '') {
    if (!['female', 'male', 'other', 'undisclosed'].includes(p.sex)) reject('性别无效');
    patient.sex = p.sex;
  }
  const glucose = input.glucose ?? {};
  const unit = glucose.unit ?? 'mg/dL';
  if (!['mg/dL', 'mmol/L'].includes(unit)) reject('血糖单位无效');
  const hasRange = glucose.min != null || glucose.max != null;
  const target = {unit};
  if (hasRange) {
    target.min = num(glucose.min, '目标下限', 0.01, unit === 'mg/dL' ? 1500 : 83);
    target.max = num(glucose.max, '目标上限', target.min, unit === 'mg/dL' ? 1500 : 83);
    if (target.max === target.min) reject('目标上限应大于下限');
  }
  const wakeMode = input.wakeMode ?? previous?.wakeMode;
  if (wakeMode !== undefined && !['event', 'periodic'].includes(wakeMode)) reject('触发方式无效');
  return {objective, ...(wakeMode ? {wakeMode} : {}), intervalMinutes: num(input.intervalMinutes, '决策间隔', 5, 240, true), patient, glucose: target,
    profile: validateProfile(input.profile),
    model,
    nightscout: {url: nsBase, authType, apiToken: credential(n.apiToken, previous?.nightscout?.apiToken,
      nsBase === previous?.nightscout?.url?.replace(/\/+$/, '') && authType === (previous?.nightscout?.authType ?? 'api_secret'),
      'Nightscout 凭据', true, n.clearToken === true)},
    relay};
}

export function publicConfig(config) {
  const {model, nightscout, relay} = config;
  return {objective: config.objective, intervalMinutes: config.intervalMinutes, wakeMode: config.wakeMode ?? 'periodic',
    patient: config.patient ?? {}, glucose: config.glucose ?? {unit: 'mg/dL'}, profile: config.profile ?? null,
    model: {baseUrl: model.baseUrl, model: model.model, contextWindow: model.contextWindow ?? 32768,
      maxTokens: model.maxTokens ?? 8192, hasKey: Boolean(model.apiKey)},
    nightscout: {url: nightscout.url, authType: nightscout.authType ?? 'api_secret', hasToken: Boolean(nightscout.apiToken)},
    relay: relay ? {mode: relay.mode ?? 'write', baseUrl: relay.baseUrl, deviceId: relay.deviceId, hasKey: Boolean(relay.aiKey)} : {mode: 'none'}};
}
