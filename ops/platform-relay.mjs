import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {mkdir, readFile} from 'node:fs/promises';
import {atomicWrite} from '../harness/src/goal-platform.mjs';

const DEFAULT_RELAY_URL = 'https://diabagent.example.com/aapsserver';
const fail = (status, message) => Object.assign(Error(message), {status});

function normalizeUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw fail(400, '请输入平台中转站地址');
  let parsed;
  try { parsed = new URL(trimmed); }
  catch { throw fail(400, '平台中转站地址格式无效'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw fail(400, '中转站地址须为 http 或 https');
  return parsed.href.replace(/\/+$/, '');
}

function validateDeviceId(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 'diab_' + randomBytes(6).toString('hex');
  }
  const clean = String(raw).trim();
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(clean)) {
    throw fail(400, '设备编号仅支持 3–64 位字母、数字、点、横线或下划线');
  }
  return clean;
}

export function createPlatformRelay(root, {fetcher = fetch} = {}) {
  const configFile = path.join(root, 'platform-relay.json');

  async function readConfig() {
    let saved = null;
    try { saved = JSON.parse(await readFile(configFile, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const baseUrl = (saved?.baseUrl || process.env.SWEET_PLATFORM_RELAY_URL || DEFAULT_RELAY_URL).replace(/\/+$/, '');
    const adminKey = saved?.adminKey || process.env.SWEET_PLATFORM_RELAY_ADMIN_KEY || '';
    return {baseUrl, adminKey, configured: Boolean(adminKey), updatedAt: saved?.updatedAt ?? null};
  }

  async function publicConfig() {
    const cfg = await readConfig();
    return {baseUrl: cfg.baseUrl, hasAdminKey: Boolean(cfg.adminKey), updatedAt: cfg.updatedAt};
  }

  async function relayAdminRequest(cfg, method, apiPath, body) {
    if (!cfg.adminKey) throw fail(409, '请先配置平台中转站的 Admin Key');
    let response;
    try {
      response = await fetcher(cfg.baseUrl + apiPath, {
        method,
        headers: {
          'X-Admin-Key': cfg.adminKey,
          Accept: 'application/json',
          ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
        ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
      });
    } catch (error) {
      throw fail(502, '无法连接平台中转站：' + (error.name === 'TimeoutError' ? '连接超时' : '网络错误'));
    }
    const json = await response.json().catch(() => null);
    if (response.status === 401 || response.status === 403) {
      throw fail(422, '中转站 Admin Key 验证失败，请核对后重试');
    }
    if (!response.ok) {
      const detail = json?.detail?.message || json?.detail || json?.message || `HTTP ${response.status}`;
      throw fail(response.status === 404 ? 404 : 502, `平台中转站返回错误：${detail}`);
    }
    return json?.data ?? json;
  }

  async function saveConfig(input = {}) {
    const current = await readConfig();
    const baseUrl = input.baseUrl !== undefined ? normalizeUrl(input.baseUrl) : current.baseUrl;
    const rawKey = input.adminKey !== undefined ? String(input.adminKey).trim() : '';
    const adminKey = rawKey || (input.clearAdminKey ? '' : current.adminKey);
    if (adminKey && (adminKey.length > 512 || /[\u0000-\u001f]/.test(adminKey))) {
      throw fail(400, 'Admin Key 格式无效');
    }
    // Verify connectivity right away when Admin Key is provided
    let summary = null;
    if (adminKey) {
      const dash = await relayAdminRequest({baseUrl, adminKey}, 'GET', '/api/v1/admin/dashboard');
      summary = dash?.summary ?? null;
    } else {
      // At least verify /health
      try {
        const res = await fetcher(baseUrl + '/health', {redirect: 'error', signal: AbortSignal.timeout(8_000)});
        if (!res.ok) throw fail(422, `中转站健康检查返回 HTTP ${res.status}`);
      } catch (err) {
        if (err.status) throw err;
        throw fail(422, '无法连接该中转站地址，请核对 URL');
      }
    }
    await mkdir(root, {recursive: true, mode: 0o700});
    const next = {baseUrl, adminKey, updatedAt: new Date().toISOString()};
    await atomicWrite(configFile, JSON.stringify(next, null, 2) + '\n');
    return {baseUrl, hasAdminKey: Boolean(adminKey), updatedAt: next.updatedAt, summary};
  }

  async function dashboard() {
    const cfg = await readConfig();
    if (!cfg.adminKey) {
      return {baseUrl: cfg.baseUrl, hasAdminKey: false, summary: null, devices: [], recentCommands: []};
    }
    const [dash, devList] = await Promise.all([
      relayAdminRequest(cfg, 'GET', '/api/v1/admin/dashboard'),
      relayAdminRequest(cfg, 'GET', '/api/v1/admin/devices').catch(() => null),
    ]);
    const rawDevices = Array.isArray(devList?.devices) ? devList.devices
      : Array.isArray(devList) ? devList
      : Array.isArray(dash?.devices) ? dash.devices : [];
    const statusById = new Map((Array.isArray(dash?.devices) ? dash.devices : []).map(d => [d.device_id, d]));
    const devices = rawDevices.map(d => {
      const st = statusById.get(d.device_id) ?? d;
      return {
        deviceId: d.device_id,
        name: d.name || d.device_id,
        online: Boolean(st.online ?? d.online),
        lastSeen: st.last_seen ?? d.last_seen ?? null,
        offlineMinutes: st.offline_minutes ?? d.offline_minutes ?? null,
        bgMgdl: st.bg ?? d.bg ?? null,
        bgMmolL: Number.isFinite(st.bg ?? d.bg) ? Math.round(((st.bg ?? d.bg) / 18) * 10) / 10 : null,
        iob: st.iob ?? d.iob ?? null,
        cob: st.cob ?? d.cob ?? null,
        loopMode: st.loop_mode ?? d.loop_mode ?? null,
      };
    });
    return {
      baseUrl: cfg.baseUrl,
      hasAdminKey: true,
      summary: dash?.summary ?? null,
      devices,
      recentCommands: Array.isArray(dash?.recent_commands) ? dash.recent_commands.slice(0, 10) : [],
    };
  }

  async function deviceDetail(deviceId) {
    const cfg = await readConfig();
    const id = validateDeviceId(deviceId);
    const data = await relayAdminRequest(cfg, 'GET', `/api/v1/admin/device/${encodeURIComponent(id)}`);
    const dev = data?.device ?? data;
    return {
      baseUrl: cfg.baseUrl,
      deviceId: dev?.device_id ?? id,
      name: dev?.name ?? id,
      apiKey: dev?.api_key ?? '',
      aiKey: dev?.ai_key ?? '',
      online: Boolean(dev?.online),
      lastSeen: dev?.last_seen ?? null,
      limits: {
        max_single_bolus: dev?.max_single_bolus ?? null,
        max_daily_bolus: dev?.max_daily_bolus ?? null,
        min_bg_for_bolus: dev?.min_bg_for_bolus ?? null,
        bolus_cooldown_minutes: dev?.bolus_cooldown_minutes ?? null,
        extended_cooldown_minutes: dev?.extended_cooldown_minutes ?? null,
        carbs_cooldown_minutes: dev?.carbs_cooldown_minutes ?? null,
      },
    };
  }

  async function registerDevice(input = {}) {
    const cfg = await readConfig();
    const deviceId = validateDeviceId(input.deviceId);
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 64) : deviceId;
    const payload = {device_id: deviceId, name};
    for (const key of ['max_single_bolus', 'max_daily_bolus', 'min_bg_for_bolus', 'bolus_cooldown_minutes', 'carbs_cooldown_minutes', 'extended_cooldown_minutes']) {
      if (Number.isFinite(Number(input[key]))) payload[key] = Number(input[key]);
    }
    let response;
    try {
      response = await fetcher(`${cfg.baseUrl}/api/v1/device/register`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify(payload),
      });
    } catch (error) {
      throw fail(502, '无法连接平台中转站注册设备：' + (error.name === 'TimeoutError' ? '连接超时' : '网络错误'));
    }
    const json = await response.json().catch(() => null);
    const data = json?.data ?? json;
    if (!response.ok || !data?.device_id || !data?.ai_key) {
      throw fail(502, `平台中转站注册失败（HTTP ${response.status}）`);
    }
    return {
      baseUrl: cfg.baseUrl,
      deviceId: data.device_id,
      name,
      apiKey: data.api_key ?? '',
      aiKey: data.ai_key,
      existed: Boolean(data.message && String(data.message).includes('存在')),
    };
  }

  async function resetKey(deviceId, kind = 'api') {
    const cfg = await readConfig();
    const id = validateDeviceId(deviceId);
    const suffix = kind === 'ai' ? 'reset-ai-key' : 'reset-key';
    const data = await relayAdminRequest(cfg, 'POST', `/api/v1/admin/device/${encodeURIComponent(id)}/${suffix}`);
    return {
      baseUrl: cfg.baseUrl,
      deviceId: id,
      apiKey: data?.api_key ?? null,
      aiKey: data?.ai_key ?? null,
    };
  }

  async function deleteDevice(deviceId) {
    const cfg = await readConfig();
    const id = validateDeviceId(deviceId);
    await relayAdminRequest(cfg, 'DELETE', `/api/v1/admin/device/${encodeURIComponent(id)}`);
    return {deleted: true, deviceId: id};
  }

  return {
    readConfig,
    publicConfig,
    saveConfig,
    dashboard,
    deviceDetail,
    registerDevice,
    resetKey,
    deleteDevice,
  };
}
