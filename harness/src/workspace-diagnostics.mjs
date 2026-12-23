const minute = 60_000;
const day = 24 * 60 * minute;
const safeError = message => Object.assign(new Error(message), {userMessage: message});

async function getJson(url, headers, fetcher, signal) {
  const response = await fetcher(url, {method: 'GET', headers, redirect: 'error', signal});
  if (!response.ok) throw safeError('HTTP ' + response.status);
  try { return await response.json(); }
  catch (error) {
    if (signal.aborted) throw signal.reason;
    throw safeError('服务返回了无效的 JSON');
  }
}

async function readDiagnosticRelay(relay, route, fetcher, signal) {
  const url = relay.baseUrl.replace(/\/+$/, '') + '/api/v1/device/' + encodeURIComponent(relay.deviceId) + '/' + route;
  const body = await getJson(url, {Accept: 'application/json', 'X-AI-Key': relay.aiKey}, fetcher, signal);
  if (body?.status !== 'ok' || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
    throw safeError('中转站响应格式无效');
  }
  if (body.data.device_id !== relay.deviceId) {
    throw safeError('中转站返回的设备 ID 与连接配置不符');
  }
  return body.data;
}

async function probe(fn) {
  try { return {data: await fn()}; }
  catch (error) {
    const timeout = ['TimeoutError', 'AbortError'].includes(error?.name);
    return {error: error?.userMessage ?? (timeout ? '读取超时' : '无法读取服务')};
  }
}

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  // The relay serializes its UTC database timestamps both with and without Z.
  const utc = typeof value === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value + 'Z' : value;
  const at = typeof utc === 'number' ? utc : Date.parse(utc);
  return Number.isFinite(at) && at > 0 && at < 8.64e15 ? new Date(at).toISOString() : null;
}

function check(id, label, status, detail, at, reading) {
  return {id, label, status, detail, ...(at && {at}), ...(reading && {reading})};
}

function reading(value, units) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const unit = String(units ?? 'mg/dL').trim().toLowerCase();
  if (unit === 'mg/dl' || unit === 'mgdl') return {value, unit: 'mg/dL'};
  if (unit === 'mmol/l' || unit === 'mmol') return {value, unit: 'mmol/L'};
  return null;
}

function newest(values) {
  return values.reduce((best, row) => !best || (row.at ?? '') > (best.at ?? '') ? row : best, null);
}

function glucoseCheck(id, label, row, now, extra = '') {
  if (!row) return check(id, label, extra ? 'error' : 'unknown', extra || '未找到有效的血糖读数');
  const age = now - Date.parse(row.at);
  const freshness = !row.at ? '时间未上报' : age < -minute ? '时间晚于服务器' :
    age > 10 * minute ? '距今超过 10 分钟' : '最近 10 分钟内';
  return check(id, label, extra || !row.at || age < -minute || age > 10 * minute ? 'warning' : 'ok',
    [row.timeKind, freshness, extra].filter(Boolean).join(' · '), row.at, row.reading);
}

function relayGlucose(status, history, now) {
  const id = 'glucose-relay', label = '中转站血糖';
  const data = status.data;
  if (!data) return check(id, label, 'unknown', '等待设备身份验证');
  const hist = history?.data;
  const candidates = [];
  if (Array.isArray(hist?.entries)) for (const e of hist.entries) {
    const value = reading(e?.value, e?.units ?? hist.units);
    if (value && e?.isValid !== false) {
      const sampled = timestamp(e.sampled_at);
      candidates.push({reading: value, at: sampled ?? timestamp(e.time), timeKind: sampled ? '采样时间' : '中转上报时间'});
    }
  }
  for (const field of ['bg_mgdl', 'bg', 'glucose']) {
    const value = reading(data[field], field === 'bg_mgdl' ? 'mg/dL' : data.units);
    if (!value) continue;
    const sampled = timestamp(data.source_timestamps?.[field] ?? data.bg_timestamp);
    candidates.push({reading: value, at: sampled ?? timestamp(data.status_received_at ?? data.last_upload_at),
      timeKind: sampled ? '采样时间' : '中转上报时间'});
    break;
  }
  const error = history?.error ?? (Array.isArray(hist?.entries) ? '' : '响应格式无效');
  const sampled = candidates.filter(row => row.timeKind === '采样时间');
  return glucoseCheck(id, label, newest(sampled.length ? sampled : candidates), now, error ? '血糖历史接口：' + error : '');
}

async function nightscoutGlucose(ns, fetcher, signal, now) {
  // Use the same reader and access-token override as the Agent's glucose data source.
  const {NightscoutReader} = await import('../skill-source/skills/blood-glucose-management/runtime/dist/index.js');
  const reader = new NightscoutReader(ns, async (url, options) => {
    const headers = new Headers(options.headers);
    if (ns.authType === 'access_token' && ns.apiToken) headers.set('api-secret', ns.apiToken);
    const response = await fetcher(url, {...options, headers, method: 'GET', redirect: 'error', signal});
    if (!response.ok) throw safeError('HTTP ' + response.status);
    return response;
  });
  const result = await probe(() => reader.request('entries', {count: 12}));
  const rows = (result.data ?? []).flatMap(e => {
    const value = reading(e?.sgv, e?.units);
    if (!value || e.isValid === false || (e.type && e.type !== 'sgv')) return [];
    return [{reading: value, at: timestamp(e.date ?? e.dateString ?? e.created_at), timeKind: '采样时间'}];
  });
  return glucoseCheck('glucose-nightscout', 'Nightscout 血糖', newest(rows), now, result.error);
}

function pumpCheck(data, now) {
  const id = 'pump', label = '胰岛素泵';
  if (!data) return check(id, label, 'unknown', '等待设备身份验证');
  const offline = data.offline === true || data.online === false;
  const at = timestamp(data.source_timestamps?.pump_connected ?? data.status_received_at ?? data.last_upload_at);
  if (offline) return check(id, label, 'warning', '中转站报告设备离线', at);
  if (typeof data.pump_connected !== 'boolean') return check(id, label, 'unknown', '设备未上报泵连接状态', at);
  const age = now - Date.parse(at);
  const freshness = !at ? '上报时间未知' : age < -minute ? '上报时间晚于服务器' : age > 5 * minute ? '上报已超过 5 分钟' : '';
  return check(id, label, data.pump_connected && !freshness ? 'ok' : 'warning',
    [data.pump_connected ? '设备报告泵已连接' : '设备报告泵未连接', freshness].filter(Boolean).join(' · '), at);
}

async function submissionProtocol(relay, fetcher, signal) {
  const {AapsRelayClient} = await import('../dist/goal-shared.mjs');
  const client = new AapsRelayClient(relay, {async get(url, {headers}) {
    const response = await fetcher(url, {method: 'GET', headers, redirect: 'error', signal});
    const data = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(safeError('HTTP ' + response.status), {response: {status: response.status, data}});
    return {data};
  }});
  return client.prepareSubmission();
}

const statusByAction = new Map([
  ['executed', 'succeeded'], ['failed', 'failed'], ['rejected', 'failed'], ['expired', 'failed'],
  ['error', 'failed'], ['created', 'pending'], ['approved', 'pending'], ['fetched', 'pending'],
]);
function createdTool(log) {
  const command = typeof log.cmd === 'string' ? log.cmd : /^AI 创建命令 (.+?) \(confidence=[\d.]+\)$/.exec(log.detail)?.[1];
  if (!command) return null;
  const [verb, argument] = command.trim().toUpperCase().split(/\s+/);
  if (verb === 'BOLUS') return 'aaps_bolus';
  if (verb === 'CARBS') return 'aaps_record_carbs';
  if (verb === 'TEMPTARGET') return 'aaps_temp_target';
  if (verb === 'EXTENDED') return argument === 'CANCEL' ? 'aaps_cancel_extended_bolus' : 'aaps_extended_bolus';
  // A numeric BASAL command has no unit in this relay's audit format. Resolve
  // absolute vs percentage only by its exact local operation ID.
  if (verb === 'BASAL' && argument === 'STOP') return 'aaps_cancel_temp_basal';
  return null;
}

function operationChecks({tools, allowed, agents, journal, logs, now, saved}) {
  const byId = new Map(), events = new Map();
  function record(id, tool, status, at, timeKind) {
    const prior = events.get(id);
    if (prior) {
      const terminal = status !== 'pending', wasTerminal = prior.status !== 'pending';
      if (!terminal && wasTerminal) return;
      if (terminal === wasTerminal) {
        if (prior.timeKind === 'reported' && timeKind === 'submitted') return;
        if (prior.timeKind === timeKind && (prior.at ?? '') >= (at ?? '')) return;
      }
    }
    events.set(id, {tool, status, at, timeKind});
  }
  for (const row of journal) {
    if (!row.tool || !row.operationId) continue;
    byId.set(row.operationId, row.tool);
    if (['succeeded', 'failed', 'pending', 'accepted'].includes(row.status)) {
      record(row.operationId, row.tool, row.status === 'accepted' ? 'pending' : row.status, timestamp(row.at), 'submitted');
    }
  }
  const valid = logs.filter(row => row && typeof row.command_id === 'string' && typeof row.action === 'string' &&
    Date.parse(timestamp(row.timestamp)) >= now - day && Date.parse(timestamp(row.timestamp)) <= now + minute);
  for (const row of valid) {
    const tool = createdTool(row);
    if (tool && !byId.has(row.command_id)) byId.set(row.command_id, tool);
  }
  for (const row of valid) {
    const tool = byId.get(row.command_id), status = statusByAction.get(row.action);
    if (tool && status) record(row.command_id, tool, status, timestamp(row.timestamp), 'reported');
  }
  return tools.map(tool => {
    const history = [...events.values()].filter(row => row.tool === tool);
    const last = newest(history);
    return {tool, allowed: allowed.includes(tool) || agents.some(agent => agent.availableDeviceTools.includes(tool)),
      authorizedAgents: agents.filter(agent => agent.deviceTools.includes(tool)).map(({id, name, enabled}) => ({id, name, enabled})),
      receipt: last ? {status: last.status, at: last.at, timeKind: last.timeKind} : null,
      lastSuccessAt: newest(history.filter(row => row.status === 'succeeded' && row.timeKind === 'reported'))?.at ?? null,
      receiptScope: '中转站近 24 小时至多 100 条日志' + (saved ? '及工作区最近 60 条提交' : '')};
  });
}

export async function diagnoseWorkspace({workspace, writeTools, allowedTools, agents, history, fetcher = fetch, now = Date.now()}) {
  const relay = workspace.relay;
  const signal = AbortSignal.timeout(8000);
  const get = route => probe(() => readDiagnosticRelay(relay, route, fetcher, signal));
  const nightscout = workspace.monitoring?.nightscout;
  const nsCheck = nightscout && probe(() => nightscoutGlucose(nightscout, fetcher, signal, now));
  const journal = probe(history);
  const status = await get('status');
  const [glucose, audit, schema, protocol, ns, local] = await Promise.all([
    status.data && get('glucose?hours=24&limit=12'),
    status.data && get('audit?hours=24&limit=100'),
    status.data && probe(() => getJson(relay.baseUrl.replace(/\/+$/, '') + '/openapi.json', {Accept: 'application/json'}, fetcher, signal)),
    status.data && probe(() => submissionProtocol(relay, fetcher, signal)),
    nsCheck, journal,
  ]);
  const checks = [
    check('relay', '中转站连接', status.data ? 'ok' : 'error', status.data ? '读取成功，返回的设备 ID 一致' : status.error),
    relayGlucose(status, glucose, now),
    ...(ns ? [ns.data ?? check('glucose-nightscout', 'Nightscout 血糖', 'error', ns.error)] : []),
    pumpCheck(status.data, now),
  ];
  const route = Object.entries(schema?.data?.paths ?? {}).find(([p]) => /\/api\/v1\/device\/\{[^}/]+\}\/commands\/?$/.test(p));
  const channelOffline = status.data?.command_channel_online === false;
  const commandDetail = route?.[1]?.post ? '服务列出了命令提交接口' :
    schema?.error ? '接口说明无法读取：' + schema.error :
    status.data ? '接口说明中未找到命令提交入口' : '等待设备身份验证';
  checks.push(check('command-interface', '设备指令接口', protocol?.error ? 'error' : channelOffline ? 'warning' :
    route?.[1]?.post || protocol?.data?.protocolVersion === 2 ? 'ok' : 'unknown',
    [channelOffline && '设备报告指令通道离线', commandDetail,
      protocol?.error ? 'Agent 提交协议核验失败' : protocol?.data && 'Agent 使用协议 v' + protocol.data.protocolVersion,
      status.data && '本次未发送命令'].filter(Boolean).join(' · '),
    timestamp(status.data?.last_poll_at)));
  const logs = audit?.data?.logs;
  checks.push(check('receipts', '设备回执读取', Array.isArray(logs) ? 'ok' : status.data ? 'error' : 'unknown',
    Array.isArray(logs) ? '近 24 小时读取到 ' + logs.length + ' 条中转日志' : audit?.error ?? (status.data ? '中转日志响应格式无效' : '等待设备身份验证')));
  if (local.error) checks.push(check('local-history', '工作区提交记录', 'warning', local.error));
  const operations = operationChecks({tools: writeTools, allowed: allowedTools, agents, journal: local.data?.items ?? [],
    logs: Array.isArray(logs) ? logs : [], now, saved: Boolean(workspace.id)});
  return {workspaceId: workspace.id ?? null, deviceId: relay.deviceId, checkedAt: new Date(now).toISOString(), checks, operations,
    summary: !status.data ? '中转站连接未通过' : checks.every(row => row.status === 'ok') ? '连接及读取检查通过' : '连接成功，部分项目需核对'};
}
