import {randomUUID} from 'node:crypto';
import {appendFile, mkdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite} from './goal-platform.mjs';

const MINUTE = 60_000;
const VALID_SEVERITIES = new Set(['notice', 'high', 'critical']);
const VALID_CATEGORIES = new Set(['hypoglycemia', 'hyperglycemia', 'device_offline', 'command_failed', 'infusion_check', 'other']);
const VALID_WEBHOOK_FORMATS = new Set(['auto', 'generic', 'feishu', 'wecom', 'bark']);
const SAFE_ID = /^[a-zA-Z0-9_-]{1,80}$/;

const BANNER_CATEGORIES = new Set(['hypoglycemia', 'hyperglycemia', 'command_failed']);
const QUIET_CATEGORIES = new Set(['device_offline', 'infusion_check', 'other']);

export function defaultAlarmPolicy() {
  return {
    enabled: true,
    lowMmolL: 3.9,
    criticalLowMmolL: 3.0,
    highMmolL: 13.9,
    sustainedHighMinutes: 60,
    cooldownMinutes: {notice: 45, high: 30, critical: 15},
    sound: false,
    webhookUrl: '',
    webhookFormat: 'auto',
  };
}

export function validateAlarmPolicy(patch = {}, current = defaultAlarmPolicy()) {
  const base = {...defaultAlarmPolicy(), ...current, cooldownMinutes: {...defaultAlarmPolicy().cooldownMinutes, ...(current?.cooldownMinutes ?? {})}};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Object.assign(Error('告警策略格式无效'), {status: 400});
  const next = {...base, cooldownMinutes: {...base.cooldownMinutes}};
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (patch.sound !== undefined) next.sound = Boolean(patch.sound);
  for (const [key, min, max] of [
    ['lowMmolL', 2.8, 5.5],
    ['criticalLowMmolL', 2.0, 4.5],
    ['highMmolL', 9.0, 22.0],
    ['sustainedHighMinutes', 15, 240],
  ]) {
    if (patch[key] !== undefined && patch[key] !== null && patch[key] !== '') {
      const n = Number(patch[key]);
      if (!Number.isFinite(n) || n < min || n > max) throw Object.assign(Error(`${key} 须在 ${min}–${max} 之间`), {status: 400});
      next[key] = key === 'sustainedHighMinutes' ? Math.round(n) : Math.round(n * 10) / 10;
    }
  }
  if (next.criticalLowMmolL >= next.lowMmolL) {
    throw Object.assign(Error('紧急低血糖阈值必须低于低血糖预警阈值'), {status: 400});
  }
  if (patch.cooldownMinutes && typeof patch.cooldownMinutes === 'object') {
    for (const sev of ['notice', 'high', 'critical']) {
      if (patch.cooldownMinutes[sev] !== undefined) {
        const n = Number(patch.cooldownMinutes[sev]);
        if (!Number.isFinite(n) || n < 1 || n > 240) throw Object.assign(Error(`${sev} 冷却时间须在 1–240 分钟之间`), {status: 400});
        next.cooldownMinutes[sev] = Math.round(n);
      }
    }
  }
  if (patch.webhookUrl !== undefined) {
    const raw = String(patch.webhookUrl ?? '').trim();
    if (raw) {
      let parsed;
      try { parsed = new URL(raw); } catch { throw Object.assign(Error('Webhook 地址格式无效'), {status: 400}); }
      if (!['https:', 'http:'].includes(parsed.protocol)) throw Object.assign(Error('Webhook 仅支持 HTTP/HTTPS 地址'), {status: 400});
      if (raw.length > 1000) throw Object.assign(Error('Webhook 地址过长'), {status: 400});
    }
    next.webhookUrl = raw;
  }
  if (patch.webhookFormat !== undefined) {
    const fmt = String(patch.webhookFormat);
    if (!VALID_WEBHOOK_FORMATS.has(fmt)) throw Object.assign(Error('不支持的 Webhook 格式'), {status: 400});
    next.webhookFormat = fmt;
  }
  return next;
}

function safeWorkspaceId(workspaceId) {
  const id = String(workspaceId ?? '').trim();
  if (!SAFE_ID.test(id)) throw Object.assign(Error('工作区编号无效'), {status: 400});
  return id;
}

function policyFile(alarmsDir, workspaceId) {
  return path.join(alarmsDir, safeWorkspaceId(workspaceId) + '.policy.json');
}

function logFile(alarmsDir, workspaceId) {
  return path.join(alarmsDir, safeWorkspaceId(workspaceId) + '.alarms.jsonl');
}

export async function readAlarmPolicy(alarmsDir, workspaceId) {
  try {
    const saved = JSON.parse(await readFile(policyFile(alarmsDir, workspaceId), 'utf8'));
    return validateAlarmPolicy(saved, defaultAlarmPolicy());
  } catch (err) {
    if (err.code === 'ENOENT') return defaultAlarmPolicy();
    return defaultAlarmPolicy();
  }
}

export async function writeAlarmPolicy(alarmsDir, workspaceId, patch) {
  const current = await readAlarmPolicy(alarmsDir, workspaceId);
  const next = validateAlarmPolicy(patch, current);
  await mkdir(alarmsDir, {recursive: true, mode: 0o700});
  await atomicWrite(policyFile(alarmsDir, workspaceId), JSON.stringify(next, null, 2));
  return next;
}

async function readEvents(alarmsDir, workspaceId) {
  let raw = '';
  try { raw = await readFile(logFile(alarmsDir, workspaceId), 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const alarms = new Map();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'ack' && row.alarmId && alarms.has(row.alarmId)) {
      const target = alarms.get(row.alarmId);
      target.ackAt = row.at;
      target.ackBy = row.actor ?? '用户';
    } else if (row.id) {
      alarms.set(row.id, {...row});
    }
  }
  return [...alarms.values()].sort((a, b) => b.at - a.at);
}

export function buildWebhookPayload(alarm, format = 'auto', url = '') {
  const resolved = format === 'auto'
    ? (/open\.feishu\.cn|open\.larksuite\.com/i.test(url) ? 'feishu'
      : /qyapi\.weixin\.qq\.com/i.test(url) ? 'wecom'
      : /api\.day\.app/i.test(url) ? 'bark' : 'generic')
    : format;
  const tag = alarm.severity === 'critical' ? '🚨 紧急告警' : alarm.severity === 'high' ? '⚠️ 重要提醒' : 'ℹ️ 提醒';
  const summary = `${tag} · ${alarm.title}\n${alarm.message}${alarm.actionRequired ? '\n建议行动：' + alarm.actionRequired : ''}`;
  if (resolved === 'feishu') {
    return {msg_type: 'text', content: {text: summary}};
  }
  if (resolved === 'wecom') {
    return {msgtype: 'text', text: {content: summary}};
  }
  if (resolved === 'bark') {
    return {
      title: `${tag} · ${alarm.title}`,
      body: alarm.actionRequired ? `${alarm.message}｜${alarm.actionRequired}` : alarm.message,
      level: alarm.severity === 'critical' ? 'timeSensitive' : 'active',
      group: 'DiabAgent',
    };
  }
  return {event: 'diabagent.alarm', ...alarm};
}

export async function emitWorkspaceAlarm(alarmsDir, workspaceId, input, {fetchImpl = fetch, now = Date.now(), force = false, context = null} = {}) {
  const wsId = safeWorkspaceId(workspaceId);
  const policy = await readAlarmPolicy(alarmsDir, wsId);
  if (!policy.enabled && !force) {
    return {delivered: false, suppressed: true, reason: 'policy_disabled', channels: []};
  }
  let severity = VALID_SEVERITIES.has(input?.severity) ? input.severity : 'high';
  const category = VALID_CATEGORIES.has(input?.category) ? input.category : 'other';
  const source = ['agent', 'system', 'test'].includes(input?.source) ? input.source : 'agent';
  // Prevent non-emergency categories (device_offline / infusion_check / other) from blasting siren/banner spam
  if (!force && QUIET_CATEGORIES.has(category)) {
    severity = 'notice';
  }
  // Clinical threshold sanity gate for agent-emitted alarms: suppress false alarms when live CGM is normal
  if (!force && source === 'agent' && context?.sampleFresh && Number.isFinite(context?.currentBgMmolL)) {
    const bg = context.currentBgMmolL;
    if (category === 'hypoglycemia' && bg >= 5.5) {
      return {delivered: false, suppressed: true, reason: 'clinical_threshold_not_met', channels: [], note: `当前血糖 ${bg.toFixed(1)} mmol/L 处于安全区间（≥5.5），已抑制低血糖误报；请常规复查而非夜间告警。`};
    }
    if (category === 'hyperglycemia') {
      if (bg < 10.5) {
        return {delivered: false, suppressed: true, reason: 'clinical_threshold_not_met', channels: [], note: `当前血糖 ${bg.toFixed(1)} mmol/L 未达高糖告警阈值（<10.5），已抑制告警。`};
      }
      if (severity === 'critical' && bg < policy.highMmolL) {
        severity = 'high';
      }
    }
    if (category === 'infusion_check' && bg < 10.0) {
      return {delivered: false, suppressed: true, reason: 'clinical_threshold_not_met', channels: [], note: `当前血糖 ${bg.toFixed(1)} mmol/L 未升高（<10.0），暂不触发输注核查告警。`};
    }
  }
  const title = String(input?.title ?? '').trim().slice(0, 60);
  const message = String(input?.message ?? '').trim().slice(0, 240);
  const actionRequired = input?.actionRequired ? String(input.actionRequired).trim().slice(0, 140) : undefined;
  if (!title || !message) throw Object.assign(Error('告警标题与正文不能为空'), {status: 400});

  const existing = await readEvents(alarmsDir, wsId);
  const baseCooldownMin = policy.cooldownMinutes?.[severity] ?? 30;
  // Unacknowledged-episode anti-fatigue: keep fast cooldown for hypoglycemia, extend non-hypo repeats
  const minUnackedCooldownMin = category === 'hyperglycemia'
    ? 90
    : (category === 'device_offline' || category === 'infusion_check') ? 120 : baseCooldownMin;
  const cooldownMs = Math.max(baseCooldownMin, minUnackedCooldownMin) * MINUTE;
  if (!force) {
    // Deduplicate across the same category regardless of severity so alternating high/critical cannot bypass cooldown
    const duplicate = existing.find(row =>
      row.category === category &&
      !row.ackAt &&
      now - row.at < cooldownMs
    );
    if (duplicate) {
      return {delivered: false, suppressed: true, reason: 'cooldown', existingAlarmId: duplicate.id, channels: []};
    }
  }

  const alarm = {
    id: 'alm_' + randomUUID().replace(/-/g, '').slice(0, 16),
    workspaceId: wsId,
    agentId: input?.agentId ? String(input.agentId).slice(0, 80) : null,
    agentName: input?.agentName ? String(input.agentName).slice(0, 64) : null,
    source,
    severity,
    category,
    title,
    message,
    ...(actionRequired ? {actionRequired} : {}),
    at: now,
    ackAt: null,
    ackBy: null,
    webhookStatus: null,
  };

  const channels = ['web_console'];
  if (policy.webhookUrl && (severity === 'high' || severity === 'critical' || force)) {
    try {
      const body = buildWebhookPayload(alarm, policy.webhookFormat, policy.webhookUrl);
      const res = await fetchImpl(policy.webhookUrl, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
      });
      alarm.webhookStatus = res.ok ? 'delivered' : `http_${res.status}`;
      if (res.ok) channels.push('webhook');
    } catch (err) {
      alarm.webhookStatus = 'error:' + (err.code || err.name || 'failed');
    }
  }

  await mkdir(alarmsDir, {recursive: true, mode: 0o700});
  await appendFile(logFile(alarmsDir, wsId), JSON.stringify(alarm) + '\n', {mode: 0o600});
  return {delivered: true, alarm, channels};
}

export async function acknowledgeWorkspaceAlarm(alarmsDir, workspaceId, alarmId, actorName = '用户', now = Date.now()) {
  const wsId = safeWorkspaceId(workspaceId);
  if (!/^alm_[a-f0-9]{16}$/.test(String(alarmId ?? ''))) throw Object.assign(Error('告警编号无效'), {status: 400});
  const rows = await readEvents(alarmsDir, wsId);
  const found = rows.find(r => r.id === alarmId);
  if (!found) throw Object.assign(Error('未找到该告警'), {status: 404});
  if (!found.ackAt) {
    await mkdir(alarmsDir, {recursive: true, mode: 0o700});
    await appendFile(logFile(alarmsDir, wsId), JSON.stringify({type: 'ack', alarmId, at: now, actor: String(actorName).slice(0, 48)}) + '\n', {mode: 0o600});
    found.ackAt = now;
    found.ackBy = String(actorName).slice(0, 48);
  }
  return found;
}

export async function acknowledgeAllWorkspaceAlarms(alarmsDir, workspaceId, actorName = '用户', now = Date.now()) {
  const wsId = safeWorkspaceId(workspaceId);
  const rows = await readEvents(alarmsDir, wsId);
  const unacked = rows.filter(r => !r.ackAt);
  if (!unacked.length) return {acknowledged: 0};
  const actor = String(actorName).slice(0, 48);
  await mkdir(alarmsDir, {recursive: true, mode: 0o700});
  const lines = unacked.map(r => JSON.stringify({type: 'ack', alarmId: r.id, at: now, actor})).join('\n') + '\n';
  await appendFile(logFile(alarmsDir, wsId), lines, {mode: 0o600});
  return {acknowledged: unacked.length};
}

export async function listWorkspaceAlarms(alarmsDir, workspaceId, {limit = 30, now = Date.now()} = {}) {
  const wsId = safeWorkspaceId(workspaceId);
  const [policy, rows] = await Promise.all([readAlarmPolicy(alarmsDir, wsId), readEvents(alarmsDir, wsId)]);
  // Only show genuinely recent (<=30 min) clinical alarms in the top banner; never resurface hours-old alerts
  const cutoff = now - 30 * MINUTE;
  const active = rows.filter(r =>
    !r.ackAt &&
    (r.severity === 'high' || r.severity === 'critical') &&
    (BANNER_CATEGORIES.has(r.category) || r.source === 'test') &&
    r.at >= cutoff
  );
  return {policy, active, recent: rows.slice(0, limit)};
}

export function evaluateDeterministicAlarms({policy = defaultAlarmPolicy(), sample, excursion, failedCommand}) {
  if (!policy.enabled) return [];
  const alerts = [];
  if (sample?.status === 'fresh' && Number.isFinite(sample.mmolL)) {
    const v = Number(sample.mmolL).toFixed(1);
    if (sample.mmolL < policy.criticalLowMmolL) {
      alerts.push({
        source: 'system', severity: 'critical', category: 'hypoglycemia',
        title: `紧急低血糖 ${v} mmol/L`,
        message: `当前血糖 ${v} mmol/L，已低于紧急阈值 ${policy.criticalLowMmolL}。`,
        actionRequired: '立即口服 15g 快碳（半杯含糖果汁或 3 块方糖），15 分钟后复测。',
      });
    } else if (sample.mmolL < policy.lowMmolL) {
      alerts.push({
        source: 'system', severity: 'high', category: 'hypoglycemia',
        title: `低血糖预警 ${v} mmol/L`,
        message: `当前血糖 ${v} mmol/L，低于下限 ${policy.lowMmolL}。`,
        actionRequired: '立即补充快碳（约半杯果汁或葡萄糖片）并留意症状。',
      });
    } else if (sample.mmolL >= policy.highMmolL && (excursion?.side === 'above' && (excursion.observedMinutes ?? 0) >= policy.sustainedHighMinutes)) {
      alerts.push({
        source: 'system', severity: 'high', category: 'hyperglycemia',
        title: `持续严重高血糖 ${v} mmol/L`,
        message: `血糖持续偏高已 ${Math.round(excursion.observedMinutes)} 分钟，当前 ${v} mmol/L。`,
        actionRequired: '请核查胰岛素泵管路、输注部位或手动确认校正。',
      });
    }
  }
  if (failedCommand?.code === 'expired_before_device_pickup' || failedCommand?.status === 'failed') {
    alerts.push({
      source: 'system', severity: 'high', category: 'command_failed',
      title: '泵指令执行失败/超时',
      message: `指令 ${failedCommand.operationId || ''} ${failedCommand.code === 'expired_before_device_pickup' ? '超过 10 分钟未被设备拉取而过期' : '执行失败'}。`,
      actionRequired: '请检查手机网络、AAPS 后台运行状态与泵连接。',
    });
  }
  return alerts;
}
