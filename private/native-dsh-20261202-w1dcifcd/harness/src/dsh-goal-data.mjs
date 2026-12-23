import {observationToolAvailable} from './observation-tools.mjs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {appendFile, mkdir, open, readFile, rm, writeFile} from 'node:fs/promises';
import {AapsRelayClient} from '../dist/goal-shared.mjs';
import {createRuntime, NightscoutReader} from '../skill-source/skills/blood-glucose-management/runtime/dist/index.js';
import {decisionFacts} from './goal-decision-facts.mjs';
import {filterMixedVirtualPumpTreatments, readWorkspaceDeviceOverview, relayGlucose} from './workspace-device-overview.mjs';
import {grantedDeviceTools} from './dsh-goal-config.mjs';
import {profileForSnapshot} from './goal-instance-config.mjs';
import {insulinEffectEvidence} from './goal-insulin-effect.mjs';
import {projectDeviceEvidence, reportedAapsLoop} from './goal-device-policy.mjs';
import {buildDecisionContext} from './goal-decision-context.mjs';
import {
  buildDailyReviewStats,
  buildMealBolusReference,
  evaluateDeviceWriteGuards,
  postWorkspaceNote,
  readRecentWorkspaceActions,
  readWorkspaceCoordination,
  recordWorkspaceAction,
  syncAndResolvePatchLifecycle,
  withWorkspaceWriteLock,
  workspaceCoordDir,
} from './goal-workspace-coordination.mjs';
import {cleanFoodLabel, mergeCarbSources} from './event-ledger.mjs';
import {resolveDeviceBehavior} from './goal-device-behavior.mjs';
import {reconcileBalanceSheet} from './glucose-prediction-core.mjs';
import {atomicWrite} from './goal-platform.mjs';
import {createRuntimeTools} from './runtime-tools.mjs';
import {SnapshotStore} from './snapshot-store.mjs';

export function selectContextualSkillNames(dc) {
  if (!dc) return [];
  const names = [];
  if (dc.hypoProtection || (dc.dropAssessment?.hypoRiskLevel && dc.dropAssessment.hypoRiskLevel !== 'none') ||
      (Number.isFinite(dc.currentMmolL) && dc.currentMmolL <= 7.0 && dc.dropAssessment?.dropSeverity === 'rapid')) {
    names.push('hypo-protection');
  }
  if (dc.pumpAvailability?.available !== false && dc.sensorIntegrity?.reliable !== false && (dc.correctionBolusIndicated || dc.highPlateau ||
      (Number.isFinite(dc.currentMmolL) && Number.isFinite(dc.highActionThresholdMmolL) && dc.currentMmolL >= dc.highActionThresholdMmolL))) {
    names.push('mpc-controller');
  }
  if (dc.pumpAvailability?.available === false || dc.patchLifecycle?.status === 'expiring_soon' ||
      dc.loopModeConflict || (dc.recentExpiredCommands ?? 0) >= 1 || (dc.recentPumpRejectedCommands ?? 0) >= 1) {
    names.push('device-troubleshoot');
  }
  return names;
}

export function selectContextualSkillsForTool(toolName, value) {
  if (toolName === 'read_goal_observation') return selectContextualSkillNames(value?.decisionContext);
  return [];
}

const minute = 60_000;
const safeModelId = id => String(id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
const mergeCarbs = (trendCarbs = [], meals = []) => mergeCarbSources(trendCarbs, meals);

export function normalizeRelayHistoryResult(result, timeZone = 'Asia/Shanghai') {
  if (!result || typeof result !== 'object' || !Array.isArray(result?.data?.treatments)) return result;
  const tz = timeZone || 'Asia/Shanghai';
  const dtf = new Intl.DateTimeFormat('sv-SE', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const treatments = result.data.treatments.map(row => {
    if (!row || typeof row !== 'object') return row;
    const rawTime = typeof row.time === 'string' ? row.time.trim() : '';
    if (!rawTime) return row;
    const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(rawTime) ? `${rawTime}Z` : rawTime;
    const ms = Date.parse(isoUtc);
    if (!Number.isFinite(ms)) return row;
    return {
      ...row,
      time: new Date(ms).toISOString(),
      localTime: dtf.format(new Date(ms)),
    };
  });
  const isRelay = Boolean(result.data.device_id) || result.data.source === 'aaps_relay';
  const summary = isRelay
    ? `已从 AAPS 中转站读取 ${treatments.length} 条 AI 下发记录（已附本地时间 ${tz} localTime；不含泵端手动大剂量，完整含手动记录与餐后 2h 结局请核对 read_goal_observation.mealBolusReference 或 read_patient_snapshot）。`
    : result.summary;
  return {
    ...result,
    ...(summary ? {summary} : {}),
    data: {
      ...result.data,
      timeZone: tz,
      treatments,
    },
  };
}

export function openGoalData(config, directory, sessionId, shutdown, coordination = null) {
  const ns = config.nightscout;
  function request(input, options = {}) {
    const headers = new Headers(options.headers);
    if (ns?.authType === 'access_token' && ns.apiToken &&
        new URL(input).origin === new URL(ns.url).origin) headers.set('api-secret', ns.apiToken);
    return fetch(input, {...options, headers, redirect: 'error',
      signal: AbortSignal.any([shutdown, AbortSignal.timeout(12_000), options.signal].filter(Boolean))});
  }
  const recordOnly = config.relay?.mode === 'record-only';
  const virtualWrite = config.relay?.mode === 'virtual-write';
  const benchWrite = config.relay?.mode === 'bench-write';
  const mayWrite = recordOnly || virtualWrite || benchWrite;
  const allowed = new Set(grantedDeviceTools(config));
  const canSubmitDeviceAction = name => (virtualWrite || benchWrite) && allowed.has(name);
  async function relayRequest(address, {params, headers, timeout = 12_000}, body) {
    const url = new URL(address);
    for (const [name, value] of Object.entries(params ?? {})) url.searchParams.set(name, value);
    // Relay credentials are independent of Nightscout, even on a shared origin.
    const response = await fetch(url, {headers, redirect: 'error',
      signal: AbortSignal.any([shutdown, AbortSignal.timeout(timeout)]),
      ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(body)})});
    const result = {status: response.status, headers: Object.fromEntries(response.headers),
      data: await response.json().catch(() => null)};
    if (!response.ok) throw Object.assign(Error('AAPS HTTP ' + response.status), {response: result});
    return result;
  }
  const relay = config.relay && new AapsRelayClient({...config.relay, mode: mayWrite ? 'write' : 'read'}, {
    get: (url, options) => relayRequest(url, options),
    ...(mayWrite && {post: (url, body, options) => relayRequest(url, options, body)}),
  });
  let lastObservedIsfMmolPerU = null;
  let lastObservedBolusStepU = 0.05;
  let lastObservedBgMmolL = null;
  let lastObservedSlopeMmolPerHour = null;
  let lastObservedSensorUnreliable = false;
  let lastExpiredOpIds = new Set();
  let lastRecentCommands = [];
  let lastPatchLifecycle = null;
  let lastSubmittedBolus = null;
  let lastSafetyLimits = null;
  let lastDeviceProfile = config.deviceProfile ?? null;
  const cacheSafetyLimits = limits => {
    if (limits && typeof limits === 'object' && Object.keys(limits).length) {
      lastSafetyLimits = {...(lastSafetyLimits || {}), ...limits};
    }
  };
  const submittedOperationTimes = new Map();
  function rememberSubmittedOperation(operationId, at = Date.now()) {
    if (!operationId || typeof operationId !== 'string') return;
    submittedOperationTimes.set(operationId, at);
    if (submittedOperationTimes.size > 64) {
      const oldest = submittedOperationTimes.keys().next().value;
      if (oldest) submittedOperationTimes.delete(oldest);
    }
  }
  let mealBolusRefCache = {at: 0, data: null};

  function extractRelayIsfMmolPerU(pumpStatus) {
    const prof = pumpStatus?.data?.therapy_profile;
    const store = prof?.store?.[prof?.defaultProfile] ?? Object.values(prof?.store ?? {})[0];
    const raw = Number(store?.sens?.[0]?.value);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const u = String(store?.units ?? prof?.units ?? '').toLowerCase();
    return (u.includes('mg') || raw > 12) ? Math.round((raw / 18) * 100) / 100 : Math.round(raw * 100) / 100;
  }

  async function submitAction(name, args, {callId, signal, operator, turn}) {
    if (!callId || !(canSubmitDeviceAction(name) || (recordOnly && name === 'aaps_record_carbs'))) {
      throw Error('此 Agent 无权使用该设备操作');
    }
    const manual = String(callId).startsWith('manual:');
    const origin = manual ? {} : {toolCallId: String(callId), ...(Number.isSafeInteger(turn) && {turn})};
    const hash = createHash('sha256').update(JSON.stringify([sessionId, relay.identity, callId])).digest('hex');
    const id = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
    const pumpStatus = await relay.invoke({name: 'aaps_read_pump_status'});
    cacheSafetyLimits(pumpStatus?.data?.safety_limits);
    const effectiveCapIsf = lastObservedIsfMmolPerU ?? extractRelayIsfMmolPerU(pumpStatus);
    const {protocolVersion} = await relay.prepareSubmission();
    const {food: mealFood, absorptionType: _mealAbs, fatG: _mealFat, proteinG: _mealPro, ...relayArgs} = args ?? {};
    const call = {id, name, arguments: {...relayArgs, ...(virtualWrite && {virtualBasalUnits:true}),
      expectedDeviceId: relay.deviceId, clientRequestId: id, recoveryProtocolVersion: protocolVersion}};
    const journal = path.join(directory, 'relay-requests');
    await mkdir(journal, {recursive: true, mode: 0o700});
    const file = path.join(journal, id + '.json');
    const audit = {at: Date.now(), deviceId: relay.deviceId, sessionId, tool: name,
      source: manual ? 'manual' : 'agent', ...origin,
      ...(operator && {operator: {id: operator.id, name: operator.name}}),
      parameters: Object.fromEntries(['insulinU', 'carbsG', 'rateUph', 'percent', 'durationMinutes', 'preset']
        .filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]]))};
    signal.throwIfAborted();
    const patientOverride = manual || Boolean(coordination?.isUserTurn?.());
    const executeRelayWrite = async () => {
      const nowAction = Date.now();
      const recent = (coordination?.dir && coordination?.workspaceId)
        ? await readRecentWorkspaceActions(coordination.dir, coordination.workspaceId, nowAction)
        : [];
      const guard = evaluateDeviceWriteGuards({
        tool: name,
        parameters: audit.parameters,
        reason: String(args?.reason || mealFood || ''),
        pumpStatus,
        recentCommands: lastRecentCommands,
        patchLifecycle: lastPatchLifecycle,
        recentActions: recent,
        lastSubmittedBolus,
        currentAgentId: coordination?.dir && coordination?.workspaceId ? coordination.agentId : null,
        isfMmolPerU: effectiveCapIsf,
        bolusStepU: lastObservedBolusStepU,
        currentMmolL: lastObservedBgMmolL,
        slopeMmolPerHour: lastObservedSlopeMmolPerHour,
        expiredOperationIds: lastExpiredOpIds,
        patientOverride,
        monitorWake: !manual && typeof coordination?.isUserTurn === 'function' && !coordination.isUserTurn(),
        sensorUnreliable: lastObservedSensorUnreliable,
        manual,
        now: nowAction,
      });
      if (!guard.allowed) {
        if (guard.shouldRecordBlocked && coordination?.dir && coordination?.workspaceId) {
          await recordWorkspaceAction(coordination.dir, coordination.workspaceId, {
            at: Date.now(),
            agentId: coordination.agentId,
            agentName: coordination.agentName,
            source: manual ? 'manual' : 'agent',
            tool: name,
            parameters: audit.parameters,
            reason: String(args?.reason || mealFood || ''),
            status: guard.block.status,
          }).catch(() => {});
        }
        return guard.block;
      }
      const isMealBolus = guard.isMealBolus;
      try {
        await writeFile(file, JSON.stringify({audit}), {flag: 'wx', mode: 0o600});
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const saved = await readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
        if (manual && saved.audit && (saved.audit.tool !== name ||
            JSON.stringify(saved.audit.parameters) !== JSON.stringify(audit.parameters))) {
          throw Object.assign(Error('请求编号已用于其他手动操作'), {status: 409});
        }
        if (saved.receipt || saved.status) return saved.receipt ?? saved;
        if (protocolVersion === 2) {
          const receipt = await relay.recoverSubmission(id, call);
          if (receipt.operationId) await atomicWrite(file, JSON.stringify({audit: saved.audit ?? audit, receipt}));
          return receipt;
        }
        return {status: 'unverified', clientRequestId: id};
      }
      signal.throwIfAborted();
      let receipt = await relay.invoke(call);
      if (!receipt.operationId && protocolVersion === 2 && receipt.errorCode !== 'not_submitted') {
        receipt = await relay.recoverSubmission(id, call);
      }
      const appliedBasalMeaning = name === 'aaps_temp_basal_percent' && Number.isFinite(Number(audit.parameters?.percent))
        ? (() => {
          const p = Number(audit.parameters.percent);
          if (p === 0) return '暂停基础率（0%）';
          if (p < 100) return `下调至原基础率的 ${p}%（减少 ${100 - p}%，非增量）`;
          if (p === 100) return '恢复原基础率（100%）';
          return `上调至原基础率的 ${p}%（增加 +${p - 100}%）`;
        })()
        : null;
      const isFailureReceipt = receipt.status === 'failed' || receipt.status === 'rejected' || receipt.errorCode === 'not_submitted';
      const detailText = receipt.diagnostics?.detail ?? receipt.diagnostics?.message ?? receipt.error ?? null;
      const result = {status: receipt.errorCode === 'execution_status_unknown' ? 'unverified' : receipt.status,
        clientRequestId: id, ...(receipt.operationId ? {operationId: receipt.operationId} : {}),
        ...(receipt.diagnostics?.code ? {code: receipt.diagnostics.code} : {}),
        ...(isFailureReceipt && receipt.summary ? {summary: receipt.summary} : {}),
        ...(isFailureReceipt && detailText ? {detail: detailText} : {}),
        ...(isFailureReceipt && (pumpStatus?.data?.safety_limits || lastSafetyLimits) ? {safetyLimits: pumpStatus?.data?.safety_limits ?? lastSafetyLimits} : {}),
        ...(appliedBasalMeaning ? {appliedBasalMeaning} : {})};
      await atomicWrite(file, JSON.stringify({audit, receipt: result}));
      if (result.operationId) rememberSubmittedOperation(result.operationId, Date.now());
      if (name === 'aaps_bolus' && Number(audit.parameters?.insulinU) >= 1.0 &&
          result.status !== 'rejected' && result.code !== 'not_submitted') {
        lastSubmittedBolus = {
          at: Date.now(),
          insulinU: Number(audit.parameters.insulinU),
          operationId: result.operationId ?? id,
        };
      }
      if (name !== 'aaps_record_carbs' && (result.status === 'succeeded' || result.status === 'failed' || result.status === 'rejected')) {
        const cmdKind = name.includes('extended') ? 'EXTENDED' : name.includes('bolus') ? 'BOLUS' : name.includes('basal') ? 'BASAL' : name.includes('target') ? 'TARGET' : name.toUpperCase();
        const submittedNow = Date.now();
        lastRecentCommands = [
          {
            operationId: result.operationId ?? id,
            at: submittedNow,
            createdAt: submittedNow,
            command: cmdKind,
            ...(Number(audit.parameters?.insulinU) > 0 ? {amountU: Number(audit.parameters.insulinU)} : {}),
            status: result.status === 'rejected' ? 'failed' : result.status,
            ...(result.code ? {failureDetail: String(result.code)} : {}),
          },
          ...lastRecentCommands.slice(0, 15),
        ];
      }
      if (coordination?.dir && coordination?.workspaceId) {
        await recordWorkspaceAction(coordination.dir, coordination.workspaceId, {
          at: Date.now(),
          agentId: coordination.agentId,
          agentName: coordination.agentName,
          source: manual ? 'manual' : 'agent',
          tool: name,
          parameters: audit.parameters,
          reason: String(args?.reason || mealFood || ''),
          status: result.status,
          operationId: result.operationId,
          patientOverride,
          ...(isMealBolus ? {mealBolus: true} : {}),
        }).catch(() => {});
      }
      if (name === 'aaps_record_carbs' && result.status !== 'failed' && result.status !== 'rejected' && Number(args?.carbsG) > 0) {
        try {
          const mealLabel = cleanFoodLabel(mealFood || args?.reason || `碳水 ${args.carbsG}g`).slice(0, 140) || `碳水 ${args.carbsG}g`;
          const fatG = Number(args?.fatG);
          const proteinG = Number(args?.proteinG);
          const absorptionType = typeof args?.absorptionType === 'string' && args.absorptionType.trim()
            ? args.absorptionType.trim().toLowerCase()
            : undefined;
          const mealRow = {
            id, eventType: 'Meal', source: manual ? 'manual_carb_record' : 'agent_carb_record',
            food: mealLabel,
            carbsG: Number(args.carbsG),
            ...(absorptionType ? {absorptionType} : {}),
            ...(Number.isFinite(fatG) && fatG > 0 ? {fatG} : {}),
            ...(Number.isFinite(proteinG) && proteinG > 0 ? {proteinG} : {}),
            eatenAt: new Date().toISOString(),
          };
          await appendFile(path.join(directory, '../workspace-meals.jsonl'), JSON.stringify(mealRow) + '\n', {mode: 0o600});
        } catch {}
      }
      return result;
    };
    if (coordination?.dir && coordination?.workspaceId) {
      return withWorkspaceWriteLock(coordination.dir, coordination.workspaceId, {
        agentId: coordination.agentId,
        agentName: coordination.agentName,
        tool: name,
      }, executeRelayWrite);
    }
    return executeRelayWrite();
  }
  const runtime = createRuntime({nightscout: ns, stateDir: path.join(directory, 'skill')},
    {relayProvider: relay, fetch: request});
  const snapshot = async options => {
    const captured = await runtime.snapshot(options);
    return config.profile && captured.asOf ? {...captured,
      profile: profileForSnapshot(config.profile, captured.asOf)} : captured;
  };
  const store = new SnapshotStore(path.join(directory, 'snapshots'));
  const tools = new Map(createRuntimeTools({...runtime, snapshot}, sessionId, store)
    .filter(tool => observationToolAvailable(tool.name, config) && !tool.name.startsWith('prepare_') && tool.name !== 'aaps_get_operation_status')
    .map(tool => [tool.name, tool.name === 'aaps_read_history'
      ? {...tool, async execute(args, exec) { return normalizeRelayHistoryResult(await tool.execute(args, exec), config.timeZone || 'Asia/Shanghai'); }}
      : tool]));
  const reader = ns && new NightscoutReader(ns, request);
  const readPump = () => runtime.tool({
    id: 'goal-pump-status', name: 'aaps_read_pump_status', arguments: {requireRelay: true},
  });
  const pump = async () => projectDeviceEvidence('aaps_read_pump_status', await readPump().catch(() => null));
  async function updateSafetyLimits(args, {signal}) {
    if (!canSubmitDeviceAction('aaps_update_safety_limits') || !config.relay?.baseUrl || !config.relay?.aiKey) {
      throw Error('此 Agent 无权修改中转站安全参数');
    }
    const specs = {
      max_single_bolus: {min: 0.1, max: 30, int: false},
      max_daily_bolus: {min: 1, max: 200, int: false},
      min_bg_for_bolus: {min: 40, max: 150, int: false},
      bolus_cooldown_minutes: {min: 0, max: 30, int: true},
      carbs_cooldown_minutes: {min: 0, max: 10, int: true},
      extended_cooldown_minutes: {min: 0, max: 30, int: true},
    };
    const patch = {};
    for (const [key, raw] of Object.entries(args ?? {})) {
      if (raw === undefined || raw === null) continue;
      const spec = specs[key];
      if (!spec) throw Error('不支持的安全参数：' + key);
      const val = Number(raw);
      if (!Number.isFinite(val) || (spec.int && !Number.isInteger(val)) || val < spec.min || val > spec.max) {
        throw Error(`${key} 须在 ${spec.min}–${spec.max} 之间`);
      }
      patch[key] = val;
    }
    if (!Object.keys(patch).length) throw Error('请至少提供一个要修改的安全参数');
    signal?.throwIfAborted();
    const base = config.relay.baseUrl.replace(/\/+$/, '');
    const dev = encodeURIComponent(config.relay.deviceId);
    const response = await request(`${base}/api/v1/device/${dev}/config`, {
      method: 'PUT',
      headers: {'X-AI-Key': config.relay.aiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
      body: JSON.stringify(patch),
      redirect: 'error',
      signal: AbortSignal.any([shutdown, ...(signal ? [signal] : []), AbortSignal.timeout(10000)]),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = typeof json?.detail === 'string' ? json.detail : json?.detail?.message;
      throw Error(detail ?? `中转站拒绝修改安全参数（HTTP ${response.status}）`);
    }
    if (coordination?.dir && coordination?.workspaceId) {
      await recordWorkspaceAction(coordination.dir, coordination.workspaceId, {
        at: Date.now(),
        agentId: coordination.agentId,
        agentName: coordination.agentName,
        source: 'agent',
        tool: 'aaps_update_safety_limits',
        parameters: patch,
        status: 'succeeded',
      }).catch(() => {});
    }
    const savedLimits = json?.data ?? json;
    cacheSafetyLimits(savedLimits?.safety_limits ?? savedLimits);
    return {status: 'succeeded', deviceId: config.relay.deviceId, limits: savedLimits};
  }
  async function getDeviceProfile({signal} = {}) {
    if (!config.relay?.baseUrl || !config.relay?.aiKey) {
      return {status: 'unavailable', reason: '未配置设备中转站'};
    }
    signal?.throwIfAborted();
    const base = config.relay.baseUrl.replace(/\/+$/, '');
    const dev = encodeURIComponent(config.relay.deviceId);
    const response = await request(`${base}/api/v1/device/${dev}/profile`, {
      method: 'GET',
      headers: {'X-AI-Key': config.relay.aiKey, Accept: 'application/json'},
      redirect: 'error',
      signal: AbortSignal.any([shutdown, ...(signal ? [signal] : []), AbortSignal.timeout(10000)]),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = typeof json?.detail === 'string' ? json.detail : json?.detail?.message;
      throw Error(detail ?? `读取设备配置文件失败（HTTP ${response.status}）`);
    }
    const data = json?.data ?? json;
    return {
      status: data?.profile ? 'ok' : 'empty',
      deviceId: config.relay.deviceId,
      platform: data?.platform ?? null,
      revision: data?.revision ?? 0,
      updatedAt: data?.updated_at ?? null,
      profile: data?.profile ?? null,
      ...(data?.profile ? {} : {message: '设备尚未上报配置文件，请确认手机端已升级并上线同步'}),
    };
  }
  async function updateDeviceProfile(args, {signal} = {}) {
    if (!canSubmitDeviceAction('aaps_update_profile') || !config.relay?.baseUrl || !config.relay?.aiKey) {
      throw Error('此 Agent 无权修改设备治疗配置文件');
    }
    const allowedKeys = new Set([
      'profile_name', 'basal', 'isf', 'ic', 'target_low', 'target_high',
      'dia', 'insulin_model', 'max_bolus', 'max_basal', 'suspend_threshold',
    ]);
    const payload = {};
    for (const [k, v] of Object.entries(args ?? {})) {
      if (v === undefined || v === null) continue;
      if (k === 'reason') continue;
      if (!allowedKeys.has(k)) throw Error('不支持的配置文件字段：' + k);
      payload[k] = v;
    }
    if (!Object.keys(payload).length) throw Error('请至少提供一个要修改的配置字段（如 basal/isf/ic/target_low/target_high/dia/insulin_model/max_bolus/max_basal/suspend_threshold）');
    // Normalize schedule arrays (basal/isf/ic/target_low/target_high) and auto-merge partial patches against active profile so 00:00 anchor is never dropped.
    const scheduleFields = ['basal', 'isf', 'ic', 'target_low', 'target_high'].filter(k => Array.isArray(payload[k]));
    if (scheduleFields.length) {
      const normTime = raw => {
        const m = /^(\d{1,2}):(\d{2})/.exec(String(raw ?? '').trim());
        if (!m) return null;
        const hh = Number(m[1]);
        const mm = Number(m[2]);
        if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
        return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      };
      const normalizeSchedule = rows => {
        const byTime = new Map();
        for (const r of rows) {
          const t = normTime(r?.time);
          const v = Number(r?.value);
          if (t && Number.isFinite(v) && v >= 0) byTime.set(t, Math.round(v * 1000) / 1000);
        }
        return [...byTime.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([time, value]) => ({time, value}));
      };
      let currentProfile = null;
      const needsBase = scheduleFields.some(k => {
        const clean = normalizeSchedule(payload[k]);
        return !clean.length || clean[0].time !== '00:00';
      });
      if (needsBase) {
        const fetched = await getDeviceProfile({signal}).catch(() => null);
        currentProfile = fetched?.profile ?? null;
      }
      for (const k of scheduleFields) {
        const patchRows = normalizeSchedule(payload[k]);
        if (!patchRows.length) throw Error(`配置字段 ${k} 缺少有效的 {time:"HH:MM", value} 条目`);
        if (patchRows[0].time !== '00:00' && Array.isArray(currentProfile?.[k]) && currentProfile[k].length) {
          const merged = new Map();
          for (const baseRow of normalizeSchedule(currentProfile[k])) merged.set(baseRow.time, baseRow.value);
          for (const patchRow of patchRows) merged.set(patchRow.time, patchRow.value);
          payload[k] = [...merged.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([time, value]) => ({time, value}));
        } else {
          payload[k] = patchRows;
        }
      }
    }
    const body = {
      ...payload,
      reason: String(args?.reason ?? 'Agent 调整治疗配置文件').slice(0, 500),
      confidence: 0.92,
    };
    const executeProfileUpdate = async () => {
      signal?.throwIfAborted();
      const base = config.relay.baseUrl.replace(/\/+$/, '');
      const dev = encodeURIComponent(config.relay.deviceId);
      const response = await request(`${base}/api/v1/device/${dev}/profile/update`, {
        method: 'POST',
        headers: {'X-AI-Key': config.relay.aiKey, 'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any([shutdown, ...(signal ? [signal] : []), AbortSignal.timeout(12000)]),
      });
      const json = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = typeof json?.detail === 'string'
          ? json.detail
          : Array.isArray(json?.detail)
            ? json.detail.map(e => e?.msg || JSON.stringify(e)).join('; ')
            : json?.detail?.message;
        throw Error(detail ?? `中转站拒绝修改配置文件（HTTP ${response.status}）`);
      }
      const data = json?.data ?? json;
      const operationId = data?.command_id ?? null;
      if (operationId) rememberSubmittedOperation(operationId, Date.now());
      if (coordination?.dir && coordination?.workspaceId) {
        await recordWorkspaceAction(coordination.dir, coordination.workspaceId, {
          at: Date.now(),
          agentId: coordination.agentId,
          agentName: coordination.agentName,
          source: 'agent',
          tool: 'aaps_update_profile',
          parameters: payload,
          operationId,
          status: 'pending',
        }).catch(() => {});
      }
      return {
        status: 'pending',
        operationId,
        deviceId: config.relay.deviceId,
        patch: data?.patch ?? payload,
        summary: '配置文件修改指令已提交中转站（已触发推送唤醒），请调用 aaps_get_operation_status 核验手机端执行回执。',
      };
    };
    if (coordination?.dir && coordination?.workspaceId) {
      return withWorkspaceWriteLock(coordination.dir, coordination.workspaceId, {
        agentId: coordination.agentId,
        agentName: coordination.agentName,
        tool: 'aaps_update_profile',
      }, executeProfileUpdate);
    }
    return executeProfileUpdate();
  }
  async function loadWorkspaceContextFiles() {
    let deviceProfile = config.deviceProfile ?? {};
    let predictionModel = null;
    let predictionModelFile = null;
    try {
      const homeDir = path.dirname(directory);
      const agentMeta = JSON.parse(await readFile(path.join(homeDir, 'agent.json'), 'utf8').catch(() => 'null'));
      const wsId = agentMeta?.workspaceId || coordination?.workspaceId || path.basename(homeDir);
      const wsPaths = [
        path.resolve(homeDir, '..', 'workspaces', wsId + '.json'),
        path.resolve(homeDir, '..', 'managed-native', 'workspaces', wsId + '.json'),
      ];
      for (const wsFile of wsPaths) {
        const wsData = JSON.parse(await readFile(wsFile, 'utf8').catch(() => 'null'));
        if (wsData?.deviceProfile && typeof wsData.deviceProfile === 'object') {
          deviceProfile = wsData.deviceProfile;
          break;
        }
      }
      const modelPaths = [
        path.resolve(homeDir, '..', 'prediction-models', safeModelId(wsId) + '.model.json'),
        path.resolve(homeDir, '..', 'managed-native', 'prediction-models', safeModelId(wsId) + '.model.json'),
      ];
      predictionModelFile = agentMeta?.workspaceId
        ? modelPaths[0]
        : path.join(directory, 'prediction-model.json');
      for (const modelFile of modelPaths) {
        const parsed = JSON.parse(await readFile(modelFile, 'utf8').catch(() => 'null'));
        if (parsed && typeof parsed === 'object') {
          predictionModel = parsed;
          predictionModelFile = modelFile;
          break;
        }
      }
    } catch {}
    return {deviceProfile, predictionModel, predictionModelFile};
  }
  async function readWorkspaceMeals(sinceAt, signal) {
    const raw = await readFile(path.join(directory, '../workspace-meals.jsonl'), {encoding: 'utf8', signal}).catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return raw.split('\n').filter(line => line.trim()).map(row => {
      try { return JSON.parse(row); } catch { return null; }
    }).filter(row => row && Date.parse(row.eatenAt) >= sinceAt).sort((a, b) => a.eatenAt.localeCompare(b.eatenAt));
  }
  function workspaceEventsFilePath() {
    const wsId = coordination?.workspaceId;
    const baseDir = coordination?.dir ? path.resolve(coordination.dir, '..') : path.resolve(directory, '../..');
    return wsId ? path.join(baseDir, 'events', `${wsId}.json`) : null;
  }
  function workspaceTherapySkillsPaths() {
    const wsId = coordination?.workspaceId;
    if (!wsId) return null;
    const baseDir = coordination?.dir ? path.resolve(coordination.dir, '..') : path.resolve(directory, '../..');
    const root = path.join(baseDir, 'therapy-skills');
    return {
      wsId,
      root,
      jsonFile: path.join(root, `${wsId}.json`),
      skillDir: id => path.join(root, wsId, id),
    };
  }
  async function readWorkspaceTherapySkills(signal) {
    const paths = workspaceTherapySkillsPaths();
    if (!paths) return [];
    const raw = await readFile(paths.jsonFile, {encoding: 'utf8', signal}).catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  async function readAllWorkspaceCustomEvents(signal) {
    const file = workspaceEventsFilePath();
    if (!file) return [];
    const raw = await readFile(file, {encoding: 'utf8', signal}).catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  async function readWorkspaceCustomEvents(sinceAt, signal) {
    const rows = await readAllWorkspaceCustomEvents(signal);
    return rows.filter(r => Number.isFinite(r?.at) && r.at >= sinceAt).sort((a, b) => a.at - b.at);
  }
  async function readMealBolusReference(now, overview, signal) {
    const tz = config.timeZone || overview?.profile?.timezone || 'Asia/Shanghai';
    if (mealBolusRefCache.data && now - mealBolusRefCache.at < 10 * minute) {
      return mealBolusRefCache.data;
    }
    const lookbackDays = 7;
    const fromMs = now - lookbackDays * 24 * 3_600_000;
    const fromIso = new Date(fromMs).toISOString();
    const meals7d = await readWorkspaceMeals(fromMs, signal).catch(() => []);
    let boluses = [];
    let points = [];
    let nsCarbs = [];

    if (reader) {
      try {
        const refSignal = AbortSignal.any([shutdown, ...(signal ? [signal] : []), AbortSignal.timeout(6_000)]);
        const refReader = new NightscoutReader(ns, (url, opts = {}) => request(url, {...opts, signal: refSignal}));
        const [bolusRows, carbRows, sgvRows] = await Promise.all([
          refReader.request('treatments', {'find[insulin][$gt]': 0.4, 'find[created_at][$gte]': fromIso, count: 600}).catch(() => null),
          refReader.request('treatments', {'find[carbs][$gt]': 0, 'find[created_at][$gte]': fromIso, count: 300}).catch(() => []),
          refReader.request('entries', {'find[date][$gte]': fromMs, count: 2500}).catch(() => []),
        ]);
        if (Array.isArray(bolusRows)) {
          const combined = [...bolusRows, ...(Array.isArray(carbRows) ? carbRows : [])];
          const filtered = filterMixedVirtualPumpTreatments(combined).treatments;
          for (const row of filtered) {
            const rawAt = row?.date ?? row?.created_at ?? row?.dateString ?? row?.mills;
            const at = typeof rawAt === 'number' ? rawAt : Date.parse(rawAt);
            if (!Number.isFinite(at) || at < fromMs || at > now + 5 * minute) continue;
            const ins = Number(row?.insulin);
            if (Number.isFinite(ins) && ins >= 0.5) {
              const isSmb = row.type === 'SMB' || row.isSMB === true;
              boluses.push({
                at,
                insulinU: Math.round(ins * 100) / 100,
                actor: isSmb ? 'loop' : 'unknown',
                ...(row.type ? {type: row.type} : {}),
              });
            }
            const c = Number(row?.carbs);
            if (Number.isFinite(c) && c > 0) {
              nsCarbs.push({at, carbsG: c, ...(typeof row.notes === 'string' && row.notes.trim() ? {food: row.notes.trim().slice(0, 60)} : {})});
            }
          }
        }
        if (Array.isArray(sgvRows)) {
          for (const row of sgvRows) {
            if (row?.type && row.type !== 'sgv') continue;
            const rawAt = row?.date ?? row?.timestamp ?? row?.created_at ?? row?.dateString ?? row?.mills;
            const at = typeof rawAt === 'number' ? rawAt : Date.parse(rawAt);
            const rawVal = Number(row?.sgv);
            if (!Number.isFinite(at) || !Number.isFinite(rawVal) || rawVal <= 0) continue;
            const unit = String(row?.units ?? '').toLowerCase();
            const mmolL = (unit.includes('mmol') || rawVal <= 35) ? rawVal : (rawVal / 18);
            points.push({at, mmolL: Math.round(mmolL * 10) / 10});
          }
        }
      } catch {}
    }

    if (!boluses.length) {
      const simCtx = overview?._simulationContext;
      boluses = simCtx?.insulin ?? overview?.reportedInsulinHistory?.boluses ?? [];
      points = simCtx?.points ?? overview?.glucoseHistory?.samples ?? [];
      nsCarbs = simCtx?.carbs ?? [];
    }

    const combinedMeals = mergeCarbs(nsCarbs, meals7d);
    const ref = buildMealBolusReference({
      boluses,
      points,
      meals: combinedMeals,
      now,
      timeZone: tz,
      lookbackDays,
    });
    mealBolusRefCache = {at: now, data: ref};
    return ref;
  }
  async function readRelaySafetyLimits(signal) {
    if (!config.relay?.baseUrl || !config.relay?.deviceId || !config.relay?.aiKey) return null;
    try {
      const base = config.relay.baseUrl.replace(/\/+$/, '');
      const dev = encodeURIComponent(config.relay.deviceId);
      const response = await fetch(`${base}/api/v1/device/${dev}/config`, {
        headers: {'X-AI-Key': config.relay.aiKey, Accept: 'application/json'},
        redirect: 'error',
        signal: AbortSignal.any([shutdown, ...(signal ? [signal] : []), AbortSignal.timeout(3000)]),
      });
      if (!response.ok) return null;
      const json = await response.json().catch(() => null);
      return json?.data ?? json ?? null;
    } catch {
      return null;
    }
  }
  return {
    tools,
    async mealPhoto(id) {
      const file = path.join(directory, '../workspace-meals.jsonl');
      const raw = await readFile(file, 'utf8');
      const row = raw.split('\n').filter(line => line.trim()).map(line => {
        try { return JSON.parse(line); } catch { return null; }
      }).find(r => r?.id === id);
      if (!row?.photo) throw Error('本工作区没有这条餐照');
      const handle=await open(file+'.photos','r');
      try {
        const buffer=Buffer.alloc(row.photo.bytes);
        if ((await handle.read(buffer,0,buffer.length,row.photo.offset)).bytesRead!==buffer.length) throw Error('餐照不完整');
        return {food:row.food,eatenAt:row.eatenAt,mediaType:row.mediaType??'image/jpeg',buffer};
      } finally {await handle.close();}
    },
    observation: async (observationMinutes = 60, signal = shutdown) => {
      const now = Date.now();
      const mealsLookbackMinutes = observationMinutes >= 720 ? observationMinutes + 180 : Math.max(observationMinutes, 240);
      const [overview, meals, customEvents, ctxFiles] = await Promise.all([
        readWorkspaceDeviceOverview({relay: config.relay, monitoring: config}, {observationMinutes, signal}),
        readWorkspaceMeals(now - mealsLookbackMinutes * 60000, signal),
        readWorkspaceCustomEvents(now - 7 * 24 * 3_600_000, signal),
        loadWorkspaceContextFiles(),
      ]);
      const recentMeals = meals.filter(row => Date.parse(row.eatenAt) >= now - observationMinutes * 60000);
      const {deviceProfile, predictionModel} = ctxFiles;
      if (deviceProfile && typeof deviceProfile === 'object' && Object.keys(deviceProfile).length) {
        lastDeviceProfile = deviceProfile;
      }
      const deviceBehavior = resolveDeviceBehavior({
        deviceProfile,
        equipment: overview.equipment,
        deviceStatus: overview.deviceStatus,
        loopUpload: overview.loopUpload,
        profile: overview.profile,
      });
      const simCtx = overview._simulationContext;
      const obsPoints = simCtx?.points ?? overview.glucoseHistory?.samples ?? [];
      const obsInsulin = simCtx?.insulin ?? overview.reportedInsulinHistory?.boluses ?? [];
      const obsBasal = simCtx?.basal ?? overview.reportedInsulinHistory?.temporaryBasals ?? [];
      const obsCarbs = mergeCarbs(simCtx?.carbs ?? [], meals);
      const obsProfile = overview.profile?.status === 'unavailable' ? null : overview.profile;

      const recentWorkspaceActions = coordination?.dir && coordination?.workspaceId
        ? await readRecentWorkspaceActions(coordination.dir, coordination.workspaceId, now).catch(() => [])
        : [];
      const balanceSheet = reconcileBalanceSheet({
        points: obsPoints,
        insulin: obsInsulin,
        basal: obsBasal,
        carbs: obsCarbs,
        customEvents,
        profile: obsProfile,
        deviceProfile,
        params: predictionModel,
        nowAt: now,
        windowMinutes: 150,
      });
      const patchLifecycle = await syncAndResolvePatchLifecycle({
        baseDir: coordination?.dir ?? null,
        workspaceId: coordination?.workspaceId ?? null,
        pumpIdentity: overview.pumpIdentity ?? null,
        nightscoutSiteChangeAt: overview.nightscoutSiteChangeAt ?? null,
        customEvents,
        pumpFormFactor: deviceBehavior?.pumpFormFactor ?? null,
        now,
      }).catch(() => null);
      const patientInteraction = await coordination?.getPatientInteraction?.().catch(() => null);
      const decisionContext = {
        ...buildDecisionContext(
          {...overview, mealHistory: recentMeals, ...(patchLifecycle ? {patchLifecycle} : {}), ...(patientInteraction ? {_patientInteraction: patientInteraction} : {})},
          now,
          deviceBehavior,
          null,
          null,
          null,
          recentWorkspaceActions,
        ),
        ...(balanceSheet?.available ? {balanceSheet} : {}),
      };
      if (Number.isFinite(decisionContext.isfMmolPerU) && decisionContext.isfMmolPerU > 0) {
        lastObservedIsfMmolPerU = decisionContext.isfMmolPerU;
      }
      if (Number.isFinite(decisionContext.bolusStepU) && decisionContext.bolusStepU > 0) {
        lastObservedBolusStepU = decisionContext.bolusStepU;
      }
      if (Number.isFinite(decisionContext.currentMmolL)) {
        lastObservedBgMmolL = decisionContext.currentMmolL;
      }
      lastObservedSlopeMmolPerHour = Number.isFinite(decisionContext.slopeMmolPerHour) ? decisionContext.slopeMmolPerHour : null;
      lastObservedSensorUnreliable = decisionContext.sensorIntegrity?.reliable === false;
      const cmds = Array.isArray(overview?.recentDeviceCommands?.items)
        ? overview.recentDeviceCommands.items
        : (Array.isArray(overview?.recentDeviceCommands?.commands) ? overview.recentDeviceCommands.commands : []);
      lastRecentCommands = cmds;
      lastPatchLifecycle = patchLifecycle;
      cacheSafetyLimits(overview?.deviceStatus?.data?.safety_limits);
      lastExpiredOpIds = new Set(
        cmds
          .filter(c => c?.operationId && c?.timeoutUnverified !== true && (c?.status === 'failed' || c?.failureReason === 'expired_before_device_pickup' || c?.code === 'expired_before_device_pickup' || /过期|expired/i.test(String(c?.failureDetail ?? c?.reason ?? c?.error ?? ''))))
          .map(c => c.operationId),
      );
      const [workspaceCoordination, allTherapySkills, mealBolusReference] = await Promise.all([
        coordination?.dir && coordination?.workspaceId
          ? readWorkspaceCoordination(coordination.dir, coordination.workspaceId, coordination.agentId, now).catch(() => null)
          : Promise.resolve(null),
        readWorkspaceTherapySkills(signal).catch(() => []),
        readMealBolusReference(now, overview, signal).catch(() => null),
      ]);
      const activeTherapySkills = allTherapySkills
        .filter(s => s && s.enabled !== false)
        .slice(0, 16)
        .map(s => ({
          id: s.id,
          title: s.title,
          category: s.category || 'other',
          trigger: s.trigger || '',
          protocol: String(s.protocol || '').slice(0, 1200),
          updatedAt: s.updatedAt ?? null,
        }));
      const personalTherapySkills = activeTherapySkills.length
        ? {
          count: activeTherapySkills.length,
          note: '以下为该患者在本工作区沉淀的个人疗法（Personal Therapy Skills），涉及对应三餐/食物/运动/时段场景时优先按此执行；患者提出新的固定习惯或调整打法时调用 manage_therapy_skills 保存更新。',
          items: activeTherapySkills,
        }
        : undefined;
      const compactProfile = overview?.profile && typeof overview.profile === 'object'
        ? (({schedule: _schedule, ...rest}) => rest)(overview.profile)
        : overview?.profile;
      const compactDecisionContext = overview?.dataSourceIntegrity && decisionContext?.dataSourceIntegrity
        ? (({dataSourceIntegrity: _dup, ...rest}) => rest)(decisionContext)
        : decisionContext;
      const compactMeals = recentMeals.filter(m => {
        const hasCarbs = Number(m?.carbsG ?? m?.carbs) > 0;
        if (hasCarbs) return true;
        const t = Date.parse(m?.eatenAt || '');
        if (!Number.isFinite(t)) return false;
        const isGenericPhoto = /^(image|photo|img)[\w.-]*$/i.test(String(m?.food || '').trim());
        const pairedWithCarb = recentMeals.some(other => Number(other?.carbsG ?? other?.carbs) > 0 && Math.abs(Date.parse(other?.eatenAt || '') - t) <= 10 * minute);
        return !(isGenericPhoto && (pairedWithCarb || now - t > 30 * minute));
      });
      const compactMealBolusRef = mealBolusReference?.totalMealClusters > 0
        ? {
          lookbackDays: mealBolusReference.lookbackDays,
          currentPeriod: mealBolusReference.currentPeriod,
          currentPeriodLabel: mealBolusReference.currentPeriodLabel,
          totalMealClusters: mealBolusReference.totalMealClusters,
          currentPeriodSummary: mealBolusReference.currentPeriodSummary,
          otherPeriodMedians: Object.fromEntries(
            Object.entries(mealBolusReference.byPeriod ?? {})
              .filter(([period]) => period !== mealBolusReference.currentPeriod)
              .map(([period, s]) => [period, {count: s.count, medianTotalU: s.medianTotalU, minTotalU: s.minTotalU, maxTotalU: s.maxTotalU}]),
          ),
          note: mealBolusReference.note,
        }
        : undefined;
      const compactWorkspaceCoordination = workspaceCoordination
        ? {
          workspaceId: workspaceCoordination.workspaceId,
          ...(workspaceCoordination.sharedGoal ? {sharedGoal: workspaceCoordination.sharedGoal} : {}),
          ...(workspaceCoordination.activeConstraintsAndNotes?.length ? {activeConstraintsAndNotes: workspaceCoordination.activeConstraintsAndNotes} : {}),
          ...(workspaceCoordination.inflightSiblings?.length ? {inflightSiblings: workspaceCoordination.inflightSiblings} : {}),
          ...(workspaceCoordination.recentSiblingActions?.length ? {recentSiblingActions: workspaceCoordination.recentSiblingActions.slice(-6)} : {}),
          recentWorkspaceActions: (workspaceCoordination.recentWorkspaceActions ?? [])
            .filter(a => Number.isFinite(a?.minutesAgo) ? a.minutesAgo <= 180 : true)
            .slice(-6)
            .map(a => ({
              minutesAgo: a.minutesAgo,
              agentName: a.agentName,
              ...(a.isSibling ? {isSibling: true} : {}),
              summary: a.summary,
              status: a.status,
              ...(a.patientOverride ? {patientOverride: true} : {}),
            })),
        }
        : undefined;
      let dailyReviewStats;
      if (observationMinutes >= 720) {
        const actions24h = coordination?.dir && coordination?.workspaceId
          ? await readRecentWorkspaceActions(coordination.dir, coordination.workspaceId, now, 24 * 3_600_000).catch(() => recentWorkspaceActions)
          : recentWorkspaceActions;
        const unitScale = config.glucose?.unit === 'mg/dL' ? 1 / 18 : 1;
        const lowMmolL = config.glucose?.min != null ? Math.round(config.glucose.min * unitScale * 10) / 10 : 4.0;
        const highMmolL = config.glucose?.max != null ? Math.round(config.glucose.max * unitScale * 10) / 10 : 8.0;
        dailyReviewStats = buildDailyReviewStats({
          points: obsPoints,
          boluses: obsInsulin,
          carbs: obsCarbs,
          meals: recentMeals,
          agentActions: actions24h,
          now,
          timeZone: config.timeZone || 'Asia/Shanghai',
          lowMmolL,
          highMmolL,
        });
      }
      const {asOf, ...restOverview} = overview ?? {};
      return {
        asOf,
        decisionContext: compactDecisionContext,
        deviceBehavior,
        ...(compactWorkspaceCoordination ? {workspaceCoordination: compactWorkspaceCoordination} : {}),
        ...(compactMealBolusRef ? {mealBolusReference: compactMealBolusRef} : {}),
        ...(dailyReviewStats ? {dailyReviewStats} : {}),
        ...restOverview,
        profile: compactProfile,
        mealHistory: compactMeals,
        ...(personalTherapySkills ? {personalTherapySkills} : {}),
      };
    },
    reconcileBalance: async (args = {}, signal = shutdown, now = Date.now()) => {
      const action = String(args?.action || 'inspect').trim().toLowerCase();
      if (!['inspect', 'record', 'clear'].includes(action)) {
        throw Object.assign(Error('action 须为 inspect、record 或 clear'), {status: 400});
      }
      const file = workspaceEventsFilePath();
      let allRows = await readAllWorkspaceCustomEvents(signal);
      let recordedEvent = null;
      let clearedCount = 0;

      if (action === 'record') {
        if (!file) throw Object.assign(Error('当前会话未绑定工作区，无法写入平账假说'), {status: 409});
        const kind = String(args?.kind || '').trim().toLowerCase();
        if (!['meal', 'exercise', 'hypo_rescue', 'stress', 'site_change'].includes(kind)) {
          throw Object.assign(Error('平账/事件类型仅支持 meal、exercise、hypo_rescue、stress 或 site_change'), {status: 400});
        }
        const offsetMin = Number.isFinite(Number(args?.offsetMinutes)) ? Math.max(0, Math.min(7200, Number(args.offsetMinutes))) : (kind === 'site_change' ? 0 : 30);
        const at = Number.isFinite(Number(args?.at)) ? Number(args.at) : (typeof args?.installedAtIso === 'string' && Number.isFinite(Date.parse(args.installedAtIso)) ? Date.parse(args.installedAtIso) : (now - offsetMin * minute));
        const confidence = ['low', 'medium', 'high'].includes(String(args?.confidence || '').toLowerCase())
          ? String(args.confidence).toLowerCase()
          : 'medium';
        const reason = String(args?.reason || '').trim().slice(0, 180);
        const label = String(args?.label || '').trim().slice(0, 80);
        const evt = {
          id: randomUUID(),
          kind,
          at: Math.round(at),
          label,
          ...(kind !== 'site_change' ? {inferred: true, confidence} : {inferred: false}),
          ...(reason ? {reason} : {}),
          ...(coordination?.agentName ? {agentName: coordination.agentName} : {}),
          source: kind === 'site_change' ? 'agent_patch_record' : 'agent_reconcile',
          createdAt: new Date(now).toISOString(),
        };
        if (kind === 'site_change') {
          const lt = Number(args?.lifetimeHours);
          if (Number.isFinite(lt) && lt >= 12 && lt <= 240) evt.lifetimeHours = Math.round(lt * 10) / 10;
          if (typeof args?.expiresAtIso === 'string' && Number.isFinite(Date.parse(args.expiresAtIso))) {
            evt.expiresAt = Date.parse(args.expiresAtIso);
          } else if (Number.isFinite(Number(args?.remainingHours)) && Number(args.remainingHours) > 0 && Number(args.remainingHours) <= 240) {
            evt.expiresAt = Math.round(now + Number(args.remainingHours) * 3_600_000);
          }
          if (!evt.label) evt.label = evt.expiresAt ? '贴片/换针周期记录' : '更换贴片/输注部位';
        } else if (kind === 'meal' || kind === 'hypo_rescue') {
          const carbsG = Math.max(5, Math.min(120, Number(args?.carbsG) || (kind === 'hypo_rescue' ? 15 : 20)));
          evt.carbsG = Math.round(carbsG * 10) / 10;
          const absRaw = String(args?.absorptionType || '').trim().toLowerCase();
          evt.absorptionType = kind === 'hypo_rescue' ? 'fast' : (['fast', 'medium', 'slow', 'high_fat'].includes(absRaw) ? absRaw : 'medium');
          if (!evt.label) evt.label = kind === 'hypo_rescue' ? `推断急救糖 ${evt.carbsG}g` : `推断未录碳水 ${evt.carbsG}g`;
        } else {
          const dur = Math.max(15, Math.min(kind === 'exercise' ? 150 : 360, Number(args?.durationMin) || (kind === 'exercise' ? 30 : 180)));
          const intensity = ['light', 'moderate', 'vigorous'].includes(String(args?.intensity || '').toLowerCase())
            ? String(args.intensity).toLowerCase()
            : 'moderate';
          evt.durationMin = Math.round(dur);
          evt.intensity = intensity;
          if (!evt.label) evt.label = kind === 'exercise' ? `推断活动 ${evt.durationMin}分` : '推断应激/基础漂移';
        }
        // Supersede any earlier unconfirmed AI hypothesis of the same kind within ±60m
        allRows = allRows.filter(r => !(r?.inferred && r.kind === evt.kind && Math.abs(r.at - evt.at) <= 60 * minute));
        allRows.push(evt);
        allRows.sort((a, b) => a.at - b.at);
        await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
        await atomicWrite(file, JSON.stringify(allRows.slice(-500)));
        recordedEvent = evt;
        if (kind === 'site_change') {
          lastPatchLifecycle = await syncAndResolvePatchLifecycle({
            baseDir: coordination?.dir ?? null,
            workspaceId: coordination?.workspaceId ?? null,
            customEvents: allRows,
            now,
          }).catch(() => null);
        }
      } else if (action === 'clear' && file) {
        const targetId = typeof args?.eventId === 'string' && args.eventId.trim() ? args.eventId.trim() : null;
        const beforeLen = allRows.length;
        allRows = targetId
          ? allRows.filter(r => !(r?.inferred && r.id === targetId))
          : allRows.filter(r => !(r?.inferred && now - r.at <= 4 * 3_600_000));
        clearedCount = beforeLen - allRows.length;
        if (clearedCount > 0) {
          await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
          await atomicWrite(file, JSON.stringify(allRows));
        }
      }

      const [overview, meals, ctxFiles] = await Promise.all([
        readWorkspaceDeviceOverview({relay: config.relay, monitoring: config}, {now, signal, historyHours: 6}),
        readWorkspaceMeals(now - 6 * 3_600_000, signal),
        loadWorkspaceContextFiles(),
      ]);
      const recentEvents = allRows.filter(r => Number.isFinite(r?.at) && r.at >= now - 24 * 3_600_000);
      const pts = overview.trend?.points ?? [];
      const ins = overview.trend?.insulin ?? [];
      const bas = overview.trend?.basal ?? [];
      const carbs = mergeCarbs(overview.trend?.carbs ?? [], meals);
      const balanceSheet = reconcileBalanceSheet({
        points: pts,
        insulin: ins,
        basal: bas,
        carbs,
        customEvents: recentEvents,
        profile: overview.profile,
        deviceProfile: ctxFiles.deviceProfile,
        params: ctxFiles.predictionModel,
        nowAt: now,
        windowMinutes: Number(args?.windowMinutes) || 150,
      });
      return {
        action,
        ...(recordedEvent ? {recordedEvent} : {}),
        ...(action === 'clear' ? {clearedCount} : {}),
        balanceSheet,
      };
    },
    manageTherapySkills: async (args = {}, signal = shutdown, now = Date.now()) => {
      const paths = workspaceTherapySkillsPaths();
      if (!paths) throw Object.assign(Error('当前会话未绑定工作区，无法管理个人疗法'), {status: 409});
      const action = String(args?.action || 'list').trim().toLowerCase();
      if (!['list', 'save', 'toggle', 'delete'].includes(action)) {
        throw Object.assign(Error('action 须为 list、save、toggle 或 delete'), {status: 400});
      }
      const rows = await readWorkspaceTherapySkills(signal);
      if (action === 'list') {
        return {action: 'list', count: rows.length, skills: rows};
      }
      const validCats = new Set(['meal', 'food', 'basal', 'dosing', 'exercise', 'night', 'special', 'other']);
      const normalizeId = (rawId, title) => {
        const c = String(rawId ?? '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
        if (/^[a-z0-9][a-z0-9-]{1,47}$/.test(c)) return c;
        return `therapy-${createHash('sha1').update(String(title || rawId || now)).digest('hex').slice(0, 8)}`;
      };
      const syncMd = async skill => {
        const dir = paths.skillDir(skill.id);
        await mkdir(dir, {recursive: true, mode: 0o700});
        const md = [
          '---',
          `name: ${skill.id}`,
          `title: ${JSON.stringify(skill.title)}`,
          `category: ${skill.category}`,
          `description: ${JSON.stringify(skill.trigger || skill.title)}`,
          `enabled: ${skill.enabled !== false}`,
          `updatedAt: ${JSON.stringify(skill.updatedAt)}`,
          '---',
          '',
          `# ${skill.title}`,
          '',
          skill.trigger ? `> 适用场景：${skill.trigger}\n` : '',
          skill.protocol,
          '',
        ].join('\n');
        await atomicWrite(path.join(dir, 'SKILL.md'), md);
      };
      const actor = coordination?.agentName || '血糖助手';
      if (action === 'save') {
        const title = String(args?.title ?? '').trim().slice(0, 60);
        const protocol = String(args?.protocol ?? args?.body ?? '').trim().slice(0, 6000);
        const trigger = String(args?.trigger ?? args?.description ?? '').trim().slice(0, 240);
        if (!title) throw Object.assign(Error('保存疗法必须提供 title（疗法名称）'), {status: 400});
        if (!protocol) throw Object.assign(Error('保存疗法必须提供 protocol（具体补针/控糖规则）'), {status: 400});
        const rawCat = String(args?.category ?? 'meal').trim().toLowerCase();
        const category = validCats.has(rawCat) ? rawCat : 'other';
        const reqId = typeof args?.id === 'string' && args.id.trim() ? normalizeId(args.id, title) : null;
        const existing = reqId ? rows.find(r => r.id === reqId) : rows.find(r => r.title === title);
        const id = existing ? existing.id : (reqId || normalizeId('', title));
        const nowIso = new Date(now).toISOString();
        const saved = {
          id,
          title,
          category,
          trigger: trigger || `当涉及「${title}」相关场景时自动参考执行`,
          protocol,
          enabled: args?.enabled !== undefined ? Boolean(args.enabled) : (existing ? existing.enabled !== false : true),
          source: 'agent',
          createdAt: existing?.createdAt || nowIso,
          updatedAt: nowIso,
          updatedBy: actor,
        };
        const nextRows = existing ? rows.map(r => (r.id === id ? saved : r)) : [saved, ...rows].slice(0, 40);
        await mkdir(paths.root, {recursive: true, mode: 0o700});
        await atomicWrite(paths.jsonFile, JSON.stringify(nextRows, null, 2) + '\n');
        await syncMd(saved).catch(() => {});
        return {action: 'save', updated: Boolean(existing), skill: saved, count: nextRows.length};
      }
      const targetId = String(args?.id ?? '').trim();
      const target = rows.find(r => r.id === targetId || (args?.title && r.title === String(args.title).trim()));
      if (!target) throw Object.assign(Error('未找到要操作的个人疗法'), {status: 404});
      if (action === 'toggle') {
        const updated = {...target, enabled: args?.enabled !== false, updatedAt: new Date(now).toISOString(), updatedBy: actor};
        const nextRows = rows.map(r => (r.id === target.id ? updated : r));
        await atomicWrite(paths.jsonFile, JSON.stringify(nextRows, null, 2) + '\n');
        await syncMd(updated).catch(() => {});
        return {action: 'toggle', skill: updated};
      }
      const nextRows = rows.filter(r => r.id !== target.id);
      await atomicWrite(paths.jsonFile, JSON.stringify(nextRows, null, 2) + '\n');
      await rm(paths.skillDir(target.id), {recursive: true, force: true}).catch(() => {});
      return {action: 'delete', removedId: target.id, count: nextRows.length};
    },
    canSubmitDeviceAction,
    getCachedSafetyLimits: () => lastSafetyLimits,
    getCachedDeviceProfile: () => lastDeviceProfile,
    refreshDeviceConfig: async signal => {
      const [ctxFiles, cfg] = await Promise.all([
        loadWorkspaceContextFiles().catch(() => null),
        readRelaySafetyLimits(signal).catch(() => null),
      ]);
      if (ctxFiles?.deviceProfile && typeof ctxFiles.deviceProfile === 'object' && Object.keys(ctxFiles.deviceProfile).length) {
        lastDeviceProfile = ctxFiles.deviceProfile;
      }
      cacheSafetyLimits(cfg?.safety_limits ?? cfg);
      return {deviceProfile: lastDeviceProfile, safetyLimits: lastSafetyLimits};
    },
    submitDeviceAction: virtualWrite || benchWrite ? submitAction : undefined,
    updateSafetyLimits: virtualWrite || benchWrite ? updateSafetyLimits : undefined,
    getDeviceProfile,
    updateDeviceProfile: virtualWrite || benchWrite ? updateDeviceProfile : undefined,
    recordCarbs: recordOnly ? ({carbsG, reason}, execution) => {
      if (carbsG !== 1) throw Error('台架测试记录必须为 1 g');
      return submitAction('aaps_record_carbs', {carbsG, reason}, execution);
    } : undefined,
    close: () => runtime.close(),
    async scan(now, watchGlucoseChange = false) {
      if (reader) return reader.range('entries', now - 60 * minute, now + 1);
      if (!relay || !watchGlucoseChange) return [];
      const glucose = await relayGlucose(relay, (url, options) => relayRequest(url, options), now, 1);
      if (glucose?.timeBasis !== 'sampled' && !Number.isSafeInteger(glucose?.patientClock)) return [];
      return glucose.entries.map(p => ({...p, date:p.date + (glucose.patientClock ?? 0)}));
    },
    operation: async (id) => {
      if (!relay) return undefined;
      const now = Date.now();
      const submittedMs = submittedOperationTimes.get(id);
      const initialSinceIso = Number.isFinite(submittedMs)
        ? new Date(submittedMs).toISOString()
        : new Date(now - 24 * 3_600_000).toISOString();
      let receipt = await relay.readOperationStatus(id, initialSinceIso);
      if (!Number.isFinite(submittedMs) && receipt?.diagnostics?.code === 'audit_incomplete') {
        receipt = await relay.readOperationStatus(id);
      }
      if (Number.isFinite(submittedMs) && receipt?.diagnostics?.code === 'audit_incomplete' && now - submittedMs < 120_000) {
        const ageSec = Math.max(1, Math.round((now - submittedMs) / 1000));
        return {
          ...receipt,
          status: 'pending',
          errorCode: 'awaiting_device_callback',
          summary: `指令刚提交约 ${ageSec} 秒，泵端仍在执行或等待回执（通常需 15–90 秒），尚未形成终态；请勿立即重复下发，建议通过 set_next_wake 等待回执或 5–10 分钟后核对 IOB。`,
          diagnostics: {stage: 'query', code: 'awaiting_device_callback'},
        };
      }
      return receipt;
    },
    deviceOverview: (now = Date.now()) => readWorkspaceDeviceOverview({relay: config.relay, monitoring: config}, {now, signal: shutdown}),
    async latest(now, historyMinutes = 60) {
      const [captured, device] = await Promise.all([
        snapshot({historyMinutes, asOf: new Date(now).toISOString()}), pump(),
      ]);
      const facts = decisionFacts(captured);
      return {facts, device, loop: reportedAapsLoop(captured, now), captured};
    },
    async effect(now, evidence) {
      evidence ??= await this.latest(now);
      return insulinEffectEvidence({pump: evidence.device, profile: evidence.facts?.profile, now});
    },
  };
}
