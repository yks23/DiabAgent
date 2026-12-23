import path from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {appendFile, mkdir, readFile, stat, unlink, writeFile} from 'node:fs/promises';
import {atomicWrite} from './goal-platform.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOCK_TTL_MS = 15_000;
const LOCK_WAIT_MS = 3_500;
const INFLIGHT_TTL_MS = 90_000;
const ACTION_HISTORY_MS = 6 * HOUR;
const ACTIONS_COMPACT_MAX_BYTES = 512 * 1024;
const ACTIONS_RETAIN_MS = 72 * HOUR;
const ACTIONS_MIN_TAIL_ROWS = 100;
const INSULIN_SIBLING_COOLDOWN_MS = 10 * MINUTE;
const TARGET_SIBLING_COOLDOWN_MS = 10 * MINUTE;
const CARBS_SIBLING_COOLDOWN_MS = 5 * MINUTE;

const writeLockContext = new AsyncLocalStorage();
const writeQueues = new Map();
const stateQueues = new Map();

const INSULIN_TOOLS = new Set([
  'aaps_bolus',
  'aaps_extended_bolus',
  'aaps_cancel_extended_bolus',
  'aaps_temp_basal_absolute',
  'aaps_temp_basal_percent',
  'aaps_cancel_temp_basal',
]);

function safeId(value) {
  return String(value || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
}

export function workspaceCoordDir(baseDir, workspaceId) {
  return path.join(baseDir, safeId(workspaceId));
}

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return fallback; return fallback; }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function withDirLock(dir, lockName, holder, fn, {
  ttlMs = LOCK_TTL_MS,
  waitMs = LOCK_WAIT_MS,
  pollMinMs = 80,
  pollJitterMs = 60,
  busyMessage = '同工作区另一助手正在写入设备，请稍后重试',
  busyCode = 'workspace_write_lock_busy',
} = {}) {
  await mkdir(dir, {recursive: true, mode: 0o700});
  const lockFile = path.join(dir, lockName);
  const token = `${holder?.agentId || 'unknown'}:${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2, 8)}`;
  const deadline = Date.now() + waitMs;
  let acquired = false;

  while (!acquired) {
    try {
      await writeFile(lockFile, JSON.stringify({
        token,
        agentId: holder?.agentId ?? null,
        agentName: holder?.agentName ?? null,
        tool: holder?.tool ?? null,
        at: Date.now(),
      }), {flag: 'wx', mode: 0o600});
      acquired = true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const existing = await readJson(lockFile, null);
        const st = await stat(lockFile).catch(() => null);
        const lockAt = Number.isFinite(existing?.at) ? existing.at : (st?.mtimeMs ?? 0);
        if (Date.now() - lockAt > ttlMs) stale = true;
      } catch {
        stale = true;
      }
      if (stale) {
        await unlink(lockFile).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(Error(busyMessage), {code: busyCode, status: 409});
      }
      await sleep(pollMinMs + Math.floor(Math.random() * pollJitterMs));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = await readJson(lockFile, null);
      if (!current || current.token === token) await unlink(lockFile).catch(() => {});
    } catch {}
  }
}

function isWriteLockHeldFor(dir) {
  return writeLockContext.getStore()?.has(dir) ?? false;
}

/**
 * Exclusive atomic file lock across all sibling agent processes in a workspace.
 * Reentrant within the same async call chain and serialized via an in-process FIFO queue.
 * Automatically reclaims stale locks older than LOCK_TTL_MS so a crash never deadlocks.
 */
export async function withWorkspaceWriteLock(baseDir, workspaceId, holder, fn) {
  const dir = workspaceCoordDir(baseDir, workspaceId);
  if (isWriteLockHeldFor(dir)) return fn();
  const prev = writeQueues.get(dir) ?? Promise.resolve();
  const task = prev.catch(() => {}).then(() =>
    withDirLock(dir, 'write.lock', holder, () => {
      const nextHeld = new Set(writeLockContext.getStore() ?? []);
      nextHeld.add(dir);
      return writeLockContext.run(nextHeld, fn);
    }),
  );
  const settled = task.catch(() => {}).finally(() => {
    if (writeQueues.get(dir) === settled) writeQueues.delete(dir);
  });
  writeQueues.set(dir, settled);
  return task;
}

export async function compactWorkspaceActions(baseDir, workspaceId, {
  now = Date.now(),
  maxBytes = ACTIONS_COMPACT_MAX_BYTES,
  retainMs = ACTIONS_RETAIN_MS,
  minTailRows = ACTIONS_MIN_TAIL_ROWS,
} = {}) {
  const dir = workspaceCoordDir(baseDir, workspaceId);
  const file = path.join(dir, 'actions.jsonl');
  return withWorkspaceWriteLock(baseDir, workspaceId, {agentId: 'compaction', tool: 'compact_actions'}, async () => {
    const st = await stat(file).catch(() => null);
    if (!st || st.size <= maxBytes) return {compacted: false, size: st?.size ?? 0};
    const raw = await readFile(file, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    if (!raw) return {compacted: false, size: 0};
    const parsed = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') parsed.push(obj);
      } catch {}
    }
    const cutoff = now - retainMs;
    const tailStart = Math.max(0, parsed.length - minTailRows);
    const kept = parsed.filter((entry, idx) =>
      idx >= tailStart || (Number.isFinite(entry.at) && entry.at >= cutoff && entry.at <= now + 5 * MINUTE),
    );
    const nextContent = kept.length ? kept.map(r => JSON.stringify(r)).join('\n') + '\n' : '';
    await atomicWrite(file, nextContent);
    return {
      compacted: true,
      beforeCount: parsed.length,
      afterCount: kept.length,
      beforeBytes: st.size,
      afterBytes: Buffer.byteLength(nextContent, 'utf8'),
    };
  });
}

export async function recordWorkspaceAction(baseDir, workspaceId, entry) {
  const dir = workspaceCoordDir(baseDir, workspaceId);
  const file = path.join(dir, 'actions.jsonl');
  const row = {
    at: Number.isFinite(entry?.at) ? entry.at : Date.now(),
    agentId: entry?.agentId ?? null,
    agentName: entry?.agentName ?? null,
    source: entry?.source ?? 'agent',
    tool: entry?.tool ?? null,
    parameters: entry?.parameters ?? {},
    reason: typeof entry?.reason === 'string' ? entry.reason.trim().slice(0, 200) : '',
    status: entry?.status ?? 'unknown',
    ...(entry?.operationId ? {operationId: entry.operationId} : {}),
    ...(entry?.patientOverride ? {patientOverride: true} : {}),
    ...(entry?.mealBolus ? {mealBolus: true} : {}),
  };
  return withWorkspaceWriteLock(baseDir, workspaceId, {
    agentId: entry?.agentId ?? 'action',
    agentName: entry?.agentName ?? null,
    tool: entry?.tool ?? 'record_action',
  }, async () => {
    await mkdir(dir, {recursive: true, mode: 0o700});
    await appendFile(file, JSON.stringify(row) + '\n', {mode: 0o600});
    const st = await stat(file).catch(() => null);
    if (st && st.size > ACTIONS_COMPACT_MAX_BYTES) {
      await compactWorkspaceActions(baseDir, workspaceId, {now: Math.max(Date.now(), row.at)}).catch(() => {});
    }
    return row;
  });
}

export async function readRecentWorkspaceActions(baseDir, workspaceId, now = Date.now(), windowMs = ACTION_HISTORY_MS) {
  const file = path.join(workspaceCoordDir(baseDir, workspaceId), 'actions.jsonl');
  let raw = '';
  try { raw = await readFile(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return []; return []; }
  const cutoff = now - windowMs;
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (Number.isFinite(parsed?.at) && parsed.at >= cutoff && parsed.at <= now + 5 * MINUTE) {
        rows.push(parsed);
      }
    } catch {}
  }
  return rows.slice(-40);
}

function formatActionBrief(entry) {
  const p = entry?.parameters ?? {};
  if (entry.tool === 'aaps_bolus') return `大剂量 ${p.insulinU ?? '?'}U`;
  if (entry.tool === 'aaps_extended_bolus') return `方波 ${p.insulinU ?? '?'}U/${p.durationMinutes ?? '?'}分`;
  if (entry.tool === 'aaps_temp_basal_percent') return `临时基础率 ${p.percent ?? '?'}%/${p.durationMinutes ?? '?'}分`;
  if (entry.tool === 'aaps_temp_basal_absolute') return `临时基础率 ${p.rateUph ?? '?'}U/h/${p.durationMinutes ?? '?'}分`;
  if (entry.tool === 'aaps_temp_target') return `临时目标 ${p.preset || `${p.targetMinMmolL ?? ''}–${p.targetMaxMmolL ?? ''}`}`;
  if (entry.tool === 'aaps_record_carbs') return `记录碳水 ${p.carbsG ?? '?'}g`;
  return entry.tool || '设备操作';
}

/**
 * Checks whether a sibling agent in the same workspace just submitted a conflicting device action.
 * Same-agent sequential calls and explicit patient/manual overrides are never blocked.
 */
export function checkSiblingWriteConflict({
  recentActions = [],
  currentAgentId,
  tool,
  parameters = {},
  now = Date.now(),
  patientOverride = false,
}) {
  if (patientOverride || !currentAgentId || !tool) return null;

  const activeStatuses = new Set(['succeeded', 'pending', 'accepted', 'queued', 'unverified']);
  const siblingActions = recentActions
    .filter(a => a && a.agentId && a.agentId !== currentAgentId && activeStatuses.has(a.status))
    .sort((a, b) => b.at - a.at);

  for (const prev of siblingActions) {
    const ageMs = now - prev.at;
    if (ageMs < 0) continue;

    // 1. Insulin delivery cross-agent guard (10 min across bolus / extended / temp basal)
    if (INSULIN_TOOLS.has(tool) && INSULIN_TOOLS.has(prev.tool) && ageMs <= INSULIN_SIBLING_COOLDOWN_MS) {
      const mins = Math.max(1, Math.round(ageMs / MINUTE));
      return {
        status: 'blocked_by_sibling_agent',
        conflictGroup: 'insulin',
        siblingAgentId: prev.agentId,
        siblingAgentName: prev.agentName || prev.agentId,
        siblingTool: prev.tool,
        siblingParameters: prev.parameters,
        siblingAt: prev.at,
        minutesAgo: mins,
        message: `同工作区助手「${prev.agentName || prev.agentId}」在 ${mins} 分钟前已执行 ${formatActionBrief(prev)}（状态：${prev.status}）。为防止双助手重复叠加胰岛素，本次 ${tool} 已自动拦截；请观察该动作效果，若需覆盖须由患者明确下达指令。`,
      };
    }

    // 2. Temp target ping-pong guard (10 min)
    if (tool === 'aaps_temp_target' && prev.tool === 'aaps_temp_target' && ageMs <= TARGET_SIBLING_COOLDOWN_MS) {
      const mins = Math.max(1, Math.round(ageMs / MINUTE));
      return {
        status: 'blocked_by_sibling_agent',
        conflictGroup: 'temp_target',
        siblingAgentId: prev.agentId,
        siblingAgentName: prev.agentName || prev.agentId,
        siblingTool: prev.tool,
        siblingParameters: prev.parameters,
        siblingAt: prev.at,
        minutesAgo: mins,
        message: `同工作区助手「${prev.agentName || prev.agentId}」在 ${mins} 分钟前刚设置了 ${formatActionBrief(prev)}，为避免互相覆盖临时目标已拦截。`,
      };
    }

    // 3. Duplicate carb entry guard (5 min, similar grams ±5g)
    if (tool === 'aaps_record_carbs' && prev.tool === 'aaps_record_carbs' && ageMs <= CARBS_SIBLING_COOLDOWN_MS) {
      const prevG = Number(prev.parameters?.carbsG);
      const nextG = Number(parameters?.carbsG);
      if (Number.isFinite(prevG) && Number.isFinite(nextG) && Math.abs(prevG - nextG) <= 5) {
        const mins = Math.max(1, Math.round(ageMs / MINUTE));
        return {
          status: 'blocked_by_sibling_agent',
          conflictGroup: 'carbs',
          siblingAgentId: prev.agentId,
          siblingAgentName: prev.agentName || prev.agentId,
          siblingTool: prev.tool,
          siblingParameters: prev.parameters,
          siblingAt: prev.at,
          minutesAgo: mins,
          message: `同工作区助手「${prev.agentName || prev.agentId}」在 ${mins} 分钟前已记录相似碳水（${prevG}g），已跳过重复录入。`,
        };
      }
    }
  }
  return null;
}

async function updateState(baseDir, workspaceId, mutator) {
  const dir = workspaceCoordDir(baseDir, workspaceId);
  const prev = stateQueues.get(dir) ?? Promise.resolve();
  const task = prev.catch(() => {}).then(() =>
    withDirLock(dir, 'state.lock', {agentId: 'state', tool: 'updateState'}, async () => {
      const file = path.join(dir, 'state.json');
      const current = await readJson(file, {});
      const next = await mutator(current && typeof current === 'object' ? current : {});
      await atomicWrite(file, JSON.stringify(next, null, 2) + '\n');
      return next;
    }, {
      ttlMs: 10_000,
      waitMs: LOCK_WAIT_MS,
      pollMinMs: 20,
      pollJitterMs: 25,
      busyMessage: '工作区状态锁繁忙，请稍后重试',
      busyCode: 'workspace_state_lock_busy',
    }),
  );
  const settled = task.catch(() => {}).finally(() => {
    if (stateQueues.get(dir) === settled) stateQueues.delete(dir);
  });
  stateQueues.set(dir, settled);
  return task;
}

export async function setWorkspaceSharedGoal(baseDir, workspaceId, goal) {
  return updateState(baseDir, workspaceId, state => ({
    ...state,
    sharedGoal: goal && goal.text ? {
      text: String(goal.text).trim().slice(0, 280),
      setAt: Number.isFinite(goal.setAt) ? goal.setAt : Date.now(),
      setBy: goal.setBy || '用户',
      agentId: goal.agentId ?? null,
      agentName: goal.agentName ?? null,
    } : null,
  }));
}

export async function postWorkspaceNote(baseDir, workspaceId, {
  kind = 'constraint',
  text,
  ttlMinutes = 120,
  agentId = null,
  agentName = null,
}, now = Date.now()) {
  const clean = String(text ?? '').trim().slice(0, 240);
  if (!clean) throw Error('备注内容不能为空');
  const ttl = Math.max(10, Math.min(24 * 60, Number.isFinite(Number(ttlMinutes)) ? Number(ttlMinutes) : 120));
  const note = {
    id: `${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
    kind: ['constraint', 'handoff', 'patient_fact'].includes(kind) ? kind : 'constraint',
    text: clean,
    agentId,
    agentName: agentName || agentId || '助手',
    setAt: now,
    expiresAt: now + ttl * MINUTE,
  };
  await updateState(baseDir, workspaceId, state => {
    const active = (Array.isArray(state.notes) ? state.notes : [])
      .filter(n => Number.isFinite(n?.expiresAt) && n.expiresAt > now)
      .filter(n => n.text !== clean);
    active.push(note);
    return {...state, notes: active.slice(-12)};
  });
  return note;
}

export async function setAgentInflight(baseDir, workspaceId, {agentId, agentName, trigger = 'turn', active = true}, now = Date.now()) {
  if (!agentId) return;
  await updateState(baseDir, workspaceId, state => {
    const map = {...(state.inflight && typeof state.inflight === 'object' ? state.inflight : {})};
    for (const [k, v] of Object.entries(map)) {
      if (!Number.isFinite(v?.expiresAt) || v.expiresAt <= now) delete map[k];
    }
    if (active) {
      map[agentId] = {agentId, agentName: agentName || agentId, trigger, startedAt: now, expiresAt: now + INFLIGHT_TTL_MS};
    } else {
      delete map[agentId];
    }
    return {...state, inflight: map};
  }).catch(() => {});
}

const AUTONOMOUS_BOLUS_WINDOW_MS = 60 * MINUTE;
export const AUTONOMOUS_BOLUS_MAX_BG_DROP_PER_HOUR_MMOL_L = 5.0;
const BOLUS_CAP_TOOLS = new Set(['aaps_bolus', 'aaps_extended_bolus']);
const BOLUS_ACTIVE_STATUSES = new Set(['succeeded', 'pending', 'accepted', 'queued', 'unverified']);

function floorStep(value, step = 0.05) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const s = Number.isFinite(step) && step > 0 ? step : 0.05;
  return Math.round(Math.floor((value + 1e-9) / s) * s * 100) / 100;
}

/**
 * Computes the workspace's rolling 60-minute autonomous bolus budget.
 * Hard clinical ceiling: autonomous agent boluses within any 60-min window may cause
 * at most `maxBgDropPerHourMmolL` (default 5.0 mmol/L) of predicted BG change (`units * ISF`).
 * Patient-instructed (`patientOverride === true`) and manual/quick-action boluses are never counted or capped.
 */
export function evaluateAutonomousBolusBudget({
  recentActions = [],
  isfMmolPerU = null,
  bolusStepU = 0.05,
  now = Date.now(),
  maxBgDropPerHourMmolL = AUTONOMOUS_BOLUS_MAX_BG_DROP_PER_HOUR_MMOL_L,
  expiredOperationIds = null,
} = {}) {
  const safeIsf = Number.isFinite(isfMmolPerU) && isfMmolPerU > 0
    ? Math.max(0.5, Math.min(10.0, Number(isfMmolPerU)))
    : 2.2;
  const isfEstimated = !(Number.isFinite(isfMmolPerU) && isfMmolPerU > 0);
  const cutoff = now - AUTONOMOUS_BOLUS_WINDOW_MS;
  const expiredSet = expiredOperationIds instanceof Set ? expiredOperationIds : new Set(Array.isArray(expiredOperationIds) ? expiredOperationIds : []);

  const counted = [];
  for (const a of Array.isArray(recentActions) ? recentActions : []) {
    if (!a || !BOLUS_CAP_TOOLS.has(a.tool)) continue;
    if (!Number.isFinite(a.at) || a.at < cutoff || a.at > now + 2 * MINUTE) continue;
    if (a.patientOverride === true || a.mealBolus === true || a.source === 'manual' || a.source === 'quick_action') continue;
    if (!BOLUS_ACTIVE_STATUSES.has(a.status)) continue;
    if (a.operationId && expiredSet.has(a.operationId)) continue;
    const u = Number(a.parameters?.insulinU);
    if (!Number.isFinite(u) || u <= 0) continue;
    counted.push({at: a.at, insulinU: u, tool: a.tool, operationId: a.operationId ?? null});
  }
  counted.sort((a, b) => a.at - b.at);

  const usedLast60mU = Math.round(counted.reduce((s, x) => s + x.insulinU, 0) * 100) / 100;
  const usedLast60mMmolL = Math.round(usedLast60mU * safeIsf * 100) / 100;
  const maxUnitsPerHour = floorStep(maxBgDropPerHourMmolL / safeIsf, bolusStepU);
  const remainingBgDropMmolL = Math.round(Math.max(0, maxBgDropPerHourMmolL - usedLast60mMmolL) * 100) / 100;
  const remainingUnits = floorStep(remainingBgDropMmolL / safeIsf, bolusStepU);
  const oldestAt = counted[0]?.at ?? null;
  const oldestExpiresInMinutes = oldestAt != null ? Math.max(1, Math.ceil((oldestAt + AUTONOMOUS_BOLUS_WINDOW_MS - now) / MINUTE)) : 0;

  return {
    appliesTo: 'autonomous_correction_only',
    windowMinutes: 60,
    maxBgDropPerHourMmolL,
    isfMmolPerU: Math.round(safeIsf * 100) / 100,
    isfEstimated,
    maxUnitsPerHour,
    usedLast60mU,
    usedLast60mMmolL,
    remainingUnits,
    remainingBgDropMmolL,
    countedBolusCount: counted.length,
    oldestExpiresInMinutes,
    exhausted: remainingUnits < Math.max(0.05, bolusStepU),
    note: '该 5 mmol/L/h 上限仅约束助手无人值守时的自主纠偏补针；患者发起的餐前大剂量（如发餐照/报碳水让助手估算并注射）及患者明确指令不受此限，请按 personalTherapySkills、mealBolusReference（近7天同餐次历史剂量）与 Profile CR 完整计算。',
  };
}

/**
 * Hard write-gate enforcing the 1-hour autonomous bolus budget (<= 5.0 mmol/L BG change).
 * Explicit patient instructions (`patientOverride`), meal boluses (`isMealBolus`), and manual console actions ALWAYS bypass this gate.
 */
export function checkAutonomousBolusBudget({
  recentActions = [],
  tool,
  requestedInsulinU,
  isfMmolPerU = null,
  bolusStepU = 0.05,
  now = Date.now(),
  patientOverride = false,
  isMealBolus = false,
  manual = false,
  expiredOperationIds = null,
  maxBgDropPerHourMmolL = AUTONOMOUS_BOLUS_MAX_BG_DROP_PER_HOUR_MMOL_L,
} = {}) {
  if (patientOverride || manual || isMealBolus || !BOLUS_CAP_TOOLS.has(tool)) return null;
  const reqU = Number(requestedInsulinU);
  if (!Number.isFinite(reqU) || reqU <= 0) return null;

  const budget = evaluateAutonomousBolusBudget({
    recentActions,
    isfMmolPerU,
    bolusStepU,
    now,
    maxBgDropPerHourMmolL,
    expiredOperationIds,
  });
  const requestedBgDropMmolL = Math.round(reqU * budget.isfMmolPerU * 100) / 100;
  if (budget.usedLast60mMmolL + requestedBgDropMmolL <= budget.maxBgDropPerHourMmolL + 1e-6) {
    return null;
  }

  const waitHint = budget.oldestExpiresInMinutes > 0
    ? `请等待约 ${budget.oldestExpiresInMinutes} 分钟待先前药效显现/窗口释放后再评估`
    : '请拆分保守剂量或先观察';
  const remHint = budget.remainingUnits >= Math.max(0.05, bolusStepU)
    ? `当前 1 小时内最多还可自主补 ${budget.remainingUnits}U（约 ${budget.remainingBgDropMmolL} mmol/L）`
    : '当前 1 小时自主补针额度已用尽（0U）';

  return {
    status: 'blocked_by_auto_bolus_cap',
    blocked: true,
    requestedInsulinU: reqU,
    requestedBgDropMmolL,
    ...budget,
    message: `已拦截：触发自主补针 1 小时上限（最多引起 ${budget.maxBgDropPerHourMmolL} mmol/L 血糖变化，按当前 ISF=${budget.isfMmolPerU} 折合 ${budget.maxUnitsPerHour}U/h）。近 60 分钟已自主补 ${budget.usedLast60mU}U（约 ${budget.usedLast60mMmolL} mmol/L），本次 ${reqU}U（约 ${requestedBgDropMmolL} mmol/L）将超限；${remHint}，${waitHint}。患者明确要求追加时不受此限。`,
  };
}

export async function readWorkspaceCoordination(baseDir, workspaceId, currentAgentId = null, now = Date.now()) {
  const dir = workspaceCoordDir(baseDir, workspaceId);
  const state = await readJson(path.join(dir, 'state.json'), {});
  const actions = await readRecentWorkspaceActions(baseDir, workspaceId, now);
  const notes = (Array.isArray(state?.notes) ? state.notes : [])
    .filter(n => Number.isFinite(n?.expiresAt) && n.expiresAt > now)
    .map(n => ({
      kind: n.kind,
      text: n.text,
      fromAgent: n.agentName || n.agentId,
      isSibling: Boolean(currentAgentId && n.agentId && n.agentId !== currentAgentId),
      minutesAgo: Math.max(0, Math.round((now - n.setAt) / MINUTE)),
      expiresInMinutes: Math.max(1, Math.round((n.expiresAt - now) / MINUTE)),
    }));
  const inflightSiblings = Object.values(state?.inflight ?? {})
    .filter(v => Number.isFinite(v?.expiresAt) && v.expiresAt > now && (!currentAgentId || v.agentId !== currentAgentId))
    .map(v => ({
      agentId: v.agentId,
      agentName: v.agentName,
      trigger: v.trigger,
      runningSeconds: Math.max(0, Math.round((now - v.startedAt) / 1000)),
    }));
  const projectedActions = actions.slice(-15).map(a => ({
    at: a.at,
    minutesAgo: Math.max(0, Math.round((now - a.at) / MINUTE)),
    agentId: a.agentId,
    agentName: a.agentName || a.agentId || (a.source === 'manual' ? '手动操作' : '未知助手'),
    isSibling: Boolean(currentAgentId && a.agentId && a.agentId !== currentAgentId),
    source: a.source,
    tool: a.tool,
    summary: formatActionBrief(a),
    parameters: a.parameters,
    status: a.status,
    ...(a.reason ? {reason: a.reason} : {}),
    ...(a.patientOverride ? {patientOverride: true} : {}),
  }));
  const recentSiblingActions = projectedActions.filter(a => a.isSibling);

  return {
    workspaceId,
    sharedGoal: state?.sharedGoal ?? null,
    activeConstraintsAndNotes: notes,
    inflightSiblings,
    recentSiblingActions,
    recentWorkspaceActions: projectedActions,
  };
}

export function hasHardPatchExpiry({pumpType = '', pumpFormFactor = null} = {}) {
  const pt = String(pumpType || '').toUpperCase();
  if (/EQUIL/.test(pt)) return false; // Equil is a reusable semi-patch pump with no 72h hardware shutoff
  if (/EOPATCH|EOFLOW|OMNIPOD|DASH|EROS|MEDTRUM/.test(pt)) return true;
  if (pumpFormFactor === 'patch') return true;
  return false;
}

export function defaultPatchLifetimeHours({pumpType = '', pumpFormFactor = null} = {}) {
  const pt = String(pumpType || '').toUpperCase();
  if (/EOPATCH|EOFLOW/.test(pt)) return 84; // EOPatch 2 runs 3.5 days (84h)
  if (/OMNIPOD|DASH|EROS/.test(pt)) return 72; // Omnipod 72h (+8h grace)
  if (/MEDTRUM/.test(pt)) return 72;
  if (/EQUIL/.test(pt)) return null; // Reusable pump body; no fixed hardware expiry
  if (pumpFormFactor === 'patch') return 72;
  return 72;
}

/**
 * Tracks physical patch / infusion-set activation and expiry time across:
 * 1) Explicit patient/agent `site_change` events (with optional exact `expiresAt` or `lifetimeHours`)
 * 2) Nightscout `Site Change` / `Insulin Change` treatments
 * 3) Automatic `pumpSerial` first-seen change detection persisted in `patch-state.json`
 */
export async function syncAndResolvePatchLifecycle({
  baseDir = null,
  workspaceId = null,
  pumpIdentity = null,
  nightscoutSiteChangeAt = null,
  customEvents = [],
  pumpFormFactor = null,
  now = Date.now(),
} = {}) {
  const file = baseDir && workspaceId ? path.join(workspaceCoordDir(baseDir, workspaceId), 'patch-state.json') : null;
  let saved = file ? await readJson(file, null) : null;
  let dirty = false;

  const serial = typeof pumpIdentity?.pumpSerial === 'string' && pumpIdentity.pumpSerial.trim() ? pumpIdentity.pumpSerial.trim() : null;
  const pumpType = typeof pumpIdentity?.pumpType === 'string' && pumpIdentity.pumpType.trim() ? pumpIdentity.pumpType.trim() : (saved?.pumpType ?? null);
  const firstSeenInWindow = Number.isFinite(pumpIdentity?.firstAt) ? pumpIdentity.firstAt : null;

  if (serial) {
    if (!saved || saved.pumpSerial !== serial) {
      const serialChanged = Boolean(saved?.pumpSerial && saved.pumpSerial !== serial);
      // Brand new physical patch/pump serial detected!
      saved = {
        pumpSerial: serial,
        pumpType,
        firstSeenAt: serialChanged ? (firstSeenInWindow && firstSeenInWindow >= now - 6 * HOUR ? firstSeenInWindow : now) : (firstSeenInWindow ?? now),
        detectedAt: now,
        serialChangedAt: serialChanged ? now : null,
        lifetimeHours: defaultPatchLifetimeHours({pumpType, pumpFormFactor}),
      };
      dirty = true;
    } else {
      if (firstSeenInWindow && (!Number.isFinite(saved.firstSeenAt) || firstSeenInWindow < saved.firstSeenAt)) {
        saved.firstSeenAt = firstSeenInWindow;
        dirty = true;
      }
      if (pumpType && !saved.pumpType) {
        saved.pumpType = pumpType;
        saved.lifetimeHours = defaultPatchLifetimeHours({pumpType, pumpFormFactor});
        dirty = true;
      }
    }
  }

  // Latest explicit site_change event (from Console "+ 记事件" or Agent tool)
  const siteEvents = (Array.isArray(customEvents) ? customEvents : [])
    .filter(e => e?.kind === 'site_change' && Number.isFinite(e?.at) && e.at <= now + 10 * MINUTE)
    .sort((a, b) => b.at - a.at);
  const latestSiteEvent = siteEvents[0] ?? null;

  // Determine the authoritative installation / expiry anchor
  let installedAt = null;
  let explicitExpiresAt = null;
  let lifetimeHours = defaultPatchLifetimeHours({pumpType, pumpFormFactor});
  let source = null;

  if (latestSiteEvent) {
    installedAt = latestSiteEvent.at;
    if (Number.isFinite(Number(latestSiteEvent.lifetimeHours)) && Number(latestSiteEvent.lifetimeHours) >= 12) {
      lifetimeHours = Math.min(240, Number(latestSiteEvent.lifetimeHours));
    }
    const expRaw = latestSiteEvent.expiresAt != null ? (typeof latestSiteEvent.expiresAt === 'number' ? latestSiteEvent.expiresAt : Date.parse(latestSiteEvent.expiresAt)) : NaN;
    if (Number.isFinite(expRaw) && expRaw > installedAt) {
      explicitExpiresAt = expRaw;
      lifetimeHours = Math.round(((expRaw - installedAt) / HOUR) * 10) / 10;
    }
    source = 'patient_recorded';
  }

  if (Number.isFinite(nightscoutSiteChangeAt) && (!installedAt || nightscoutSiteChangeAt > installedAt)) {
    installedAt = nightscoutSiteChangeAt;
    explicitExpiresAt = null;
    lifetimeHours = defaultPatchLifetimeHours({pumpType, pumpFormFactor});
    source = 'nightscout_site_change';
  }

  // If a newer physical pumpSerial appeared AFTER the last manual site_change, auto-advance to the new patch!
  if (saved?.firstSeenAt && (!installedAt || (saved.detectedAt && saved.detectedAt > installedAt + 30 * MINUTE && saved.firstSeenAt > installedAt))) {
    installedAt = saved.firstSeenAt;
    explicitExpiresAt = null;
    lifetimeHours = saved.lifetimeHours || defaultPatchLifetimeHours({pumpType, pumpFormFactor});
    source = saved.serialChangedAt ? 'pump_serial_changed' : 'pump_serial_first_seen';
  }

  if (dirty && file) {
    await mkdir(path.dirname(file), {recursive: true, mode: 0o700}).catch(() => {});
    await atomicWrite(file, JSON.stringify(saved, null, 2) + '\n').catch(() => {});
  }

  const hardExpiry = hasHardPatchExpiry({pumpType, pumpFormFactor});
  if (!hardExpiry && !explicitExpiresAt) {
    const siteAgeHours = installedAt && source !== 'pump_serial_first_seen' && source !== 'pump_serial_changed'
      ? Math.round(((now - installedAt) / HOUR) * 10) / 10
      : null;
    return {
      pumpType: pumpType ?? null,
      pumpSerial: serial ?? saved?.pumpSerial ?? null,
      hasHardExpiry: false,
      ...(siteAgeHours != null ? {installedAt: new Date(installedAt).toISOString(), ageHours: siteAgeHours} : {}),
      lifetimeHours: null,
      expiresAt: null,
      remainingHours: null,
      status: 'no_hard_expiry',
      source: source ?? 'reusable_pump',
      note: '可重复使用泵体（如 Equil），无固定 72 小时硬件停泵限制，切勿因佩戴时长或序列号不变而锁定纯提醒模式。',
    };
  }

  if (!installedAt) return null;

  const expiresAt = explicitExpiresAt ?? (installedAt + lifetimeHours * HOUR);
  const ageHours = Math.round(((now - installedAt) / HOUR) * 10) / 10;
  const remainingHours = Math.round(((expiresAt - now) / HOUR) * 10) / 10;
  const status = remainingHours <= 0 ? 'expired' : remainingHours <= 6 ? 'expiring_soon' : 'ok';
  const isLowerBoundOnly = source === 'pump_serial_first_seen';

  let warning = null;
  if (status === 'expired') {
    warning = `当前贴片/输注部位已超期约 ${Math.abs(remainingHours).toFixed(1)} 小时（预计寿命 ${lifetimeHours}h，佩戴已 ${ageHours.toFixed(1)}h），泵可能已到期停泵或吸收大幅衰减，请立即提示患者更换新贴片/部位！`;
  } else if (status === 'expiring_soon') {
    warning = `当前贴片/输注部位预计约 ${remainingHours.toFixed(1)} 小时后到期（已佩戴 ${ageHours.toFixed(1)}/${lifetimeHours}h），可提前提醒患者准备更换。`;
  }

  return {
    pumpType: pumpType ?? null,
    pumpSerial: serial ?? saved?.pumpSerial ?? null,
    hasHardExpiry: true,
    installedAt: new Date(installedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    lifetimeHours,
    ageHours,
    remainingHours,
    status,
    source,
    ...(isLowerBoundOnly ? {note: '起始时间按首次观测到该贴片序列号推算（实际佩戴时长可能更长）；若患者告知准确贴片/到期时间请立即调用 reconcile_glucose_balance(kind="site_change") 更新。'} : {}),
    ...(warning ? {warning} : {}),
  };
}

export const PUMP_DELIVERY_TOOLS = new Set([
  'aaps_bolus',
  'aaps_extended_bolus',
  'aaps_cancel_extended_bolus',
  'aaps_temp_basal_absolute',
  'aaps_temp_basal_percent',
  'aaps_cancel_temp_basal',
  'aaps_temp_target',
]);

function isExpiredCommandItem(cmd) {
  return cmd?.failureReason === 'expired_before_device_pickup' ||
    cmd?.code === 'expired_before_device_pickup' ||
    /过期|expired/i.test(String(cmd?.failureDetail ?? cmd?.reason ?? cmd?.error ?? ''));
}

function isPumpDeliveryCommandItem(cmd) {
  const name = String(cmd?.command ?? cmd?.tool ?? cmd?.cmd ?? '').toUpperCase();
  if (name === 'CARBS' || name === 'AAPS_RECORD_CARBS') return false;
  return true;
}

/**
 * Evaluates whether the pump can currently execute autonomous insulin commands,
 * or whether the agent must switch to reminder-only mode ("纯提醒模式") to avoid
 * spamming failed commands on an expired/disconnected/failing pump.
 *
 * Auto-recovery:
 * - Any succeeded pump delivery command newer than prior failures resets the failure streak.
 * - Any newly recorded `site_change` (patient/Nightscout) or new physical `pumpSerial` (`pump_serial_changed`)
 *   resets prior command failures older than the new site/patch installation time.
 */
export function evaluatePumpAvailability({
  pumpStatus = null,
  recentCommands = [],
  patchLifecycle = null,
  now = Date.now(),
  failureWindowMinutes = 180,
} = {}) {
  const ds = pumpStatus?.data && typeof pumpStatus.data === 'object'
    ? pumpStatus.data
    : (pumpStatus && typeof pumpStatus === 'object' ? pumpStatus : {});
  const relayOffline = ds.offline === true || pumpStatus?.connection === 'offline';
  const pumpDisconnected = ds.pump_connected === false;
  const reservoirVal = ds.reservoir != null ? Number(ds.reservoir) : NaN;
  const reservoirEmpty = Number.isFinite(reservoirVal) && reservoirVal <= 0;
  const patchExpired = patchLifecycle?.status === 'expired';

  const installedMs = patchLifecycle?.installedAt != null
    ? (typeof patchLifecycle.installedAt === 'number' ? patchLifecycle.installedAt : Date.parse(patchLifecycle.installedAt))
    : NaN;
  const isFreshSiteReset = ['patient_recorded', 'nightscout_site_change', 'pump_serial_changed'].includes(patchLifecycle?.source);
  const siteResetAt = isFreshSiteReset && Number.isFinite(installedMs) ? installedMs : null;

  const cutoff = now - Math.max(30, failureWindowMinutes) * MINUTE;
  const sorted = (Array.isArray(recentCommands) ? recentCommands : [])
    .filter(c => c && isPumpDeliveryCommandItem(c) && Number.isFinite(c.at) && c.at >= cutoff && c.at <= now + 5 * MINUTE)
    .sort((a, b) => b.at - a.at);

  let consecutivePumpFailures = 0;
  let consecutiveRejected = 0;
  let consecutiveExpired = 0;
  let lastFailureAt = null;
  let lastFailureDetail = null;
  let lastSuccessAt = null;

  for (const cmd of sorted) {
    if (siteResetAt !== null && cmd.at < siteResetAt) break;
    if (cmd.status === 'succeeded') {
      lastSuccessAt = cmd.at;
      break;
    }
    // A single large-bolus 180s relay callback timeout does NOT prove hardware rejection.
    if (cmd.timeoutUnverified === true) continue;
    const expired = isExpiredCommandItem(cmd);
    if (cmd.status === 'failed' || expired) {
      consecutivePumpFailures += 1;
      if (expired) consecutiveExpired += 1;
      else consecutiveRejected += 1;
      if (lastFailureAt === null) {
        lastFailureAt = cmd.at;
        lastFailureDetail = cmd.failureDetail ?? cmd.failureReason ?? null;
      }
    }
  }

  const reasons = [];
  const reasonParts = [];
  if (relayOffline) {
    reasons.push('relay_offline');
    reasonParts.push('中转站/手机离线');
  }
  if (pumpDisconnected) {
    reasons.push('pump_disconnected');
    reasonParts.push('胰岛素泵未连接');
  }
  if (reservoirEmpty) {
    reasons.push('reservoir_empty');
    reasonParts.push('泵储药量已耗尽');
  }
  if (patchExpired) {
    reasons.push('patch_expired');
    const overH = Math.abs(Number(patchLifecycle?.remainingHours ?? 0)).toFixed(1);
    reasonParts.push(`贴片/泵已超期 ${overH} 小时`);
  }
  if (consecutivePumpFailures >= 2) {
    if (consecutiveRejected >= 2) {
      reasons.push('pump_consecutive_rejected');
      reasonParts.push(`泵端连续 ${consecutiveRejected} 次拒绝执行给药指令（疑似贴片到期/空仓或停泵）`);
    } else if (consecutiveExpired >= 2) {
      reasons.push('pump_consecutive_expired');
      reasonParts.push(`连续 ${consecutiveExpired} 条指令未被设备拉取已过期`);
    } else {
      reasons.push('pump_consecutive_failures');
      reasonParts.push(`近段连续 ${consecutivePumpFailures} 次给药指令未成功`);
    }
  }

  const available = reasons.length === 0;
  const reasonText = reasonParts.length ? reasonParts.join('；') : null;
  const advisoryGuidance = available ? null
    : `当前泵不可操作（${reasonText}），已自动切换为【纯提醒模式】：停止向泵下发大剂量/临时基础率/临时目标，请只向患者简短说明当前血糖与建议处理措施（如需换泵/手动注射或补糖），必要时调用 send_user_alarm（问题未解决前勿重复刷告警）。待患者换泵并记录换针、恢复连接或手动成功执行一次指令后自动恢复自主控制。`;

  return {
    available,
    mode: available ? 'normal' : 'advisory_only',
    reasons,
    ...(reasonText ? {reasonText} : {}),
    consecutivePumpFailures,
    consecutiveRejected,
    consecutiveExpired,
    ...(lastFailureAt !== null ? {lastFailureAt: new Date(lastFailureAt).toISOString()} : {}),
    ...(lastFailureDetail ? {lastFailureDetail} : {}),
    ...(lastSuccessAt !== null ? {lastSuccessAt: new Date(lastSuccessAt).toISOString()} : {}),
    ...(advisoryGuidance ? {advisoryGuidance} : {}),
  };
}

/**
 * Hard write-gate: when the pump is unavailable/expired/failing, blocks autonomous
 * pump delivery commands so the agent stops spamming doomed commands and switches
 * to reminder-only mode. Explicit patient instructions (`patientOverride`) and
 * manual console actions (`manual`) always pass through so the patient can immediately
 * act after replacing a patch (and a succeeding command auto-recovers the gate).
 */
export function checkPumpAvailabilityGate({
  tool,
  pumpAvailability = null,
  patientOverride = false,
  manual = false,
} = {}) {
  if (patientOverride || manual || !PUMP_DELIVERY_TOOLS.has(tool)) return null;
  if (!pumpAvailability || pumpAvailability.available !== false) return null;
  const reasonText = pumpAvailability.reasonText || '泵当前不可操作';
  return {
    status: 'blocked_by_pump_unavailable',
    blocked: true,
    mode: 'advisory_only',
    reasons: pumpAvailability.reasons ?? [],
    reasonText,
    consecutivePumpFailures: pumpAvailability.consecutivePumpFailures ?? 0,
    message: `已拦截自动操作：${reasonText}，当前处于纯提醒模式，禁止继续向泵下发给药指令。请改为简短提醒患者当前血糖与建议剂量/处理方式（必要时调 send_user_alarm），不要重复重试给药；待换泵/恢复连接后自动恢复。`,
  };
}

const BOLUS_INFUSION_COLLISION_TOOLS = new Set([
  'aaps_temp_basal_absolute',
  'aaps_temp_basal_percent',
  'aaps_cancel_temp_basal',
  'aaps_extended_bolus',
  'aaps_cancel_extended_bolus',
]);

/**
 * Estimates physical pump infusion duration (BLE handshake + motor delivery) for a bolus.
 * Patch & tubed pumps typically infuse ~1U per 40-60s; firing basal/extended commands
 * immediately after a bolus causes BLE/motor contention and relay timeout failures.
 */
export function estimateBolusInfusionSeconds(insulinU) {
  const u = Number(insulinU);
  if (!Number.isFinite(u) || u <= 0) return 0;
  return Math.min(420, Math.max(45, Math.round(25 + u * 55)));
}

/**
 * Hard anti-collision write-gate: blocks same-turn or rapid follow-up temp basal / extended bolus
 * commands while a recently submitted physical bolus (>= 1.0U) is still infusing.
 * Intentionally applies even on user turns (where `patientOverride` is true) to prevent an Agent
 * from firing `aaps_bolus` + `aaps_temp_basal_*`/`aaps_extended_bolus` 5s apart in the same turn.
 * Manual console clicks (`manual === true`) and `aaps_record_carbs` / `aaps_temp_target` pass through.
 */
export function checkBolusInfusionBusyGate({
  recentActions = [],
  recentCommands = [],
  lastSubmittedBolus = null,
  tool,
  now = Date.now(),
  manual = false,
} = {}) {
  if (manual || !BOLUS_INFUSION_COLLISION_TOOLS.has(tool)) return null;

  const activeCandidates = [];
  const activeStatuses = new Set(['succeeded', 'pending', 'accepted', 'queued', 'unverified']);

  if (lastSubmittedBolus && Number.isFinite(lastSubmittedBolus.at) && Number.isFinite(lastSubmittedBolus.insulinU) && lastSubmittedBolus.insulinU >= 1.0) {
    activeCandidates.push({
      at: lastSubmittedBolus.at,
      insulinU: Number(lastSubmittedBolus.insulinU),
      operationId: lastSubmittedBolus.operationId ?? null,
    });
  }

  for (const a of Array.isArray(recentActions) ? recentActions : []) {
    if (!a || a.tool !== 'aaps_bolus') continue;
    if (!activeStatuses.has(a.status)) continue;
    const u = Number(a.parameters?.insulinU);
    if (!Number.isFinite(a.at) || !Number.isFinite(u) || u < 1.0) continue;
    activeCandidates.push({at: a.at, insulinU: u, operationId: a.operationId ?? null});
  }

  for (const c of Array.isArray(recentCommands) ? recentCommands : []) {
    if (!c || c.command !== 'BOLUS') continue;
    if (c.status === 'failed' && c.timeoutUnverified !== true) continue;
    const u = Number(c.amountU);
    const startAt = Number.isFinite(c.createdAt) ? c.createdAt : c.at;
    if (!Number.isFinite(startAt) || !Number.isFinite(u) || u < 1.0) continue;
    activeCandidates.push({at: startAt, insulinU: u, operationId: c.operationId ?? null});
  }

  let blocking = null;
  for (const cand of activeCandidates) {
    const elapsedSec = (now - cand.at) / 1000;
    if (elapsedSec < -5) continue;
    const infusionSec = estimateBolusInfusionSeconds(cand.insulinU);
    if (elapsedSec < infusionSec) {
      const remainingSec = Math.max(10, Math.round(infusionSec - Math.max(0, elapsedSec)));
      if (!blocking || remainingSec > blocking.estimatedRemainingSeconds) {
        blocking = {
          activeBolusU: Math.round(cand.insulinU * 100) / 100,
          activeBolusAt: new Date(cand.at).toISOString(),
          ...(cand.operationId ? {activeBolusOperationId: cand.operationId} : {}),
          elapsedSeconds: Math.max(0, Math.round(elapsedSec)),
          estimatedInfusionSeconds: infusionSec,
          estimatedRemainingSeconds: remainingSec,
        };
      }
    }
  }

  if (!blocking) return null;
  const totalMin = Math.max(1, Math.ceil(blocking.estimatedInfusionSeconds / 60));
  return {
    status: 'blocked_by_bolus_infusion_busy',
    blocked: true,
    ...blocking,
    message: `已拦截防并发碰撞：刚提交的 ${blocking.activeBolusU}U 大剂量正在物理推注中（预计约 ${totalMin} 分钟，已推注 ${blocking.elapsedSeconds} 秒、剩余约 ${blocking.estimatedRemainingSeconds} 秒）。泵推注大剂量期间蓝牙/电机被占用，严禁同轮立即叠加临时基础率或方波（极易连接超时失败）；请先结束本轮回复并用 set_next_wake 预约 15–20 分钟后复查，待推注完成再按需微调。`,
  };
}

/**
 * Unified, deterministic device-write safety gate pipeline.
 * Runs all write guards in strict priority order:
 *  1. Pump availability circuit breaker (`advisory_only` when expired/offline/repeatedly failing)
 *  2. Bolus infusion busy lock (prevents BLE/motor collision right after >= 1.0U bolus)
 *  3. Cross-agent sibling write conflict cooldown
 *  4. Autonomous 1-hour 5 mmol/L correction bolus budget (exempts meal boluses & patient overrides)
 *
 * Returns `{allowed: true, isMealBolus}` or `{allowed: false, block, isMealBolus, shouldRecordBlocked: boolean}`.
 */
export function checkTempBasalPercentSemantics({
  tool,
  parameters = {},
  reason = '',
  currentMmolL = null,
  slopeMmolPerHour = null,
  patientOverride = false,
  manual = false,
} = {}) {
  if (manual || tool !== 'aaps_temp_basal_percent') return null;
  const pct = Number(parameters?.percent);
  if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) return null;
  const text = String(reason || '');
  const mentionsIncrease = /(加|增|上调|提高|拉高|升|防后升|压高|压住|高糖|高值|increase|raise|boost)/i.test(text);
  const mentionsDecrease = /(降|减|下调|暂停|防低|低糖|收紧低|reduce|lower|decrease|suspend)/i.test(text);
  if (mentionsIncrease && !mentionsDecrease) {
    return {
      status: 'blocked_semantic_mismatch',
      blocked: true,
      requestedPercent: pct,
      suggestedPercent: 100 + pct,
      message: `语义冲突已拦截：aaps_temp_basal_percent 的 percent 是绝对百分比（100%=原基础率），percent=${pct} 实际是【下调 ${100 - pct}%】，而非增加 +${pct}%！若要增加 +${pct}% 基础率，请传 percent: ${100 + pct}。`,
    };
  }
  if (!patientOverride && pct >= 40 && Number.isFinite(currentMmolL) && currentMmolL >= 9.5 &&
      (slopeMmolPerHour == null || slopeMmolPerHour >= -0.3) && !mentionsDecrease) {
    return {
      status: 'blocked_semantic_mismatch',
      blocked: true,
      requestedPercent: pct,
      suggestedPercent: 100 + pct,
      message: `高糖期疑似百分比语义反转已拦截：percent=${pct} 表示将基础率【下调 ${100 - pct}%】（降至原基础率的 ${pct}%），当前血糖 ${currentMmolL} mmol/L 且未明显下行。若你要增加 +${pct}% 基础率，请改传 percent: ${100 + pct}；若确需在高糖期下调基础率至 ${pct}%，请在 reason 中明确写明「下调/减基础率」原因后再提交。`,
    };
  }
  return null;
}

export function evaluateDeviceWriteGuards({
  tool,
  parameters = {},
  reason = '',
  pumpStatus = null,
  recentCommands = [],
  patchLifecycle = null,
  recentActions = [],
  lastSubmittedBolus = null,
  currentAgentId = null,
  isfMmolPerU = null,
  bolusStepU = 0.05,
  currentMmolL = null,
  slopeMmolPerHour = null,
  expiredOperationIds = null,
  patientOverride = false,
  monitorWake = false,
  sensorUnreliable = false,
  manual = false,
  now = Date.now(),
} = {}) {
  const recentCarbLogged = (Array.isArray(recentActions) ? recentActions : []).some(a =>
    a && a.tool === 'aaps_record_carbs' && a.status !== 'failed' && a.status !== 'rejected' &&
    now - a.at >= 0 && now - a.at <= 10 * MINUTE,
  );
  const isMealBolus = (tool === 'aaps_bolus' || tool === 'aaps_extended_bolus') &&
    (recentCarbLogged || (patientOverride && /餐|饭|碳水|meal|carb/i.test(String(reason || ''))));

  // 0. Semantic inversion guard for aaps_temp_basal_percent (e.g. passing 80 intending +80%)
  const semanticBlock = checkTempBasalPercentSemantics({tool, parameters, reason, currentMmolL, slopeMmolPerHour, patientOverride, manual});
  if (semanticBlock) return {allowed: false, block: semanticBlock, isMealBolus, shouldRecordBlocked: false};

  // 0.5. Never fabricate carb logs into AAPS during silent monitor/schedule wakes without patient confirmation
  if (tool === 'aaps_record_carbs' && monitorWake && !patientOverride && !manual) {
    return {
      allowed: false,
      block: {
        blocked: true,
        status: 'blocked_unconfirmed_carbs_on_monitor_wake',
        tool,
        reason: '本轮为后台自动监测唤醒，患者未亲自回报进食或补碳，禁止凭血糖波动推测写入 AAPS 碳水（防污染 COB 或诱发闭环误补针）。若仅为走势归因请用 reconcile_glucose_balance，或待患者确认后再录。',
      },
      isMealBolus,
      shouldRecordBlocked: false,
    };
  }

  // 0.6. Broken/wildly-oscillating CGM sensor guard: block autonomous bolus & basal increases/resumes (allow protective 0% suspend only)
  const isZeroSuspend = (tool === 'aaps_temp_basal_percent' && Number(parameters?.percent) === 0) ||
    (tool === 'aaps_temp_basal_absolute' && Number(parameters?.rateUph) === 0);
  if (sensorUnreliable && !patientOverride && !manual &&
      (tool === 'aaps_bolus' || tool === 'aaps_extended_bolus' ||
        ((tool === 'aaps_temp_basal_percent' || tool === 'aaps_temp_basal_absolute' || tool === 'aaps_cancel_temp_basal') && !isZeroSuspend))) {
    return {
      allowed: false,
      block: {
        blocked: true,
        status: 'blocked_by_sensor_artifact',
        tool,
        message: '已拦截自动操作：CGM 近 45 分钟出现物理异常低值或剧烈矛盾跳变（疑似传感器失效/压迫），严禁依据不可靠读数自主补针或恢复/上调基础率。请提醒患者立即指血复测确认，或待患者明确指令后再执行。',
      },
      isMealBolus,
      shouldRecordBlocked: false,
    };
  }

  // 0.7. Same-agent temp-basal anti-ping-pong & anti-duplicate cooldown (10 min; emergency switch to 0% when BG < 4.5 allowed)
  const TEMP_BASAL_TOOLS = new Set(['aaps_temp_basal_percent', 'aaps_temp_basal_absolute', 'aaps_cancel_temp_basal']);
  if (!patientOverride && !manual && currentAgentId && TEMP_BASAL_TOOLS.has(tool)) {
    const expiredIds = expiredOperationIds instanceof Set ? expiredOperationIds : new Set();
    const activeStatuses = new Set(['succeeded', 'pending', 'accepted', 'queued', 'unverified']);
    const recentOwnTbr = (Array.isArray(recentActions) ? recentActions : [])
      .filter(a => a && a.agentId === currentAgentId && TEMP_BASAL_TOOLS.has(a.tool) &&
        activeStatuses.has(a.status) && !(a.operationId && expiredIds.has(a.operationId)) &&
        Number.isFinite(a.at) && now - a.at >= 0 && now - a.at <= 10 * MINUTE)
      .sort((a, b) => b.at - a.at)[0] ?? null;
    if (recentOwnTbr) {
      const prevWasZeroSuspend = (recentOwnTbr.tool === 'aaps_temp_basal_percent' && Number(recentOwnTbr.parameters?.percent) === 0) ||
        (recentOwnTbr.tool === 'aaps_temp_basal_absolute' && Number(recentOwnTbr.parameters?.rateUph) === 0);
      const emergencySuspendEscape = !prevWasZeroSuspend && isZeroSuspend && Number.isFinite(currentMmolL) && currentMmolL < 4.5;
      if (!emergencySuspendEscape) {
        const minsAgo = Math.max(1, Math.round((now - recentOwnTbr.at) / MINUTE));
        return {
          allowed: false,
          block: {
            blocked: true,
            status: 'blocked_temp_basal_cooldown',
            tool,
            minutesAgo: minsAgo,
            previousTool: recentOwnTbr.tool,
            previousParameters: recentOwnTbr.parameters,
            message: `已拦截临时基础率高频切换/重发：${minsAgo} 分钟前刚下发过 ${formatActionBrief(recentOwnTbr)}（状态：${recentOwnTbr.status}）。为防短时来回拉锯或重复排队，10 分钟内请保持观察并用 set_next_wake 复查，勿频繁改动基础率。`,
          },
          isMealBolus,
          shouldRecordBlocked: false,
        };
      }
    }
  }

  // 0.8. Device safety_limits pre-flight guard: never send a doomed bolus exceeding relay max_single_bolus
  if (!manual && (tool === 'aaps_bolus' || tool === 'aaps_extended_bolus')) {
    const limits = pumpStatus?.data?.safety_limits ?? pumpStatus?.safety_limits ?? null;
    const maxSingle = Number(limits?.max_single_bolus);
    const reqU = Number(parameters?.insulinU);
    if (Number.isFinite(maxSingle) && maxSingle > 0 && Number.isFinite(reqU) && reqU > maxSingle + 1e-6) {
      const remU = Math.round((reqU - maxSingle) * 100) / 100;
      const cooldownMin = Number.isFinite(Number(limits?.bolus_cooldown_minutes)) ? Number(limits.bolus_cooldown_minutes) : 5;
      return {
        allowed: false,
        block: {
          blocked: true,
          status: 'blocked_exceeds_max_single_bolus',
          tool,
          requestedInsulinU: reqU,
          maxSingleBolusU: maxSingle,
          remainingAfterSplitU: remU,
          bolusCooldownMinutes: cooldownMin,
          safetyLimits: limits,
          message: `设备安全上限拦截：当前中转站配置单次最大大剂量 max_single_bolus = ${maxSingle}U（冷却 ${cooldownMin} 分钟），请求 ${reqU}U 超限无法单次提交，请勿重复试探 ${reqU}U。请直接先按上限下发 ${maxSingle}U，等推注完成并过 ${cooldownMin} 分钟冷却后再补剩余 ${remU}U；向患者如实说明是设备单次上限 ${maxSingle}U 需拆单（勿说成怕低血糖）。`,
        },
        isMealBolus,
        shouldRecordBlocked: false,
      };
    }
  }

  // 1. Pump availability circuit breaker
  const pumpAvailability = evaluatePumpAvailability({pumpStatus, recentCommands, patchLifecycle, now});
  const pumpBlock = checkPumpAvailabilityGate({tool, pumpAvailability, patientOverride, manual});
  if (pumpBlock) return {allowed: false, block: pumpBlock, isMealBolus, shouldRecordBlocked: false};

  // 2. Anti-collision physical bolus infusion busy lock
  const busyBlock = checkBolusInfusionBusyGate({recentActions, recentCommands, lastSubmittedBolus, tool, now, manual});
  if (busyBlock) return {allowed: false, block: busyBlock, isMealBolus, shouldRecordBlocked: true};

  // 3. Cross-agent sibling write conflict
  if (currentAgentId) {
    const siblingBlock = checkSiblingWriteConflict({recentActions, currentAgentId, tool, parameters, now, patientOverride});
    if (siblingBlock) return {allowed: false, block: siblingBlock, isMealBolus, shouldRecordBlocked: true};
  }

  // 4. Autonomous 1-hour 5 mmol/L correction cap (exempts meal boluses & patient instructions)
  const budgetBlock = checkAutonomousBolusBudget({
    recentActions,
    tool,
    requestedInsulinU: parameters?.insulinU,
    isfMmolPerU,
    bolusStepU,
    now,
    patientOverride,
    isMealBolus,
    manual,
    expiredOperationIds,
  });
  if (budgetBlock) return {allowed: false, block: budgetBlock, isMealBolus, shouldRecordBlocked: true};

  return {allowed: true, block: null, isMealBolus, shouldRecordBlocked: false};
}

function localTimeParts(ms, timeZone = 'Asia/Shanghai') {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(dtf.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    const hour = Number(parts.hour) % 24;
    const minute = Number(parts.minute) || 0;
    return {
      date: `${parts.month}-${parts.day}`,
      time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      hour,
      minute,
    };
  } catch {
    const d = new Date(ms + 8 * HOUR);
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    return {
      date: `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
      time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      hour,
      minute,
    };
  }
}

function classifyMealPeriod(hour, minute) {
  const hm = hour * 60 + minute;
  if (hm >= 300 && hm < 630) return 'breakfast'; // 05:00-10:29
  if (hm >= 630 && hm < 960) return 'lunch';     // 10:30-15:59
  if (hm >= 960 && hm < 1320) return 'dinner';   // 16:00-21:59
  return 'night';                                 // 22:00-04:59
}

const PERIOD_LABELS_ZH = {
  breakfast: '早餐时段 (05:00–10:30)',
  lunch: '午餐时段 (10:30–16:00)',
  dinner: '晚餐时段 (16:00–22:00)',
  night: '夜间/夜宵时段 (22:00–05:00)',
};

function medianOf(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(val * 100) / 100;
}

/**
 * Builds a compact 5-7 day meal-period historical bolus reference from real physical-pump
 * boluses, CGM points, and recorded meals so the Agent can anchor pre-meal bolus sizing on
 * the patient's actual historical meal doses and 2h post-meal outcomes rather than blindly
 * relying on a single-hour Profile CR jump.
 */
export function buildMealBolusReference({
  boluses = [],
  points = [],
  meals = [],
  now = Date.now(),
  timeZone = 'Asia/Shanghai',
  lookbackDays = 7,
} = {}) {
  const days = Math.max(1, Math.min(14, Number(lookbackDays) || 7));
  const cutoff = now - days * 24 * HOUR;
  const validBoluses = (Array.isArray(boluses) ? boluses : [])
    .filter(b => b && Number.isFinite(b.at) && b.at >= cutoff && b.at <= now + 5 * MINUTE)
    .filter(b => Number.isFinite(b.insulinU) && b.insulinU >= 0.5)
    .filter(b => !((b.actor === 'loop' || b.type === 'SMB' || b.isSMB === true) && b.insulinU < 1.0))
    .sort((a, b) => a.at - b.at);

  const sortedPoints = (Array.isArray(points) ? points : [])
    .filter(p => p && Number.isFinite(p.at) && Number.isFinite(p.mmolL) && p.at >= cutoff - HOUR && p.at <= now + 5 * MINUTE)
    .sort((a, b) => a.at - b.at);

  const normalizedMeals = (Array.isArray(meals) ? meals : [])
    .map(m => {
      const at = Number.isFinite(m?.at) ? m.at : Date.parse(m?.eatenAt || '');
      const carbsG = Number(m?.carbsG ?? m?.carbs ?? 0);
      const food = typeof m?.food === 'string' && m.food.trim() ? m.food.trim() : null;
      return Number.isFinite(at) ? {at, carbsG: Number.isFinite(carbsG) && carbsG > 0 ? carbsG : 0, food} : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.at - b.at);

  // Merge split boluses within 35 min (and max 75 min cluster span) into meal clusters
  const clusters = [];
  for (const b of validBoluses) {
    const prev = clusters.at(-1);
    if (prev && b.at - prev.lastAt <= 35 * MINUTE && b.at - prev.firstAt <= 75 * MINUTE) {
      prev.lastAt = b.at;
      prev.totalU = Math.round((prev.totalU + b.insulinU) * 100) / 100;
      prev.doses.push(Math.round(b.insulinU * 100) / 100);
    } else {
      clusters.push({
        firstAt: b.at,
        lastAt: b.at,
        totalU: Math.round(b.insulinU * 100) / 100,
        doses: [Math.round(b.insulinU * 100) / 100],
      });
    }
  }

  const mealClusters = clusters.filter(c => c.totalU >= 1.5);

  const findClosestPoint = (targetAt, minOffsetMs, maxOffsetMs) => {
    const lo = targetAt + minOffsetMs;
    const hi = targetAt + maxOffsetMs;
    let best = null;
    let bestDist = Infinity;
    for (const p of sortedPoints) {
      if (p.at < lo) continue;
      if (p.at > hi) break;
      const dist = Math.abs(p.at - targetAt);
      if (dist < bestDist) {
        bestDist = dist;
        best = p;
      }
    }
    return best ? Math.round(best.mmolL * 10) / 10 : null;
  };

  const windowStats = (startAt, endAt) => {
    let min = Infinity;
    let max = -Infinity;
    let count = 0;
    for (const p of sortedPoints) {
      if (p.at < startAt) continue;
      if (p.at > endAt) break;
      if (p.mmolL < min) min = p.mmolL;
      if (p.mmolL > max) max = p.mmolL;
      count += 1;
    }
    if (count < 2) return {peak: null, low: null};
    return {
      peak: Math.round(max * 10) / 10,
      low: Math.round(min * 10) / 10,
    };
  };

  const buckets = {breakfast: [], lunch: [], dinner: [], night: []};
  for (const c of mealClusters) {
    const lt = localTimeParts(c.firstAt, timeZone);
    const period = classifyMealPeriod(lt.hour, lt.minute);
    const nearbyMeals = normalizedMeals.filter(m => m.at >= c.firstAt - 35 * MINUTE && m.at <= c.lastAt + 35 * MINUTE);
    const totalCarbsG = Math.round(nearbyMeals.reduce((s, m) => s + m.carbsG, 0));
    const foodNames = [...new Set(nearbyMeals.map(m => m.food).filter(Boolean))].slice(0, 2);
    const preBgMmolL = findClosestPoint(c.firstAt, -20 * MINUTE, 10 * MINUTE);
    // High-BG bolus with no carbs/meal record is a correction shot, not a meal bolus.
    if (totalCarbsG === 0 && !foodNames.length && preBgMmolL !== null && preBgMmolL >= 10.0) {
      continue;
    }
    const {peak: peak2hMmolL, low: min2hMmolL} = windowStats(c.firstAt + 15 * MINUTE, c.firstAt + 150 * MINUTE);
    const bg2hMmolL = findClosestPoint(c.firstAt + 120 * MINUTE, -20 * MINUTE, 25 * MINUTE);
    const effectiveCrGPerU = totalCarbsG > 0 && c.totalU > 0 ? Math.round((totalCarbsG / c.totalU) * 10) / 10 : null;
    const outcome = (peak2hMmolL !== null || min2hMmolL !== null)
      ? (min2hMmolL !== null && min2hMmolL < 4.0) ? 'hypo_overshoot'
        : (peak2hMmolL !== null && peak2hMmolL > 10.0) ? 'underdosed_high'
          : (peak2hMmolL !== null && peak2hMmolL <= 9.5) ? 'well_controlled'
            : 'borderline'
      : null;

    buckets[period].push({
      at: c.firstAt,
      date: lt.date,
      time: lt.time,
      totalU: c.totalU,
      ...(c.doses.length > 1 ? {splitDosesU: c.doses} : {}),
      ...(totalCarbsG > 0 ? {carbsG: totalCarbsG} : {}),
      ...(effectiveCrGPerU !== null ? {effectiveCrGPerU} : {}),
      ...(foodNames.length ? {food: foodNames.join(' + ').slice(0, 60)} : {}),
      ...(preBgMmolL !== null ? {preBgMmolL} : {}),
      ...(peak2hMmolL !== null ? {peak2hMmolL} : {}),
      ...(min2hMmolL !== null ? {min2hMmolL} : {}),
      ...(bg2hMmolL !== null ? {bg2hMmolL} : {}),
      ...(outcome ? {outcome} : {}),
    });
  }

  const nowLocal = localTimeParts(now, timeZone);
  const currentPeriod = classifyMealPeriod(nowLocal.hour, nowLocal.minute);

  const summarizeBucket = (period, limit) => {
    const rows = buckets[period].sort((a, b) => b.at - a.at);
    if (!rows.length) return null;
    const totals = rows.map(r => r.totalU);
    const wellCr = rows.filter(r => r.effectiveCrGPerU != null && r.outcome === 'well_controlled').map(r => r.effectiveCrGPerU);
    const underCr = rows.filter(r => r.effectiveCrGPerU != null && r.outcome === 'underdosed_high');
    const wellControlledCrGPerU = wellCr.length ? medianOf(wellCr) : null;
    const worstUnder = underCr.length ? underCr.slice().sort((a, b) => a.effectiveCrGPerU - b.effectiveCrGPerU)[0] : null;
    const crParts = [];
    if (wellControlledCrGPerU !== null) crParts.push(`压住餐后有效 CR 约 ${wellControlledCrGPerU} g/U`);
    if (worstUnder) crParts.push(`${worstUnder.effectiveCrGPerU} g/U 曾飙至 ${worstUnder.peak2hMmolL}（偏少）`);
    return {
      period,
      label: PERIOD_LABELS_ZH[period],
      count: rows.length,
      medianTotalU: medianOf(totals),
      minTotalU: Math.min(...totals),
      maxTotalU: Math.max(...totals),
      ...(wellControlledCrGPerU !== null ? {wellControlledCrGPerU} : {}),
      ...(crParts.length ? {effectiveCrSummary: crParts.join('；')} : {}),
      recentMeals: rows.slice(0, limit).map(({at: _at, ...rest}) => rest),
    };
  };

  const byPeriod = {};
  for (const period of ['breakfast', 'lunch', 'dinner', 'night']) {
    const summary = summarizeBucket(period, period === currentPeriod ? 4 : 2);
    if (summary) byPeriod[period] = summary;
  }

  const totalMealClusters = Object.values(buckets).reduce((sum, rows) => sum + rows.length, 0);
  return {
    lookbackDays: days,
    timeZone,
    currentPeriod,
    currentPeriodLabel: PERIOD_LABELS_ZH[currentPeriod],
    totalMealClusters,
    currentPeriodSummary: byPeriod[currentPeriod] ?? null,
    byPeriod,
    note: '近 7 天按餐次统计的历史真实大剂量参考（已合并 35 分钟内分段补针并过滤 SMB）。计算餐前剂量时，请优先结合 personalTherapySkills、当前时段历史真实剂量与餐后 2h 峰值/低点，再对照 Profile CR；餐前大剂量不受自主纠偏 5 mmol/L/h 上限截断。',
  };
}

const DAILY_BASAL_SLOTS = [
  {id: '00-03', start: 0, end: 3},
  {id: '03-06', start: 3, end: 6},
  {id: '06-09', start: 6, end: 9},
  {id: '09-12', start: 9, end: 12},
  {id: '12-18', start: 12, end: 18},
  {id: '18-24', start: 18, end: 24},
];

function localHourOf(ts, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {timeZone, hour: '2-digit', hourCycle: 'h23'}).formatToParts(new Date(ts));
    const h = Number(parts.find(p => p.type === 'hour')?.value);
    return Number.isFinite(h) ? h % 24 : new Date(ts).getUTCHours();
  } catch {
    return new Date(ts).getUTCHours();
  }
}

function localClockHM(ts, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(11, 16);
  }
}

function nearestPointBg(pts, targetAt, tolMin = 15) {
  let best = null;
  let bestDiff = tolMin * MINUTE;
  for (const p of pts) {
    const d = Math.abs(p.at - targetAt);
    if (d <= bestDiff) { bestDiff = d; best = p.mmolL; }
  }
  return best != null ? Math.round(best * 10) / 10 : null;
}

/**
 * Deterministically summarize last 24h for daily review:
 * (1) quiet-window basal drift per time slot,
 * (2) dosing adequacy (agent vs manual boluses, repeated corrections, post-meal makeups),
 * (3) per-meal timing (lead time, 0-1h spike, 2-5h late rise, verdict).
 */
export function buildDailyReviewStats({
  points = [],
  boluses = [],
  carbs = [],
  meals = [],
  agentActions = [],
  now = Date.now(),
  timeZone = 'Asia/Shanghai',
  lowMmolL = 4.0,
  highMmolL = 8.0,
} = {}) {
  const r1 = v => Math.round(v * 10) / 10;
  const r2 = v => Math.round(v * 100) / 100;
  const since = now - 24 * 3_600_000;

  const pts = points
    .filter(p => Number.isFinite(p?.at) && Number.isFinite(p?.mmolL) && p.at >= since && p.at <= now && p.mmolL > 1 && p.mmolL < 35)
    .sort((a, b) => a.at - b.at);

  const normBoluses = boluses
    .filter(b => Number.isFinite(b?.at) && b.at >= since - 3 * 3_600_000 && b.at <= now)
    .map(b => {
      const insulinU = Number(b.insulinU ?? b.insulin ?? b.amount ?? 0);
      const isSmb = /\bsmb\b/i.test(String(b.type ?? '')) || b.actor === 'loop';
      const actorRaw = b.actor || b.source || b.origin || 'unknown';
      return {at: b.at, insulinU, type: String(b.type ?? ''), actorRaw, isSmb};
    })
    .filter(b => Number.isFinite(b.insulinU) && b.insulinU >= 0.05)
    .sort((a, b) => a.at - b.at);

  const agentBolusLogs = (Array.isArray(agentActions) ? agentActions : [])
    .filter(a => Number.isFinite(a?.at) && (a.tool === 'aaps_bolus' || a.tool === 'aaps_extended_bolus' || /大剂量|bolus/i.test(String(a.summary ?? ''))));

  const classifyBolus = b => {
    if (b.isSmb) return 'loop';
    if (b.actorRaw === 'agent' || b.actorRaw === 'ai') return 'agent';
    if (b.actorRaw === 'manual' || b.actorRaw === 'user') return 'manual';
    const matchedAgent = agentBolusLogs.some(a => Math.abs(a.at - b.at) <= 10 * MINUTE && (a.status !== 'failed'));
    return matchedAgent ? 'agent' : 'manual';
  };

  const recentBoluses = normBoluses.filter(b => b.at >= since).map(b => ({...b, actor: classifyBolus(b)}));

  // Merge trend carbs & workspace meals, dedup within 15m
  const rawCarbs = [
    ...carbs.map(c => ({
      at: Number(c?.at),
      carbsG: Number(c?.carbsG ?? c?.carbs ?? 0),
      food: String(c?.food ?? c?.label ?? c?.note ?? '').trim(),
    })),
    ...meals.map(m => ({
      at: Number.isFinite(m?.at) ? m.at : Date.parse(m?.eatenAt || ''),
      carbsG: Number(m?.carbsG ?? m?.carbs ?? 0),
      food: String(m?.food ?? '').trim(),
    })),
  ].filter(c => Number.isFinite(c.at) && c.at >= since - 3 * 3_600_000 && c.at <= now && c.carbsG >= 5)
    .sort((a, b) => a.at - b.at);

  const mergedCarbs = [];
  for (const c of rawCarbs) {
    const prev = mergedCarbs.at(-1);
    if (prev && c.at - prev.at <= 15 * MINUTE) {
      if (c.carbsG > prev.carbsG) prev.carbsG = c.carbsG;
      if (!prev.food && c.food) prev.food = c.food;
    } else {
      mergedCarbs.push({...c});
    }
  }

  // 1. Summary stats
  let belowCount = 0;
  let inRangeCount = 0;
  let aboveCount = 0;
  let sum = 0;
  let minBg = Infinity;
  let maxBg = -Infinity;
  let hypoEpisodes = 0;
  let lastHypoAt = -Infinity;
  for (const p of pts) {
    sum += p.mmolL;
    if (p.mmolL < minBg) minBg = p.mmolL;
    if (p.mmolL > maxBg) maxBg = p.mmolL;
    if (p.mmolL < lowMmolL) {
      belowCount++;
      if (p.at - lastHypoAt >= 30 * MINUTE) hypoEpisodes++;
      lastHypoAt = p.at;
    } else if (p.mmolL > highMmolL) {
      aboveCount++;
    } else {
      inRangeCount++;
    }
  }
  const n = pts.length;
  const summary = {
    samples: n,
    targetRange: `${lowMmolL}–${highMmolL}`,
    tirPct: n ? Math.round((inRangeCount / n) * 100) : null,
    belowPct: n ? Math.round((belowCount / n) * 100) : null,
    abovePct: n ? Math.round((aboveCount / n) * 100) : null,
    meanMmolL: n ? r1(sum / n) : null,
    minMmolL: n ? r1(minBg) : null,
    maxMmolL: n ? r1(maxBg) : null,
    hypoEpisodes,
  };

  // 2. Basal drift by time slot (quiet window: no carb >= 5g and no bolus >= 0.3U in [t-3h, t])
  const quietPts = pts.filter(p => {
    const hasCarb = mergedCarbs.some(c => c.carbsG >= 5 && c.at <= p.at && p.at - c.at <= 3 * 3_600_000);
    if (hasCarb) return false;
    const hasBolus = normBoluses.some(b => !b.isSmb && b.insulinU >= 0.3 && b.at <= p.at && p.at - b.at <= 3 * 3_600_000);
    return !hasBolus;
  });

  const basalDriftBySlot = DAILY_BASAL_SLOTS.map(slot => {
    const slotPts = quietPts.filter(p => {
      const h = localHourOf(p.at, timeZone);
      return h >= slot.start && h < slot.end;
    });
    if (slotPts.length < 4) {
      return {slot: slot.id, quietSamples: slotPts.length, assessment: 'insufficient'};
    }
    // Group into contiguous quiet segments (gap <= 25m) and measure span-weighted drift
    const segments = [];
    let cur = [slotPts[0]];
    for (let i = 1; i < slotPts.length; i++) {
      if (slotPts[i].at - slotPts[i - 1].at <= 25 * MINUTE) cur.push(slotPts[i]);
      else { segments.push(cur); cur = [slotPts[i]]; }
    }
    segments.push(cur);
    let totalHours = 0;
    let totalDelta = 0;
    let bestSeg = segments[0];
    for (const seg of segments) {
      const spanHr = (seg.at(-1).at - seg[0].at) / 3_600_000;
      if (seg.length >= 2 && spanHr >= 0.4) {
        totalHours += spanHr;
        totalDelta += seg.at(-1).mmolL - seg[0].mmolL;
      }
      if (seg.length > bestSeg.length) bestSeg = seg;
    }
    if (totalHours < 0.75) {
      return {slot: slot.id, quietSamples: slotPts.length, assessment: 'insufficient'};
    }
    const driftPerHr = r2(totalDelta / totalHours);
    const assessment = driftPerHr >= 0.4 ? 'rise' : driftPerHr <= -0.4 ? 'drop' : 'flat';
    return {
      slot: slot.id,
      quietSamples: slotPts.length,
      quietHours: r1(totalHours),
      startMmolL: r1(bestSeg[0].mmolL),
      endMmolL: r1(bestSeg.at(-1).mmolL),
      netChangeMmolL: r1(totalDelta),
      driftPerHr,
      assessment,
    };
  });

  // 3. Meal outcomes (up to 8 meals >= 10g in last 24h)
  const dayMeals = mergedCarbs.filter(c => c.at >= since && c.carbsG >= 10).slice(-8);
  const mealBolusTimestamps = new Set();
  const mealOutcomes = dayMeals.map(m => {
    const initBoluses = recentBoluses.filter(b => !b.isSmb && b.at >= m.at - 30 * MINUTE && b.at <= m.at + 20 * MINUTE);
    const makeupBoluses = recentBoluses.filter(b => !b.isSmb && b.at > m.at + 20 * MINUTE && b.at <= m.at + 150 * MINUTE);
    for (const b of initBoluses) mealBolusTimestamps.add(b.at);
    const initialBolusU = r2(initBoluses.reduce((s, b) => s + b.insulinU, 0));
    const makeupBolus2hU = r2(makeupBoluses.reduce((s, b) => s + b.insulinU, 0));
    const bolusLeadMin = initBoluses.length ? Math.round((initBoluses[0].at - m.at) / MINUTE) : null;

    const startBg = nearestPointBg(pts, m.at, 15);
    const w0to1 = pts.filter(p => p.at >= m.at && p.at <= m.at + 60 * MINUTE).map(p => p.mmolL);
    const w0to2 = pts.filter(p => p.at >= m.at && p.at <= m.at + 120 * MINUTE).map(p => p.mmolL);
    const w0to3 = pts.filter(p => p.at >= m.at && p.at <= m.at + 180 * MINUTE).map(p => p.mmolL);
    const w1to2 = pts.filter(p => p.at >= m.at + 60 * MINUTE && p.at <= m.at + 120 * MINUTE).map(p => p.mmolL);
    const w2to5 = pts.filter(p => p.at >= m.at + 120 * MINUTE && p.at <= m.at + 300 * MINUTE).map(p => p.mmolL);

    const peak0to1hBg = w0to1.length ? r1(Math.max(...w0to1)) : null;
    const peak0to2hBg = w0to2.length ? r1(Math.max(...w0to2)) : null;
    const min0to3hBg = w0to3.length ? r1(Math.min(...w0to3)) : null;
    const min1to2hBg = w1to2.length ? r1(Math.min(...w1to2)) : null;
    const late2to5hMaxBg = w2to5.length ? r1(Math.max(...w2to5)) : null;
    const lateRiseMmolL = (late2to5hMaxBg != null && min1to2hBg != null) ? r1(late2to5hMaxBg - min1to2hBg) : null;

    let verdict = 'well_controlled';
    if (min0to3hBg != null && min0to3hBg < lowMmolL) verdict = 'hypo_after_meal';
    else if (peak0to1hBg != null && startBg != null && (peak0to1hBg - startBg) >= 3.0 && (bolusLeadMin == null || bolusLeadMin >= -5)) {
      verdict = 'early_spike_need_prebolus';
    } else if (lateRiseMmolL != null && lateRiseMmolL >= 2.0 && late2to5hMaxBg >= highMmolL + 1.0) {
      verdict = 'late_rise_need_tail';
    } else if (makeupBolus2hU >= 0.5 || (peak0to2hBg != null && peak0to2hBg >= highMmolL + 2.0)) {
      verdict = 'underdosed_makeup';
    }

    return {
      time: localClockHM(m.at, timeZone),
      at: m.at,
      food: m.food || `碳水 ${Math.round(m.carbsG)}g`,
      carbsG: Math.round(m.carbsG),
      initialBolusU,
      bolusLeadMin,
      makeupBolus2hU,
      startBg,
      peak0to1hBg,
      peak0to2hBg,
      late2to5hMaxBg,
      lateRiseMmolL,
      verdict,
    };
  });

  // 4. Dosing adequacy
  const nonSmbBoluses = recentBoluses.filter(b => !b.isSmb);
  const agentBoluses = nonSmbBoluses.filter(b => b.actor === 'agent');
  const manualBolusesRaw = nonSmbBoluses.filter(b => b.actor === 'manual');
  const corrBoluses = nonSmbBoluses.filter(b => !mealBolusTimestamps.has(b.at));
  const corrClusters = [];
  for (const b of corrBoluses) {
    const prev = corrClusters.at(-1);
    if (prev && b.at - prev.lastAt <= 90 * MINUTE) {
      prev.count++;
      prev.totalU = r2(prev.totalU + b.insulinU);
      prev.lastAt = b.at;
    } else {
      corrClusters.push({startAt: b.at, lastAt: b.at, count: 1, totalU: b.insulinU});
    }
  }
  const dosingAdequacy = {
    totalBolusCount: nonSmbBoluses.length,
    agentBolusCount: agentBoluses.length,
    agentBolusU: r2(agentBoluses.reduce((s, b) => s + b.insulinU, 0)),
    manualBolusCount: manualBolusesRaw.length,
    manualBolusU: r2(manualBolusesRaw.reduce((s, b) => s + b.insulinU, 0)),
    manualBoluses: manualBolusesRaw.slice(-6).map(b => ({
      time: localClockHM(b.at, timeZone),
      at: b.at,
      insulinU: r2(b.insulinU),
      bgMmolL: nearestPointBg(pts, b.at, 12),
    })),
    correctionClusters: corrClusters.length,
    repeatedCorrectionClusters: corrClusters.filter(c => c.count >= 2).length,
    totalMeals: mealOutcomes.length,
    mealsWithMakeupCount: mealOutcomes.filter(m => m.makeupBolus2hU >= 0.5).length,
  };

  return {
    windowHours: 24,
    timeZone,
    summary,
    basalDriftBySlot,
    dosingAdequacy,
    mealOutcomes,
  };
}
