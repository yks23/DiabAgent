import {openMessageModels} from './dsh-message-model.mjs';
import {checkHighReview, observeHighReview} from './high-glucose-review.mjs';
import {replaySimulation, simulatedObservation} from './simulation-wake.mjs';
import {currentPersona} from './dsh-live-persona.mjs';
import {installClinicalCompaction} from './goal-compaction.mjs';
import path from 'node:path';
import {existsSync, unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {mkdir, realpath} from 'node:fs/promises';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {renderSkillContent} from '@deepseek-ai/dsh-skill';
import {resolveDshHome} from '@deepseek-ai/dsh-home-paths';
import {ScheduleInputError} from '@deepseek-ai/dsh-schedule';
import {atomicWrite} from './goal-platform.mjs';
import {goalToolSpecs} from './goal-tool-specs.mjs';
import {createNextWake, inferConditionType, matchNextWake, nextWakeTime} from './goal-next-wake.mjs';
import {computeTrendForecast} from './trend-forecast.mjs';
import {hasOutstandingNotice, lastSessionCheck, markMonitorDue, monitorAlarm, recordMonitorCheck, restoreMonitor, sampleEvidence} from './monitor-deadline.mjs';
import {recordCgmTriggers} from './goal-wake-triggers.mjs';
import {openGoalData, selectContextualSkillsForTool} from './dsh-goal-data.mjs';
import {configFile, readJson, validateGoalConfig} from './dsh-goal-config.mjs';
import {formatDeviceConfigPromptSection, renderGoalWake} from './dsh-goal-messages.mjs';
import {openDshWorkspaceLink, workspaceSocketName} from './dsh-workspace-link.mjs';
import {createWorkspaceSnapshot, projectWorkspaceConversation, workspaceDayIndex, workspaceDayTurns, workspaceHistoryPage} from './dsh-workspace-view.mjs';
import {emitWorkspaceAlarm, evaluateDeterministicAlarms, listWorkspaceAlarms, readAlarmPolicy} from './goal-alarm-policy.mjs';
import {
  postWorkspaceNote,
  readWorkspaceCoordination,
  setAgentInflight,
  setWorkspaceSharedGoal,
} from './goal-workspace-coordination.mjs';

const EAT_DIRECTIVE_RE = /(?:立即|立刻|马上|现在|尽快|请|先).{0,8}(?:吃|喝|补糖|补快碳|补碳|方糖|果汁|可乐|葡萄糖)/;
const EAT_COND_NEG_RE = /(?:如果|若|一旦|暂不|不用|无需|不要|不必|禁|备好|放好|床头|枕头|跌破|降到.{0,6}再)/;
const hasDirectEatAdvice = text => String(text || '').split(/[。！？；\n]/).some(c => EAT_DIRECTIVE_RE.test(c) && !EAT_COND_NEG_RE.test(c));

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') { try { return JSON.parse(raw); } catch {} }
  return null;
}

export async function readPatientInteraction({session, alarmsDir, workspaceId, lastUserSubmitAt = 0, timeZone = 'Asia/Shanghai', now = Date.now()}) {
  let lastHumanMessageAt = lastUserSubmitAt > 0 ? lastUserSubmitAt : null;
  let lastEatAdviceAt = null;
  const cutoff = now - 90 * 60_000;
  if (typeof session?.eventAt === 'function' && Number.isFinite(session.seq)) {
    for (let i = session.seq - 1, n = 0; i >= 0 && n < 250; i--, n++) {
      const ev = session.eventAt(i), t = ev?.time;
      if (Number.isFinite(t) && t < cutoff && lastHumanMessageAt !== null) break;
      const srcKind = ev?.data?.source?.kind ?? ev?.data?.message?.source?.kind;
      if (ev?.type === 'user/message' && srcKind === 'user' && Number.isFinite(t)) {
        lastHumanMessageAt = lastHumanMessageAt === null ? t : Math.max(lastHumanMessageAt, t);
      } else if (lastEatAdviceAt === null && Number.isFinite(t) && t >= cutoff) {
        if (ev?.type === 'tool/call' && ev.data?.name === 'send_user_alarm' && parseToolArgs(ev.data?.arguments)?.category === 'hypoglycemia') lastEatAdviceAt = t;
        else if (ev?.type === 'assistant/message' && hasDirectEatAdvice((ev.data?.message?.content || []).filter(c => c?.type === 'text').map(c => c.text).join('\n'))) lastEatAdviceAt = t;
      }
    }
  }
  let lastHypoAlarmAt = null, lastHypoAlarmAcked = false;
  if (alarmsDir && workspaceId) {
    const hypo = (await listWorkspaceAlarms(alarmsDir, workspaceId, {limit: 12, now}).catch(() => null))
      ?.recent?.find(a => a?.category === 'hypoglycemia' && Number.isFinite(a.at) && a.at >= cutoff);
    if (hypo) { lastHypoAlarmAt = hypo.at; lastHypoAlarmAcked = Boolean(hypo.ackAt); }
  }
  return {lastHumanMessageAt, lastEatAdviceAt, lastHypoAlarmAt, lastHypoAlarmAcked, timeZone};
}

function blocksText(blocks) {
  return (Array.isArray(blocks) ? blocks : []).filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n');
}

function findInjectedSkillText(agent, skillName) {
  const prefix = `<skill_content name="${skillName}">`;
  const nextStep = agent?.inbox?.nextStep;
  if (Array.isArray(nextStep)) {
    for (let i = nextStep.length - 1; i >= 0; i--) {
      const m = nextStep[i];
      if (m?.source?.kind === 'skill-invocation' && m?.source?.name === skillName) return blocksText(m.content);
    }
  }
  const session = agent?.session;
  if (typeof session?.deriveMessages === 'function') {
    const msgs = session.deriveMessages();
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.source?.kind === 'skill-invocation' && m?.source?.name === skillName) return blocksText(m.content);
      if (m?.role === 'tool') {
        const text = blocksText(m.content);
        if (text.startsWith(prefix)) return text;
      }
    }
    return null;
  }
  if (typeof session?.eventAt !== 'function' || !Number.isFinite(session.seq)) return null;
  for (let i = session.seq - 1; i >= 0; i--) {
    const ev = session.eventAt(i);
    if (ev?.type === 'compaction/end') break;
    const src = ev?.data?.source;
    if (ev?.type === 'user/message' && src?.kind === 'skill-invocation' && src?.name === skillName) return blocksText(ev.data?.content);
  }
  return null;
}

export const name = 'sweet-native-goal';
export const inject = ['agents', 'sessions', 'sessionProjections', 'sessionController', 'workspaceRegistry', 'tools', 'timer', 'schedule', 'compaction'];

const terminal = new Set(['succeeded', 'failed']);

const MIN_SCHEDULE_SECONDS = 900;
const MONITORING_SCHEDULE_MAX_SECONDS = 7200;
const MAX_SCHEDULE_PROMPT_CHARS = 800;
const MONITORING_SCHEDULE_TEXT_RE = /复查|离线|monitor|wake|cgm|血糖监测事件|read_goal_observation|set_next_wake/i;
const LEGACY_MONITORING_SCHEDULE_RE = /离线复查|read_goal_observation|set_next_wake|血糖监测事件/i;

function isTooFrequentCron(expr) {
  if (typeof expr !== 'string') return false;
  const fields = expr.trim().split(/\s+/);
  if (fields.length < 5) return false;
  const minField = fields[0];
  if (minField === '*') return true;
  const stepMatch = /^\*\/(\d+)$/.exec(minField);
  if (stepMatch && Number(stepMatch[1]) < 15) return true;
  if (minField.includes(',') && minField.split(',').length > 4) return true;
  if (/^\d+-\d+$/.test(minField)) {
    const [a, b] = minField.split('-').map(Number);
    if (b - a >= 4) return true;
  }
  return false;
}

function parseLocalAtMs(input) {
  if (!input || typeof input !== 'object') return null;
  const dateM = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(input.date ?? '').trim());
  const timeM = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(String(input.time ?? '').trim());
  const tz = typeof input.time_zone === 'string' ? input.time_zone.trim() : '';
  if (!dateM || !timeM || !tz) return null;
  const targetWall = Date.UTC(+dateM[1], +dateM[2] - 1, +dateM[3], +timeM[1], +timeM[2], +timeM[3]);
  const msPart = timeM[4] ? Number(timeM[4].padEnd(3, '0')) : 0;
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    let ts = targetWall;
    for (let i = 0; i < 2; i++) {
      const parts = Object.fromEntries(dtf.formatToParts(new Date(ts)).map(p => [p.type, p.value]));
      const h = Number(parts.hour) % 24;
      const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, h, +parts.minute, +parts.second);
      ts += targetWall - wall;
    }
    const check = Object.fromEntries(dtf.formatToParts(new Date(ts)).map(p => [p.type, p.value]));
    const checkWall = Date.UTC(+check.year, +check.month - 1, +check.day, Number(check.hour) % 24, +check.minute, +check.second);
    return checkWall === targetWall ? ts + msPart : null;
  } catch {
    return null;
  }
}

function parseAtInputMs(at) {
  if (typeof at === 'string') {
    const ms = Date.parse(at);
    return Number.isFinite(ms) ? ms : null;
  }
  return parseLocalAtMs(at);
}

function guardSchedulePayload(payload, {getOfflineStreak = () => 0, now = Date.now(), title = '', prompt = '', expected = null} = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  const hasExplicitNonRecurringTiming = payload.after_seconds !== undefined || payload.afterSeconds !== undefined ||
    payload.every_seconds !== undefined || payload.everySeconds !== undefined ||
    payload.at !== undefined || payload.cron !== undefined;
  const isDailyOrWeekly = payload.daily !== undefined || payload.weekly !== undefined ||
    payload.kind === 'daily' || payload.kind === 'weekly' ||
    (!payload.kind && !hasExplicitNonRecurringTiming && (expected?.kind === 'daily' || expected?.kind === 'weekly'));

  if (!isDailyOrWeekly) {
    const rawEvery = payload.every_seconds ?? payload.everySeconds ?? (!hasExplicitNonRecurringTiming ? expected?.everySeconds : undefined);
    const everySec = rawEvery !== undefined ? Number(rawEvery) : undefined;
    if (everySec !== undefined && Number.isFinite(everySec) && everySec < MIN_SCHEDULE_SECONDS) {
      throw new ScheduleInputError('frequency_too_high', '周期定时任务最短间隔为 15 分钟（900 秒）；高频短周期或条件复查请使用 set_next_wake。');
    }

    const rawAfter = payload.after_seconds ?? payload.afterSeconds ?? (!hasExplicitNonRecurringTiming ? expected?.afterSeconds : undefined);
    const afterSec = rawAfter !== undefined ? Number(rawAfter) : undefined;
    if (afterSec !== undefined && Number.isFinite(afterSec) && afterSec < MIN_SCHEDULE_SECONDS) {
      throw new ScheduleInputError('invalid_rule', '一次性定时任务最短间隔为 15 分钟（900 秒）；短周期或血糖复查请使用 set_next_wake。');
    }

    const atInput = payload.at !== undefined ? payload.at : (!hasExplicitNonRecurringTiming && expected?.kind === 'at' ? expected.scheduledAt : undefined);
    const atMs = atInput !== undefined ? parseAtInputMs(atInput) : null;
    const atDelaySec = atMs !== null && atMs > now ? (atMs - now) / 1000 : undefined;
    if (atDelaySec !== undefined && atDelaySec < MIN_SCHEDULE_SECONDS) {
      throw new ScheduleInputError('invalid_rule', '定时提醒目标时间距今不足 15 分钟（900 秒）；短周期或血糖复查请使用 set_next_wake。');
    }

    const cronExpr = typeof payload.cron === 'string' ? payload.cron : payload.cron?.expression;
    if (isTooFrequentCron(cronExpr)) {
      throw new ScheduleInputError('frequency_too_high', '周期 cron 最短间隔为 15 分钟；高频短周期或条件复查请使用 set_next_wake。');
    }

    const offlineStreak = Number(getOfflineStreak?.() ?? 0);
    const combinedText = `${payload.title ?? title ?? expected?.title ?? ''}\n${payload.prompt ?? prompt ?? expected?.prompt ?? ''}`;
    const isMonitoring = MONITORING_SCHEDULE_TEXT_RE.test(combinedText);
    const effectiveSec = [afterSec, everySec, atDelaySec].find(v => v !== undefined && Number.isFinite(v) && v >= 0);
    if ((effectiveSec !== undefined && effectiveSec <= MONITORING_SCHEDULE_MAX_SECONDS && (offlineStreak >= 2 || isMonitoring)) ||
        (cronExpr && (offlineStreak >= 2 || isMonitoring))) {
      throw new ScheduleInputError('invalid_rule', '血糖监测与离线复查禁止使用 schedule_create / schedule_update；请改用 set_next_wake（离线期间系统会自动退避，无需登记定时任务）。');
    }
  }

  if (typeof payload.prompt === 'string' && payload.prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
    return {
      ...payload,
      prompt: payload.prompt.slice(0, MAX_SCHEDULE_PROMPT_CHARS - 40) + '…（已自动截断：请保持提醒简短，触发后通过工具读取最新状态与回执）',
    };
  }
  return payload;
}

export function installScheduleGuard(schedule, {getOfflineStreak = () => 0, nowFn = () => Date.now()} = {}) {
  if (!schedule || schedule.__sweetGuardWrapped) return;
  if (typeof schedule.create === 'function') {
    const origCreate = schedule.create.bind(schedule);
    schedule.create = async function(sessionId, request, signal) {
      return origCreate(sessionId, guardSchedulePayload(request, {getOfflineStreak, now: nowFn()}), signal);
    };
  }
  if (typeof schedule.update === 'function') {
    const origUpdate = schedule.update.bind(schedule);
    schedule.update = async function(request, signal) {
      if (request && typeof request === 'object') {
        const now = nowFn();
        const guardedChange = guardSchedulePayload(request.change ?? {}, {
          getOfflineStreak,
          now,
          title: request.title ?? '',
          prompt: request.prompt ?? '',
          expected: request.expected ?? null,
        });
        let nextRequest = request.change ? {...request, change: guardedChange} : request;
        if (typeof nextRequest.prompt === 'string' && nextRequest.prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
          nextRequest = {
            ...nextRequest,
            prompt: nextRequest.prompt.slice(0, MAX_SCHEDULE_PROMPT_CHARS - 40) + '…（已自动截断：请保持提醒简短，触发后通过工具读取最新状态与回执）',
          };
        }
        return origUpdate(nextRequest, signal);
      }
      return origUpdate(request, signal);
    };
  }
  schedule.__sweetGuardWrapped = true;
}

export async function pruneLegacyMonitoringSchedules(schedule, sessionId, signal) {
  if (!schedule || typeof schedule.list !== 'function' || typeof schedule.delete !== 'function') return 0;
  const isLegacyMonitoringTask = task => {
    if (!task || task.kind === 'daily' || task.kind === 'weekly') return false;
    const text = `${task.title ?? ''}\n${task.prompt ?? ''}`;
    if (LEGACY_MONITORING_SCHEDULE_RE.test(text)) return true;
    const everySec = Number(task.everySeconds);
    if (task.kind === 'every' && Number.isFinite(everySec) && everySec < MIN_SCHEDULE_SECONDS) return true;
    const afterSec = Number(task.afterSeconds);
    if (task.kind === 'after' && Number.isFinite(afterSec) && afterSec < MIN_SCHEDULE_SECONDS) return true;
    const intervalSec = Number.isFinite(afterSec) ? afterSec : (Number.isFinite(everySec) ? everySec : NaN);
    return Number.isFinite(intervalSec) && intervalSec <= MONITORING_SCHEDULE_MAX_SECONDS &&
      MONITORING_SCHEDULE_TEXT_RE.test(text);
  };
  let deleted = 0;
  const active = await schedule.list({sessionId});
  for (const task of Array.isArray(active) ? active : []) {
    if (signal?.aborted) break;
    if (isLegacyMonitoringTask(task)) {
      const res = await schedule.delete({sessionId, id: task.id}, signal);
      if (res?.deleted !== false) deleted++;
    }
  }
  if (typeof schedule.catalog === 'function') {
    const all = await schedule.catalog().catch(() => []);
    for (const entry of Array.isArray(all) ? all : []) {
      if (signal?.aborted) break;
      if (entry?.sessionId === sessionId && entry?.status === 'inactive' && isLegacyMonitoringTask(entry)) {
        const res = await schedule.delete({sessionId, id: entry.id}, signal).catch(() => null);
        if (res?.deleted) deleted++;
      }
    }
  }
  return deleted;
}

const hasAudit = receipt => receipt?.data?.source === 'relay_audit_receipt' && terminal.has(receipt.status);

async function configureDaily(schedule, sessionId, config, signal) {
  const title = '血糖监测 · 每日复盘';
  const prompt = '执行每日血糖复盘（先加载 daily-review Skill）：取近 24 小时血糖与治疗记录（含 dailyReviewStats），依次复盘 ① 各时段基础率漂移、② 胰岛素用量是否偏低/频繁补针、③ 今日饮食提前打针与后续跟针规律，更新对应个人疗法活文档并给明日 1 条微调建议。';
  const existing = (await schedule.list({sessionId})).find(task => task.title === title);
  if (!config.dailyReview) {
    if (existing) await schedule.delete({sessionId, id: existing.id}, signal);
    return;
  }
  const wallTime = config.dailyReview.length === 5 ? config.dailyReview + ':00' : config.dailyReview;
  const daily = {time: wallTime + '.000', time_zone: config.timeZone};
  if (!existing) return (await schedule.create(sessionId, {title, prompt, daily}, signal)).id;
  else if (existing.kind !== 'daily' || existing.time !== daily.time || existing.timeZone !== daily.time_zone || existing.prompt !== prompt) {
    const changed = await schedule.update({sessionId, id: existing.id, expected: existing,
      prompt, change: {kind: 'daily', daily}}, signal);
    if (!changed.record) throw Error('Daily review schedule was updated concurrently');
  }
  return existing.id;
}

function delivered(agent, id) {
  return agent.inbox.nextTurn.some(message => message.id === id) ||
    agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === id);
}

function dailyCompactionState(events, scheduleId, today, localDate) {
  let matched = false;
  let compacted = false;
  const closed = new Set();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (localDate.format(event.time) !== today) break;
    if (event.type === 'compaction/end') closed.add(event.data.compactionId);
    if (event.type === 'compaction/summary' && closed.has(event.data.compactionId)) compacted = true;
    if (event.type === 'turn/end') matched = event.data.reason?.kind === 'completed';
    if (event.type === 'turn/start') matched = false;
    if (matched && event.type === 'user/message' && event.data.source?.kind === 'schedule' &&
        event.data.content.some(part => part.type === 'text' && part.text.includes(JSON.stringify(scheduleId)))) {
      return compacted ? 'done' : 'due';
    }
  }
  return null;
}

function sanitizeLosslessJson(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value;
  if (t === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
  if (t === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  if (t !== 'object') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map(item => sanitizeLosslessJson(item, seen));
    seen.delete(value);
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    out[k] = sanitizeLosslessJson(v, seen);
  }
  seen.delete(value);
  return out;
}

function registerTools(ctx, data, sessionId, changeWake, alarmContext, coordinationContext, nowFn = () => Date.now(), getLastObservedCgm = () => null) {
  function deviceExecution(execution) {
    const state = ctx.sessionProjections.stateOf(execution.agent.session, 'turnBoundary');
    return {signal: execution.signal, callId: execution.callId, turn: state?.openTurnStartSeq != null ? state.lastTurn : null};
  }
  const add = (spec, execute) => ctx.tools.register(defineTool({
    name: spec.name, description: spec.description, parameters: spec.parameters,
    output: {schema: {type: 'json'}, render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}]},
    async execute(args, execution) {
      execution.signal.throwIfAborted();
      if (execution.agent.id !== sessionId) throw Error('Tool session mismatch');
      const result = await execute(args, execution);
      return sanitizeLosslessJson(result);
    },
  }));
  for (const spec of data.tools.values()) add(spec, spec.execute.bind(spec));
  if (data.recordCarbs) add({name: 'aaps_record_carbs',
    description: 'Submit an authorized carb record to the configured AAPS device. Read the returned operation ID for execution status.',
    parameters: {carbsG: {type: 'number', required: true}, reason: {type: 'string'}}}, (args, execution) => data.recordCarbs(args, deviceExecution(execution)));
  for (const spec of goalToolSpecs) {
    if (spec.name === 'aaps_get_profile' && data.getDeviceProfile) {
      add(spec, (_args, execution) => data.getDeviceProfile(execution));
      continue;
    }
    if (spec.name === 'aaps_update_safety_limits' && data.canSubmitDeviceAction(spec.name) && data.updateSafetyLimits) {
      add(spec, (args, execution) => data.updateSafetyLimits(args, execution));
      continue;
    }
    if (spec.name === 'aaps_update_profile' && data.canSubmitDeviceAction(spec.name) && data.updateDeviceProfile) {
      add(spec, (args, execution) => data.updateDeviceProfile(args, execution));
      continue;
    }
    if (data.canSubmitDeviceAction(spec.name)) {
      const desc = spec.name === 'aaps_record_carbs'
        ? 'Record carbohydrates in grams directly into the AAPS device (and workspace meal log) whenever the patient mentions eating/drinking food or carbs. Do not ask the patient to enter it manually in the app—estimate reasonable grams if only a food name is given, submit immediately, and check status.'
        : 'Submit this authorized device action immediately when explicitly instructed by the patient/user, or when indicated by the active Profile and decisionContext. If decisionContext.pumpAvailability.available is false (pump expired, disconnected, offline, or repeatedly rejecting commands) during an autonomous wake, DO NOT call this pump write tool—switch to reminder-only mode and briefly alert the patient instead. Explicit patient instructions always override.';
      add({...spec, description: desc,
        ...(spec.name === 'aaps_bolus' && {parameters:{...spec.parameters, insulinU:{...spec.parameters.insulinU,
          description:'Bolus dose in U directly instructed by the patient/user, or computed from the patient Profile and decisionContext. Must NOT exceed decisionContext.deviceSafetyLimits.maxSingleBolusU (safeBolusHeadroomU); if a needed/requested dose exceeds that cap, split directly into maxSingleBolusU first and schedule the remainder after bolusCooldownMinutes instead of trial-and-error.'}}}),
        ...((spec.name === 'aaps_temp_basal_percent' || spec.name === 'aaps_temp_basal_absolute') && {parameters:{...spec.parameters,
          ...(spec.name === 'aaps_temp_basal_percent' && {percent:{...spec.parameters.percent,
            description:'ABSOLUTE percentage of scheduled basal (NOT an increment!): 100 = normal (no change), 0 = suspend, 80 = REDUCE by 20%, 150 = INCREASE by +50%, 180 = INCREASE by +80%. Never pass 80 when intending +80%!'}}),
          ...(spec.parameters.durationMinutes && {durationMinutes:{...spec.parameters.durationMinutes,
            description:'Duration in minutes; multiple of 30 (30, 60, 90, ...). Non-multiples are auto-rounded to the nearest 30m for pump compatibility.'}})}}),
        ...(spec.name === 'aaps_record_carbs' && {parameters:{...spec.parameters,
          carbsG:{...spec.parameters.carbsG, description:'Carbohydrate grams reported by the patient or reasonably estimated from the described food/drink (>0).'},
          food:{type:'string', description:'Optional short food/drink name reported by the patient (e.g. 杨枝甘露 / 牛肉火锅), mirrored to workspace meal history.'},
          absorptionType:{type:'string', enum:['fast','medium','slow','high_fat'], description:'Inferred glycemic absorption speed (never ask user; infer from food): fast=sugary drinks/juice/candy/porridge (peak 25–45m), medium=rice/noodles/bread OR mixed meal dominated by a full bowl of white rice/noodles (peak 55–95m—do NOT tag rice-dominated meals as pure high_fat), slow=whole grain/veggies/yogurt (peak 80–125m), high_fat=primarily oily/fatty low-to-moderate carb dishes like hotpot/pizza/fried/BBQ/cheese without a large plain-rice load.'},
          fatG:{type:'number', description:'Optional estimated fat grams (0–150) actually eaten by THIS ONE patient (for shared table dishes/hotpot/grilled fish, estimate ONLY the patient individual share, typically 10–25g, NOT the entire shared dish).'},
          proteinG:{type:'number', description:'Optional estimated protein grams (0–200) actually eaten by THIS ONE patient (individual share only, not the whole shared platter).'}}})},
        (args, execution) => {
          const isTbr = spec.name === 'aaps_temp_basal_percent' || spec.name === 'aaps_temp_basal_absolute';
          const normalizedArgs = isTbr && Number.isFinite(Number(args?.durationMinutes))
            ? {...args, durationMinutes: Math.max(30, Math.min(720, Math.round(Number(args.durationMinutes) / 30) * 30))}
            : args;
          return data.submitDeviceAction(spec.name, normalizedArgs, deviceExecution(execution));
        });
    }
    if (spec.name === 'set_next_wake') add(spec, changeWake);
    if (spec.name === 'compute_insulin_effect') add(spec, () => data.effect(Date.now()));
    if (spec.name === 'aaps_get_operation_status') add(spec, async ({operationId}) => {
      const receipt = await data.operation(operationId);
      // Omit absent optional receipt fields at DSH's JSON output boundary.
      if (!receipt) return {status: 'unavailable', reason: 'AAPS relay is not configured'};
      const verified = hasAudit(receipt);
      const awaiting = !verified && receipt.status === 'pending' && receipt.diagnostics?.code === 'awaiting_device_callback';
      const summary = verified ? (receipt.status === 'succeeded' ? '设备审计确认指令执行成功。' : '设备审计确认指令执行失败。') : receipt.summary;
      return JSON.parse(JSON.stringify({...receipt, summary, status: verified ? receipt.status : (awaiting ? 'pending' : 'unverified')}));
    });
  }
  ctx.tools.register(defineTool({name:'read_workspace_meal_photo',
    description:'Read a confirmed meal photo by the id from mealHistory in this workspace.',
    parameters:{id:{type:'string',description:'Meal record id'}},
    output:{schema:{type:'json'},render:(_args,value)=>[
      {type:'text',text:JSON.stringify({food:value.food,eatenAt:value.eatenAt})},
      ...(value.attachment?[{type:'image',attachment:value.attachment}]:[])]},
    async execute({id},execution){
      execution.signal.throwIfAborted();
      if(execution.agent.id!==sessionId)throw Error('Tool session mismatch');
      const {food,eatenAt,buffer,mediaType}=await data.mealPhoto(id);
      const attachments=ctx.get('attachments');
      const route=execution.agent.session.requestHeader()?.config ?? {};
      const provider=route.provider ?? execution.agent.options.provider;
      const model=route.model ?? execution.agent.options.model;
      const llm=ctx.get('llm');
      const info=attachments && provider && model && llm ? await llm.resolveModelInfo(provider,model,execution.signal) : null;
      const attachment=info?.inputModalities?.includes('image') && attachments.imageLimits.mediaTypes.includes(mediaType)
        ? await attachments.saveImage({data:buffer,mediaType,name:food}) : null;
      return {food,eatenAt,attachment};
    }
  }));
  if (alarmContext) {
    add({
      name: 'send_user_alarm',
      description: 'Send an immediate user-facing alarm/alert (web console banner, alarm sound, browser notification, and configured webhook). Use ONLY when the user needs prompt attention: hypoglycemia or rapid drop, persistent severe hyperglycemia unresponsive to correction, suspected infusion failure, device offline during out-of-range glucose, or expired/failed pump commands. Do NOT use for routine in-range checks.',
      parameters: {
        severity: {type: 'string', enum: ['notice', 'high', 'critical'], description: 'notice: gentle reminder; high: audible alert banner; critical: urgent repeating alarm (e.g. severe hypo <3.0 or urgent action).', required: true},
        category: {type: 'string', enum: ['hypoglycemia', 'hyperglycemia', 'device_offline', 'command_failed', 'infusion_check', 'other'], required: true},
        title: {type: 'string', description: 'Short headline (<=40 chars), e.g. 低血糖预警 3.6 mmol/L', required: true},
        message: {type: 'string', description: 'Concise factual alert (<=160 chars).', required: true},
        actionRequired: {type: 'string', description: 'Immediate concrete action for the patient, e.g. 立即喝半杯约 120ml 含糖果汁，15 分钟后复测。'},
      },
    }, async args => {
      const nowMs = nowFn();
      const observedCgm = getLastObservedCgm?.() ?? null;
      const freshCgm = observedCgm && Number.isFinite(observedCgm.value) &&
        Date.parse(observedCgm.at) <= nowMs && nowMs - Date.parse(observedCgm.at) <= 20 * 60_000;
      return emitWorkspaceAlarm(alarmContext.alarmsDir, alarmContext.workspaceId, {
        ...args,
        source: 'agent',
        agentId: alarmContext.agentId,
        agentName: alarmContext.agentName,
      }, {
        now: nowMs,
        context: freshCgm ? {sampleFresh: true, currentBgMmolL: Math.round((observedCgm.value / 18) * 10) / 10} : null,
      });
    });
  }
  if (coordinationContext) {
    add({
      name: 'post_workspace_note',
      description: 'Share a temporary constraint, patient fact, or handoff note onto the shared workspace blackboard so all sibling agents in the same workspace immediately see and respect it (e.g., upcoming exercise "do not bolus for 90 min", site changed, fasting). Auto-expires after ttlMinutes.',
      parameters: {
        kind: {type: 'string', enum: ['constraint', 'patient_fact', 'handoff'], description: 'constraint: treatment guardrail (e.g. no bolus before exercise); patient_fact: key context (e.g. changed infusion site); handoff: brief status for sibling agents.'},
        text: {type: 'string', description: 'Concise Chinese note (<=200 chars), e.g. 患者18:30踢球，未来2小时禁止自动追加校正大剂量。', required: true},
        ttlMinutes: {type: 'integer', description: 'Expiry duration in minutes (10–1440, default 120).'},
      },
    }, async args => postWorkspaceNote(coordinationContext.dir, coordinationContext.workspaceId, {
      ...args,
      agentId: coordinationContext.agentId,
      agentName: coordinationContext.agentName,
    }));
  }
  add({name: 'read_goal_observation',
    description: 'Read glucose history, pump/loop telemetry, deviceBehavior, deterministic decisionContext (including denoised dropAssessment with 15-minute simple linear projection, absorptionGuard, profileCorrectionEstimateU, autonomousBolusBudget, pumpAvailability, and patchLifecycle; no long-range >20m forecasts), mealBolusReference (last 7 days historical meal boluses grouped by breakfast/lunch/dinner/night with 2h post-meal peaks & lows—ALWAYS reference before calculating meal boluses), dailyReviewStats (returned when historyMinutes>=720: 24h summary, quiet-window basalDriftBySlot, dosingAdequacy, and per-meal mealOutcomes), personalTherapySkills (this workspace patient personal meal/dosing/basal SOPs to follow), workspaceCoordination (sibling agent actions, shared goal, active constraints, and in-flight peers), recentDeviceCommands (180s callback timeouts reconciled against Nightscout), and workspace mealHistory. Nightscout boluses/temp basals without an Agent command ID are normal patient/device manual operations—use them as context without interrogating the patient.',
    parameters: {historyMinutes: {type: 'integer', description: 'History window, 60–1440 minutes; default 60.'}}},
    ({historyMinutes}, execution) => {
      const clamped = historyMinutes == null ? undefined : Math.max(60, Math.min(1440, Math.round(Number(historyMinutes) || 60)));
      return data.observation(clamped, execution.signal);
    });
  add({name: 'reconcile_glucose_balance',
    description: 'Glucose Balance-Sheet Reconciliation & Patch/Site Lifecycle tool (血糖历史平账与贴片到期记录，不操作泵). Use for TWO cases: (1) When decisionContext.balanceSheet shows an unexplained past 2.5h gap (|residualMmolL| >= 1.0 mmol/L), record a retrospective AI-inferred event (meal/exercise/hypo_rescue/stress); (2) Whenever the patient mentions replacing a patch/infusion set or mentions when their patch pump expires (kind="site_change" with installedAtIso / offsetMinutes / lifetimeHours / remainingHours / expiresAtIso), record it immediately so future wakes track patch expiry accurately!',
    parameters: {
      action: {type: 'string', enum: ['inspect', 'record', 'clear'], description: 'inspect: check current 2.5h balance sheet & gap; record: save an AI-inferred reconciliation event or site_change patch expiry record; clear: remove disproved unconfirmed AI hypotheses.'},
      kind: {type: 'string', enum: ['meal', 'exercise', 'hypo_rescue', 'stress', 'site_change'], description: 'For action=record: type of event (use site_change to record patch/infusion-set replacement or expiry time).'},
      offsetMinutes: {type: 'number', description: 'How many minutes ago the event/patch change began (default 30 for meals/exercise, 0 for site_change).'},
      installedAtIso: {type: 'string', description: 'For kind=site_change: ISO timestamp when patch/infusion set was activated.'},
      lifetimeHours: {type: 'number', description: 'For kind=site_change: expected patch lifetime in hours (e.g. 84 for EOPatch 2, 72 for Omnipod/tube).'},
      remainingHours: {type: 'number', description: 'For kind=site_change: hours remaining until current patch expires (if patient states e.g. "还有12小时到期").'},
      expiresAtIso: {type: 'string', description: 'For kind=site_change: exact ISO timestamp when current patch expires.'},
      carbsG: {type: 'number', description: 'For kind=meal/hypo_rescue: estimated carbs in grams (5–120).'},
      absorptionType: {type: 'string', enum: ['fast', 'medium', 'slow', 'high_fat'], description: 'For kind=meal: inferred absorption speed (fast=drinks/snacks, medium=staples, slow=low-GI, high_fat=delayed FPU wave).'},
      durationMin: {type: 'number', description: 'For kind=exercise/stress: estimated duration in minutes.'},
      intensity: {type: 'string', enum: ['light', 'moderate', 'vigorous'], description: 'For kind=exercise/stress: inferred intensity.'},
      label: {type: 'string', description: 'Short Chinese label shown on the event track (e.g. "疑似未录零食 20g" or "疑似活动消耗").'},
      confidence: {type: 'string', enum: ['low', 'medium', 'high'], description: 'Confidence level of the reconciliation hypothesis.'},
      reason: {type: 'string', description: 'Brief Chinese evidence/reasoning for why this reconciles the balance-sheet gap (<=160 chars).'},
      eventId: {type: 'string', description: 'Optional specific inferred event ID to remove when action=clear.'},
      windowMinutes: {type: 'integer', description: 'Balance-sheet lookback window in minutes (45–360; default 150).'},
    }},
    (args, execution) => data.reconcileBalance(args, execution.signal, nowFn()));
  add({name: 'manage_therapy_skills',
    description: 'Manage this patient workspace Personal Therapy Skills (个人疗法库，如每日三餐补针打法、特定食物/奶茶/火锅的拆方波方案、运动前中后或夜间固定经验). Use immediately whenever the patient asks to remember/update a recurring dosing rule or meal protocol ("以后早饭都提前15分钟打3.5U" / "把这个打法记成我的疗法"), or to inspect all saved protocols. Saved skills immediately appear in read_goal_observation.personalTherapySkills and in the console 个人疗法 panel.',
    parameters: {
      action: {type: 'string', enum: ['list', 'save', 'toggle', 'delete'], description: 'list: view all personal therapy skills; save: create or update a therapy skill; toggle: enable/disable by id; delete: remove by id.', required: true},
      id: {type: 'string', description: 'Optional lowercase slug id (e.g. daily-meals, breakfast-bolus); auto-generated if omitted for new skills.'},
      title: {type: 'string', description: 'Concise Chinese title (<=60 chars), e.g. 每日三餐补针疗法 / 早饭包子打法.'},
      category: {type: 'string', enum: ['meal', 'food', 'basal', 'dosing', 'exercise', 'night', 'special', 'other'], description: 'meal=每日三餐补针, food=常见单品/外食, basal=基础率时段漂移与待调建议, dosing=胰岛素用量充足度与补针规律, exercise=运动日, night=夜间/黎明, special=生理期/生病等特殊日.'},
      trigger: {type: 'string', description: 'When this therapy skill should be applied (<=240 chars), e.g. 每天早餐/午餐/晚餐进食前或发餐照时.'},
      protocol: {type: 'string', description: 'Concrete step-by-step dosing rules, pre-bolus timing, carb ratio, split/extended bolus ratios, and follow-up cadence (Markdown).'},
      enabled: {type: 'boolean', description: 'For save/toggle: whether this personal therapy skill is active (default true).'},
    }},
    (args, execution) => data.manageTherapySkills(args, execution.signal, nowFn()));
}

export async function apply(ctx) {
  let state = {};
  installScheduleGuard(ctx.schedule, {getOfflineStreak: () => state?.monitor?.offlineStreak ?? 0});
  let compactionMode = 'routine';
  let activeTimeZone = 'Asia/Shanghai';
  installClinicalCompaction(ctx, ctx.compaction, {
    getMode: () => compactionMode,
    getTimeZone: () => activeTimeZone,
  });
  const home = resolveDshHome();
  const agentMeta = await readJson(path.join(home, 'agent.json'), null);
  const alarmWorkspaceId = agentMeta?.workspaceId || path.basename(home);
  const alarmAgentId = path.basename(home);
  const alarmAgentName = agentMeta?.name || alarmAgentId;
  const alarmsDir = process.env.SWEET_ALARMS_DIR || (agentMeta?.workspaceId
    ? path.resolve(home, '..', 'alarms')
    : path.resolve(home, '..', 'managed-native', 'alarms'));
  const coordDir = process.env.SWEET_COORDINATION_DIR || (agentMeta?.workspaceId
    ? path.resolve(home, '..', 'coordination')
    : path.resolve(home, '..', 'managed-native', 'coordination'));
  const alarmContext = {alarmsDir, workspaceId: alarmWorkspaceId, agentId: alarmAgentId, agentName: alarmAgentName};
  let lastUserSubmitAt = 0;
  const coordinationContext = {
    dir: coordDir,
    workspaceId: alarmWorkspaceId,
    agentId: alarmAgentId,
    agentName: alarmAgentName,
    isUserTurn: () => lastUserSubmitAt > 0 && Date.now() - lastUserSubmitAt <= 3 * 60_000,
    getPatientInteraction: () => readPatientInteraction({
      session: monitorAgent?.session, alarmsDir, workspaceId: alarmWorkspaceId,
      lastUserSubmitAt, timeZone: activeTimeZone, now: wakeNow(),
    }),
  };
  const config = validateGoalConfig(await readJson(configFile(), {}));
  const lifecycleFile = path.join(home, 'agent-lifecycle.json');
  const directory = path.join(home, 'glucose');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const file = path.join(directory, 'wake.json');
  const loaded = await readJson(file, {});
  if (config.sessionId && loaded.sessionId && config.sessionId !== loaded.sessionId) {
    throw Error('The configuration and saved task refer to different DSH sessions');
  }
  const identity = createHash('sha256').update('sweet-glucose:' + await realpath(home)).digest('hex');
  const sessionId = loaded.sessionId ?? config.sessionId ?? 'session-' + identity.slice(0, 32);
  const workspacePath = await realpath(config.workspace ?? process.cwd());
  const binding = (config.nightscout || config.relay) ? createHash('sha256').update(JSON.stringify([
    config.nightscout?.url, config.relay?.baseUrl, config.relay?.deviceId,
  ])).digest('hex') : undefined;
  if (loaded.binding && loaded.binding !== binding) throw Error('Use a separate DSH_HOME for a different data source or device');

  state = {...loaded, sessionId, binding};
  const wakeNow = () => Date.now() + (state.simulation?.offsetMs ?? 0);
  let serial = Promise.resolve();
  let admittedId;
  let timer;
  let scanning = false;
  let scanTask, startup, compactTask, dailyScheduleId, closeWorkspace;
  const shutdown = new AbortController();
  let stopping = false;
  ctx.interval(async () => {
    if (stopping || !existsSync(lifecycleFile)) return;
    const lifecycle = await readJson(lifecycleFile, null);
    if (!lifecycle) return;
    stopping = true;
    if (lifecycle.action === 'kill') {
      try { unlinkSync(path.join(home, workspaceSocketName)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      process.exit(137);
    }
    process.kill(process.pid, 'SIGTERM');
  }, 500);
  const logger = ctx.logger(name);
  const data = openGoalData(config, directory, sessionId, shutdown.signal, coordinationContext);
  const observation = data.observation;
  let monitorAgent, probeTask, lastObservedCgm;
  let lastScanEntries = [];
  async function readObservation(minutes, signal) {
    const timeout = config.monitorIntervalMinutes ? AbortSignal.timeout(30_000) : undefined;
    const deadline = AbortSignal.any([shutdown.signal, signal, timeout].filter(Boolean));
    const result = await observation(minutes, deadline);
    deadline.throwIfAborted();
    return simulatedObservation(result, state.simulation, minutes, Date.now());
  }
  data.observation = async (minutes = 60, signal) => {
    const result = await readObservation(minutes, signal);
    const history = result.glucoseHistory;
    const sample = sampleEvidence(result, wakeNow());
    if (sample.status === 'fresh' && ['sampled', 'simulation'].includes(history?.timeBasis)) {
      lastObservedCgm = {at: new Date(sample.sampleAt).toISOString(), value: sample.mmolL * 18};
    }
    if (state.monitor && !signal?.aborted) await transaction(async () => {
      if (!state.monitor || signal?.aborted) return;
      const evidence = sampleEvidence(result, wakeNow());
      const monitor = recordMonitorCheck(state.monitor, evidence);
      const review = Number.isFinite(state.monitor.lastSampleAt) && evidence.sampleAt <= state.monitor.lastSampleAt
        ? {watch: state.monitor.highReview}
        : observeHighReview(state.monitor.highReview, evidence, history?.monitoredRange);
      if (review.watch) monitor.highReview = review.watch;
      else delete monitor.highReview;
      if (review.comparison) result.glucoseHistory.priorHighReview = review.comparison;
      await save({...state, monitor});
      arm();
      try {
        const policy = await readAlarmPolicy(alarmsDir, alarmWorkspaceId);
        const autoAlerts = evaluateDeterministicAlarms({policy, sample: evidence, excursion: history?.currentExcursion});
        for (const alert of autoAlerts) {
          await emitWorkspaceAlarm(alarmsDir, alarmWorkspaceId, {...alert, agentId: alarmAgentId, agentName: alarmAgentName});
        }
      } catch (error) { fault('auto alarm', error); }
    });
    if (state.activeGoal?.text) result.activeGoal = state.activeGoal;
    return result;
  };
  // A busy model can leave a notice in its inbox. Read and timestamp the CGM
  // independently, without marking the agent's own review as complete.
  function probeOverdue(deadline) {
    if (probeTask || shutdown.signal.aborted) return;
    probeTask = (async () => {
      let result;
      try { result = await readObservation(60); }
      catch (error) { fault('monitor observation', error); }
      await transaction(async () => {
        if (state.monitor?.nextAt !== deadline) return;
        const probe = sampleEvidence(result, wakeNow());
        await save({...state, monitor: {...state.monitor, probe}});
      });
    })().catch(error => fault('monitor probe', error)).finally(() => { probeTask = undefined; });
  }
  ctx.effect(() => async () => {
    shutdown.abort();
    timer?.();
    await startup;
    await closeWorkspace?.();
    await scanTask;
    await probeTask;
    await compactTask;
    await serial;
    data.close();
  });

  async function save(next) {
    await atomicWrite(file, JSON.stringify(next));
    state = next;
  }
  function transaction(work) {
    const task = serial.then(() => {
      shutdown.signal.throwIfAborted();
      return work();
    });
    serial = task.catch(() => {});
    return task;
  }
  function fault(stage, error) {
    if (!shutdown.signal.aborted) logger.warn('%s failed (%s)', stage, error.code ?? error.name);
  }
  async function flushPending() {
    if (!state.pending) return;
    const result = await ctx.sessionController.resolveAgent(sessionId);
    if (result.error) throw result.error;
    const {agent} = result;
    if (admittedId !== state.pending.id && !delivered(agent, state.pending.id)) {
      agent.followup(state.pending);
      admittedId = state.pending.id;
    }
    await ctx.sessions.flush(agent.session);
    const {pending, ...next} = state;
    await save(next);
  }
  function arm(minDelay = 0) {
    timer?.();
    if (!monitorAgent || shutdown.signal.aborted) return;
    const at = state.pending ? wakeNow() + 1000 : Math.min(nextWakeTime(state.nextWakeGroup), monitorAlarm(state.monitor));
    if (Number.isFinite(at)) timer = ctx.timeout(() => {
      void evaluate().catch(error => fault('wake timer', error));
    }, Math.min(Math.max(at - wakeNow(), minDelay), 2_147_483_647));
  }
  function evaluate(entries, observedReceipts) {
    return transaction(async () => {
      try {
        await flushPending();
        const now = wakeNow();
        const next = structuredClone(state);
        const changed = entries?.length && recordCgmTriggers(next, entries, now, config.glucose, {
          emitTriggers: config.autoCgmWake === true,
          emitTubeBreakout: config.tubeBreakoutWake !== false,
          emitLowSafety: config.lowSafetyWake !== false,
        });
        const receipts = observedReceipts?.id === next.nextWakeGroup?.id ? observedReceipts?.rows : undefined;
        const curveEntries = Array.isArray(entries) && entries.length ? entries : lastScanEntries;
        const streakState = g => g ? [g.forecast?.devStreak ?? null, ...(g.conditions ?? []).filter(c => c.type === 'forecast_deviation').map(c => c.devStreak ?? null)] : null;
        const prevStreakJson = JSON.stringify(streakState(next.nextWakeGroup));
        const group = matchNextWake(next.nextWakeGroup, {now, cgm: next.cgmWake, entries: curveEntries, receipts});
        const nextStreakJson = JSON.stringify(streakState(next.nextWakeGroup));
        const streakChanged = prevStreakJson !== nextStreakJson;
        const agentBusyOrQueued = monitorAgent.status === 'running' ||
          monitorAgent.inbox.nextTurn.some(message => message.source?.kind === 'sweet-glucose') ||
          hasOutstandingNotice(monitorAgent, next.monitor?.noticeId);
        if (agentBusyOrQueued && Array.isArray(next.pendingCgmTriggers)) {
          next.pendingCgmTriggers = next.pendingCgmTriggers.filter(t => t.type !== 'tube_breakout');
          if (!next.pendingCgmTriggers.length) delete next.pendingCgmTriggers;
        }
        const triggers = [...(next.pendingCgmTriggers ?? [])];
        const watch = next.monitor?.highReview;
        const review = checkHighReview(watch, entries, now, Math.min(nextWakeTime(next.nextWakeGroup), monitorAlarm(next.monitor)));
        if (review) {
          Object.assign(watch, review);
          const queuedReview = monitorAgent.inbox.nextTurn.some(message => message.source?.kind === 'sweet-glucose');
          if (review.notifiedAt && !queuedReview && monitorAgent.status !== 'running' && !hasOutstandingNotice(monitorAgent, next.monitor.noticeId)) {
            triggers.push({type:'high_review', at:review.notifiedAt, from:review.windowFrom});
          }
        }
        const due = now >= monitorAlarm(next.monitor);
        const waiting = due && hasOutstandingNotice(monitorAgent, next.monitor.noticeId);
        // Coalesce a timed set_next_wake due within 90s of monitorDue (caused by read_goal_observation
        // running a few seconds before set_next_wake on the previous turn) to avoid back-to-back double wakes.
        const coalescedGroup = (!group && due && !waiting && next.nextWakeGroup && nextWakeTime(next.nextWakeGroup) <= now + 90_000)
          ? matchNextWake(next.nextWakeGroup, {now: now + 90_000, cgm: next.cgmWake, entries: curveEntries, receipts})
          : null;
        const effectiveGroup = group || coalescedGroup;
        if (effectiveGroup || triggers.length || (due && !waiting)) {
          if (effectiveGroup) delete next.nextWakeGroup;
          delete next.pendingCgmTriggers;
          const coord = await readWorkspaceCoordination(coordDir, alarmWorkspaceId, alarmAgentId, now).catch(() => null);
          const effectiveGoal = state.activeGoal?.text ? state.activeGoal : (coord?.sharedGoal ?? null);
          next.pending = createUserMessage({
            source: {kind: 'sweet-glucose', form: 'notice', summary: '血糖监测事件'},
            content: [{type: 'text', text: renderGoalWake({
              at: now, group: effectiveGroup, triggers, monitorDue: due, timeZone: config.timeZone,
              activeGoal: effectiveGoal,
              workspaceNotes: coord?.activeConstraintsAndNotes ?? [],
              recentSiblingActions: coord?.recentSiblingActions?.slice(-3) ?? [],
            })}],
          });
        }
        if (due) next.monitor = markMonitorDue(next.monitor, now, next.pending?.id ?? next.monitor.noticeId);
        if (next.pending || due || changed || review || streakChanged) await save(next);
        if (due) probeOverdue(next.monitor.nextAt);
        await flushPending();
        arm();
      } catch (error) {
        arm(1000);
        throw error;
      }
    });
  }

  async function changeWake(rawArgs) {
    const now = wakeNow();
    const args = rawArgs && typeof rawArgs === 'object' ? {...rawArgs} : {};
    let rawConditions = Array.isArray(args.conditions) ? [...args.conditions] : [];
    if (!args.cancel) {
      if (!rawConditions.length) {
        if (Number.isFinite(Number(args.afterMinutes)) && Number(args.afterMinutes) > 0) {
          rawConditions.push({type: 'time', afterMinutes: Number(args.afterMinutes)});
        }
        if (args.below != null || args.above != null) {
          rawConditions.push({
            type: 'glucose_threshold',
            ...(args.below != null ? {below: Number(args.below)} : {}),
            ...(args.above != null ? {above: Number(args.above)} : {}),
          });
        }
        if (args.deviationMmolL != null && Number.isFinite(Number(args.deviationMmolL))) {
          rawConditions.push({type: 'forecast_deviation', deviationMmolL: Number(args.deviationMmolL)});
        }
      } else if (Number.isFinite(Number(args.afterMinutes)) && Number(args.afterMinutes) > 0 &&
          !rawConditions.some(c => inferConditionType(c) === 'time')) {
        if (rawConditions.length >= 8) rawConditions = rawConditions.slice(0, 7);
        rawConditions.push({type: 'time', afterMinutes: Number(args.afterMinutes)});
      }
    }
    const conditions = rawConditions.slice(0, 8).map(c => (c && typeof c === 'object'
      ? {...c, ...(inferConditionType(c) ? {type: inferConditionType(c)} : {})}
      : c));
    let offlineBackoffApplied = false;
    let effectiveAfterMinutes = null;
    if (!args.cancel && state.monitor?.offlineStreak >= 2 && conditions.some(c => c?.type === 'time') && !conditions.some(c => c?.type === 'operation_terminal')) {
      const minOfflineMin = Math.min(120, Math.max(20, state.monitor.intervalMinutes || 60));
      for (const c of conditions) {
        if (c?.type === 'time' && Number.isFinite(Number(c.afterMinutes)) && Number(c.afterMinutes) < minOfflineMin) {
          c.afterMinutes = minOfflineMin;
          offlineBackoffApplied = true;
          effectiveAfterMinutes = minOfflineMin;
        }
      }
    }
    args.conditions = conditions;
    if (!args.cancel) {
      const reasonStr = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 400) : '按计划复查血糖与设备执行状态';
      args.reason = reasonStr;
    }
    const ids = [...new Set(conditions.filter(item => item?.type === 'operation_terminal')
      .map(item => item.operationId).filter(id => typeof id === 'string' && /^cmd_[a-zA-Z0-9_-]{1,100}$/.test(id)))];
    const curveWakeTypes = new Set(['glucose_change', 'glucose_threshold', 'glucose_hold', 'slope_threshold', 'slope_inflection', 'forecast_deviation']);
    const changeRequested = !args.cancel && conditions.some(item => curveWakeTypes.has(item?.type));
    const candidates = [lastObservedCgm];
    if (Number.isFinite(state.cgmWake?.lastAt)) candidates.push({at: new Date(state.cgmWake.lastAt).toISOString(), value: state.cgmWake.valueMgdl});
    const freshAnchor = () => candidates.filter(c => Number.isFinite(c?.value) && Date.parse(c.at) <= now &&
      now - Date.parse(c.at) <= 15 * 60_000).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    let evidence;
    if (changeRequested && !freshAnchor()) {
      try { evidence = await data.latest(Date.now()); }
      catch (error) { fault('wake evidence', error); }
      if (!state.simulation) candidates.push(evidence?.facts?.cgm?.current);
    }
    const operations = config.relay && !args.cancel ? await Promise.all(ids.map(async operationId => {
      const receipt = await data.operation(operationId).catch(error => fault('wake receipt', error));
      return {operationId, status: hasAudit(receipt) ? receipt.status : 'unverified'};
    })) : [];
    let trendForecast = null;
    if (!args.cancel) {
      let entriesForForecast = lastScanEntries;
      if (!entriesForForecast?.length) {
        try {
          const fetched = await data.scan(Date.now(), false);
          if (Array.isArray(fetched) && fetched.length) {
            entriesForForecast = fetched;
            lastScanEntries = fetched;
          }
        } catch (error) { fault('wake trend scan', error); }
      }
      const ptsMmol = (entriesForForecast ?? [])
        .filter(p => p?.isValid !== false && (p.type == null || p.type === 'sgv') &&
          Number.isFinite(p.date) && Number.isFinite(p.sgv) && p.sgv > 0 && p.date <= now && p.date > now - 90 * 60_000)
        .map(p => ({at: p.date, mmolL: p.sgv / 18}))
        .sort((a, b) => a.at - b.at);
      if (ptsMmol.length >= 2) {
        const latestAt = ptsMmol.at(-1).at;
        if (now - latestAt <= 15 * 60_000) {
          trendForecast = computeTrendForecast({points: ptsMmol, endAt: latestAt, futureMinutes: 20});
        }
      }
    }
    return transaction(async () => {
      const next = {...state};
      if (args.cancel) delete next.nextWakeGroup;
      else {
        next.nextWakeGroup = createNextWake(args, {now, operations, trendForecast, cgm: freshAnchor()});
        const wakeAt = nextWakeTime(next.nextWakeGroup);
        if (['unavailable', 'stale'].includes(next.monitor?.lastReadStatus) && Number.isFinite(wakeAt) && wakeAt > monitorAlarm(next.monitor)) {
          next.monitor = {...next.monitor, retryAt: Math.min(wakeAt, now + 180 * 60_000)};
        }
      }
      await save(next);
      arm();
      return {
        scheduled: Boolean(next.nextWakeGroup),
        group: next.nextWakeGroup ?? null,
        ...(offlineBackoffApplied ? {offlineBackoffApplied: true, effectiveAfterMinutes, note: `连续无血糖数据，已自动退避为 ${effectiveAfterMinutes} 分钟后再核对连接。`} : {}),
      };
    });
  }

  function scan() {
    if (scanning) return;
    scanning = true;
    scanTask = (async () => {
      const group = state.nextWakeGroup;
      const ids = [...new Set(group?.conditions.filter(item => item.type === 'operation_terminal')
        .map(item => item.operationId))];
      const [entries, receipts] = await Promise.allSettled([
        data.scan(Date.now(), Boolean(group?.forecast) ||
          group?.conditions.some(c => ['glucose_change', 'glucose_threshold', 'glucose_hold', 'slope_threshold', 'slope_inflection', 'forecast_deviation'].includes(c.type)) ||
          Boolean(state.monitor?.highReview && !state.monitor.highReview.exitedHighAt)),
        Promise.all(ids.map(async id => [id, await data.operation(id)])),
      ]);
      if (entries.status === 'fulfilled' && Array.isArray(entries.value) && entries.value.length) {
        lastScanEntries = entries.value;
      }
      if (entries.status === 'rejected') fault('CGM scan', entries.reason);
      if (receipts.status === 'rejected') fault('receipt scan', receipts.reason);
      const rows = Object.fromEntries(receipts.status === 'fulfilled' ? receipts.value
        .filter(([, receipt]) => hasAudit(receipt))
        .map(([id, receipt]) => [id, {status: receipt.status, auditAt: receipt.data.auditAt}]) : []);
      if (receipts.status === 'fulfilled') {
        try {
          const policy = await readAlarmPolicy(alarmsDir, alarmWorkspaceId);
          for (const [id, receipt] of receipts.value) {
            if (hasAudit(receipt) && receipt.status === 'failed') {
              const autoAlerts = evaluateDeterministicAlarms({policy, failedCommand: {operationId: id, status: receipt.status, code: receipt.diagnostics?.code}});
              for (const alert of autoAlerts) {
                await emitWorkspaceAlarm(alarmsDir, alarmWorkspaceId, {...alert, agentId: alarmAgentId, agentName: alarmAgentName});
              }
            }
          }
        } catch (error) { fault('receipt alarm', error); }
      }
      await evaluate(entries.status === 'fulfilled' ? entries.value : undefined, {id: group?.id, rows});
    })().catch(error => fault('wake delivery', error)).finally(() => { scanning = false; });
  }

  const localDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  activeTimeZone = config.timeZone || 'Asia/Shanghai';
  function compactDaily(agent) {
    if (!dailyScheduleId || compactTask || !agent || agent.status !== 'idle') return;
    const today = localDate.format(Date.now());
    if (state.lastDailyCompactDay === today) return;
    const review = dailyCompactionState(agent.session.snapshotEvents(), dailyScheduleId, today, localDate);
    if (!review) return;
    compactTask = (async () => {
      if (review === 'due') {
        compactionMode = 'daily_cleanup';
        try {
          await ctx.compaction.compactNow(agent, shutdown.signal);
          await ctx.sessions.flush(agent.session);
        } finally {
          compactionMode = 'routine';
        }
      }
      await transaction(() => save({...state, lastDailyCompactDay: today}));
    })().catch(error => {
      if (!shutdown.signal.aborted) console.warn('DSH daily compact failed:', error.code ?? error.name);
    }).finally(() => {compactTask = undefined;});
  }

  async function openWorkspace(agent) {
    let lastSeq, conversation, dayIndex;
    const submissions = new Map();
    const messageModels = openMessageModels(ctx, agent);
    let admission = Promise.resolve();
    const bench = config.relay?.mode === 'bench-write';
    const manualTools = (bench || config.relay?.mode === 'virtual-write')
      ? goalToolSpecs.filter(spec => data.canSubmitDeviceAction(spec.name) && spec.name !== 'aaps_update_safety_limits' && spec.name !== 'aaps_update_profile')
      : [];
    const requireManual = () => {
      if (!manualTools.length) throw Object.assign(Error('此设备没有已授权的手动测试操作'), {status: 403});
    };
    return openDshWorkspaceLink(path.join(home, workspaceSocketName), {
      async advance(run) {
        const relay = config.relay;
        if (!relay || relay.deviceId !== run.deviceId || relay.baseUrl.replace(/\/+$/, '') !== run.baseUrl ||
            !Number.isSafeInteger(run.offsetMs) || run.offsetMs < 0 || !Array.isArray(run.points) || !run.points.length ||
            run.points.length > 2881 || !Number.isFinite(run.start) || !(run.hours > 0 && run.hours <= 24) ||
            run.points.some(p => !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || p[1] <= 0)) {
          throw Object.assign(Error('无效的仿真时间事件'), {status:400});
        }
        return transaction(async () => {
          await flushPending();
          const next = structuredClone(state);
          const replay = replaySimulation(next, run, config.glucose);
          if (!replay) return {queued:false, duplicate:true};
          const due = replay.end >= monitorAlarm(next.monitor);
          const details = renderGoalWake({at:replay.end, group:replay.group, triggers:replay.events, monitorDue:due, timeZone:config.timeZone});
          next.pending = createUserMessage({source:{kind:'sweet-glucose', form:'notice', summary:'仿真快进复查'},
            content:[{type:'text', text:'仿真已快进 ' + run.hours + ' 小时。现在进行下一轮复查。请通过 read_goal_observation 查看仿真时段的血糖和设备状态，再决定是否操作。\n' + details}]});
          next.simulation.messageId=next.pending.id;
          if (due) next.monitor = markMonitorDue(next.monitor, replay.end, next.pending.id);
          await save(next);
          if (due) probeOverdue(next.monitor.nextAt);
          await flushPending();
          arm();
          return {queued:true, sessionId};
        });
      },
      persona: currentPersona,
      async compact() {
        if (agent.status !== 'idle') throw Object.assign(Error('助手正在执行当前回合，请等待结束后再压缩上下文'), {status: 409});
        await ctx.compaction.compactNow(agent, shutdown.signal);
        await ctx.sessions.flush(agent.session);
        return {compacted: true, sessionId};
      },
      async setGoal(input) {
        const raw = typeof input?.goal === 'string' ? input.goal.trim() : '';
        if (raw.length > 800) throw Object.assign(Error('目标内容最多 800 字'), {status: 400});
        const actor = typeof input?.actor === 'string' && input.actor.trim() ? input.actor.trim().slice(0, 48) : '用户';
        const activeGoal = raw ? {text: raw, setAt: Date.now(), setBy: actor} : null;
        await transaction(async () => {
          const next = {...state};
          if (activeGoal) next.activeGoal = activeGoal;
          else delete next.activeGoal;
          await save(next);
        });
        await setWorkspaceSharedGoal(coordDir, alarmWorkspaceId, activeGoal
          ? {...activeGoal, agentId: alarmAgentId, agentName: alarmAgentName}
          : null).catch(() => {});
        if (activeGoal && input?.trigger !== false) {
          lastUserSubmitAt = Date.now();
          agent.followup(createUserMessage({
            source: {kind: 'user', form: 'goal', summary: '设定阶段目标'},
            content: [{type: 'text', text: `【新阶段目标】${activeGoal.text}\n请立即读取最新观测，围绕此目标制定并执行第一步动作、设好复查，并用 1–3 句简短回复确认。`}],
          }));
          await ctx.sessions.flush(agent.session);
        }
        return {activeGoal, sessionId};
      },
      device: () => data.deviceOverview(),
      history: before => ({sessionId, ...workspaceHistoryPage(agent.session, before)}),
      day: date => ({sessionId, ...workspaceDayTurns(agent.session, date)}),
      async manual({sessionId: requestedSession, requestId, tool, args}) {
        requireManual();
        if (requestedSession !== sessionId) throw Object.assign(Error('会话已切换'), {status: 409});
        const spec = manualTools.find(item => item.name === tool);
        if (!spec) throw Object.assign(Error('该手动操作未经授权'), {status: 403});
        if (!args || typeof args !== 'object' || Array.isArray(args) ||
            Object.keys(args).some(key => !Object.hasOwn(spec.parameters, key)) ||
            Object.entries(spec.parameters).some(([key, input]) => input.type === 'number'
              ? typeof args[key] !== 'number' || !Number.isFinite(args[key])
              : !input.enum?.includes(args[key]))) {
          throw Object.assign(Error('请填写有效的操作参数'), {status: 400});
        }
        if (tool === 'aaps_record_carbs' && args.carbsG <= 0) {
          throw Object.assign(Error('碳水克数须大于 0'), {status: 400});
        }
        return data.submitDeviceAction(tool, {...args, reason: bench ? '工作台手动台架操作' : '工作台手动仿真操作'},
          {callId: 'manual:' + requestId, signal: shutdown.signal});
      },
      async manualStatus(operationId) {
        const receipt = await data.operation(operationId);
        return {operationId, status: hasAudit(receipt) ? receipt.status : 'unverified',
          code: receipt?.diagnostics?.code};
      },
      async snapshot() {
        const schedules = await ctx.schedule.list({sessionId});
        const nextReviewAt = dailyScheduleId
          ? schedules.find(task => task.id === dailyScheduleId)?.scheduledAt : null;
        const seq = agent.session.seq;
        if (seq !== lastSeq) {
          conversation = projectWorkspaceConversation(agent.session.snapshotEvents(Math.max(0, seq - 1800)));
          dayIndex = workspaceDayIndex(agent.session);
          lastSeq = seq;
        }
        const alarmState = await listWorkspaceAlarms(alarmsDir, alarmWorkspaceId, {limit: 10}).catch(() => ({active: [], policy: {sound: true}}));
        const coordSnap = await readWorkspaceCoordination(coordDir, alarmWorkspaceId, alarmAgentId).catch(() => null);
        return {...createWorkspaceSnapshot({agent, state, config, nextReviewAt, conversation,
          dayIndex,
          schedules: schedules.filter(task => task.id !== dailyScheduleId && task.scheduledAt)}),
          ...await messageModels.snapshot(),
          personaVersion: currentPersona().version,
          activeGoal: state.activeGoal ?? coordSnap?.sharedGoal ?? null,
          activeAlarms: alarmState.active,
          alarmSound: alarmState.policy?.sound !== false,
          simulationConditions:[...(state.nextWakeGroup?.conditions ?? []),
            ...(state.monitor ? [{type:'time', at:monitorAlarm(state.monitor)}] : [])],
          simulationReviewPending: Boolean(state.simulation?.messageId && agent.inbox.nextTurn.some(m=>m.id===state.simulation.messageId)),
          manualTools: manualTools.map(({name, parameters}) => ({name, parameters}))};
      },
      async submit(input) {
        if (input.sessionId !== sessionId) throw Object.assign(Error('会话已切换，请刷新后重试'), {status: 409});
        const imageList = Array.isArray(input.imageIds) && input.imageIds.length
          ? input.imageIds
          : (input.imageId ? [input.imageId] : []);
        const imageKey = imageList.join(',');
        const prior = submissions.get(input.requestId);
        if (prior) {
          if (prior.text !== input.text || prior.imageKey !== imageKey || prior.selection !== JSON.stringify(input.selection)) throw Object.assign(Error('此请求已用于另一条消息'), {status: 409});
          return prior.receipt;
        }
        // The native controller can claim a prompt before writing its user
        // event. Share receipts while that request is in flight and afterwards.
        const entry = {text: input.text, imageKey, selection: JSON.stringify(input.selection), settled: false};
        entry.receipt = admission.then(async () => {
          if (input.selection && agent.session.snapshotEvents(Math.max(0, agent.session.seq - 200)).some(event => event.type === 'user/message' &&
              event.data?.source?.rpcId === input.requestId)) return {accepted: true, requestId: input.requestId};
          const content = input.text ? [{type: 'text', text: input.text}] : [];
          for (const imgId of imageList) {
            const {food, buffer, mediaType} = await data.mealPhoto(imgId);
            content.push({type: 'image', data: buffer.toString('base64'), mediaType, name: food});
          }
          if (input.selection) await messageModels.apply(input.selection, imageList.length > 0);
          lastUserSubmitAt = Date.now();
          await ctx.sessionController.prompt({sessionId, requestId: input.requestId, mode: 'queue',
            content, clientTimeZone: config.timeZone},
          AbortSignal.any([shutdown.signal, AbortSignal.timeout(7000)]));
          void ctx.sessions.flush(agent.session).catch(() => {});
          return {accepted: true, requestId: input.requestId};
        });
        admission = entry.receipt.catch(() => {});
        submissions.set(input.requestId, entry);
        try { return await entry.receipt; }
        catch (error) {
          submissions.delete(input.requestId);
          throw error;
        } finally {
          entry.settled = true;
          for (const [id, cached] of submissions) {
            if (submissions.size <= 128) break;
            if (cached.settled) submissions.delete(id);
          }
        }
      },
    });
  }

  const retriedEmptyTurns = new Set();
  ctx.on('agent/created', ({agent}) => {
    if (agent.id === sessionId) ctx.effect(() => {
      const disposeTools = agent.ctx.effect(() => registerTools(agent.ctx, data, sessionId, changeWake, alarmContext, coordinationContext, wakeNow, () => lastObservedCgm));
      let disposePrompt = null;
      if (typeof agent.ctx?.inject === 'function') {
        const fiber = agent.ctx.inject(['systemPrompt'], scope => {
          scope.effect(() => scope.systemPrompt.section({
            name: 'sweet-device-config',
            order: scope.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') - 10,
            text: () => formatDeviceConfigPromptSection({
              config,
              deviceProfile: data.getCachedDeviceProfile?.() ?? config.deviceProfile ?? null,
              safetyLimits: data.getCachedSafetyLimits?.() ?? null,
            }),
          }));
        });
        disposePrompt = () => fiber?.dispose?.();
      }
      return () => {
        disposePrompt?.();
        disposeTools?.();
      };
    });
  });
  // Native DSH PostToolUse hook: inject matching skills from SkillRegistry as canonical <skill_content> (deduped on active surface)
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next();
    if (downstream?.kind === 'block' || exec?.agent?.id !== sessionId || result?.isError !== false) return downstream;
    const names = selectContextualSkillsForTool(exec.name, result.value);
    if (!names.length) return downstream;
    try {
      const skills = ctx.get?.('agentPresets')?.serviceFor?.(exec.agent, 'skills')
        ?? exec.agent?.ctx?.get?.('skills') ?? ctx.get?.('skills') ?? ctx.skills;
      if (typeof skills?.get !== 'function') return downstream;
      const lookup = {cwd: exec.agent?.session?.header?.cwd, scope: exec.agent, signal: exec.signal};
      const loaded = (await Promise.all(names.map(n => skills.get(n, lookup).catch(() => undefined)))).filter(Boolean);
      const contexts = [];
      for (const skill of loaded) {
        const rendered = renderSkillContent(skill);
        if (findInjectedSkillText(exec.agent, skill.name) === rendered) continue;
        contexts.push(createUserMessage({
          source: {kind: 'skill-invocation', name: skill.name, form: 'instructions'},
          content: [{type: 'text', text: rendered}],
        }));
      }
      if (!contexts.length) return downstream;
      return {...downstream, additionalContexts: [...contexts, ...(downstream.additionalContexts ?? [])]};
    } catch (error) {
      fault('post-execute skill hook', error);
      return downstream;
    }
  });
  // Native DSH Stop hook: steer same turn if assistant finished tool/thinking without visible text
  ctx.on('agent/turn-stopping', ({agent: a, turn}) => {
    if (!a || a.id !== sessionId || shutdown.signal.aborted || retriedEmptyTurns.has(turn) || a.inbox?.nextStep?.length > 0) return;
    let hasText = false, hasWork = false;
    for (let i = a.session.seq - 1; i >= 0; i--) {
      const ev = a.session.eventAt(i);
      if (ev?.type === 'turn/start' && ev.data?.turn === turn) break;
      if (ev?.type === 'tool/call') hasWork = true;
      if (ev?.type === 'assistant/message') {
        hasWork = true;
        const blocks = ev.data?.message?.content || [];
        const hasTool = blocks.some(b => b?.type === 'tool-call');
        if (blocks.some(b => b?.type === 'text' && b.text?.trim() && !(hasTool && /^[.。…\s]+$/.test(b.text.trim())))) hasText = true;
      }
    }
    if (hasWork && !hasText) {
      retriedEmptyTurns.add(turn);
      if (retriedEmptyTurns.size > 200) retriedEmptyTurns.delete(retriedEmptyTurns.values().next().value);
      a.steer(createUserMessage({
        source: {kind: 'sweet-empty-reply-retry', form: 'notice', summary: '补发空白正文', turnId: turn},
        content: [{type: 'text', text: '本轮思考已完成，但尚未输出任何可见正文。请不要重复调用设备写工具，直接用 1–3 句自然短句输出最终回复（严禁写「本轮操作」「给患者」分段）。'}],
      }));
    }
  });
  async function ensureOutOfRangeFallbackWake(agent) {
    if (!agent || agent.status !== 'idle' || shutdown.signal.aborted || state.simulation) return;
    if (agent.inbox.nextTurn.length > 0) return;
    await transaction(async () => {
      if (state.nextWakeGroup || state.pending || state.monitor?.offlineStreak >= 2) return;
      const now = wakeNow();
      const candidates = [lastObservedCgm];
      if (Number.isFinite(state.cgmWake?.lastAt) && Number.isFinite(state.cgmWake?.valueMgdl)) {
        candidates.push({at: new Date(state.cgmWake.lastAt).toISOString(), value: state.cgmWake.valueMgdl});
      }
      const cgm = candidates
        .filter(c => Number.isFinite(c?.value) && c.value > 0 && Date.parse(c.at) <= now && now - Date.parse(c.at) <= 20 * 60_000)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
      if (!cgm) return;
      const mmolL = cgm.value / 18;
      const scale = config.glucose?.unit === 'mg/dL' ? 18 : 1;
      const lower = config.glucose?.min != null ? config.glucose.min / scale : 4;
      const upper = config.glucose?.max != null ? config.glucose.max / scale : 8;
      const isHigh = mmolL > upper;
      const isLow = mmolL < lower;
      let hasActiveIntervention = false;
      if (!isHigh && !isLow && typeof agent.session?.eventAt === 'function' && Number.isFinite(agent.session.seq)) {
        const recentCut = now - 60 * 60_000;
        const activeTools = new Set(['aaps_bolus', 'aaps_extended_bolus', 'aaps_temp_basal_percent', 'aaps_temp_basal_absolute', 'aaps_temp_target']);
        for (let i = agent.session.seq - 1, n = 0; i >= 0 && n < 120; i--, n++) {
          const ev = agent.session.eventAt(i);
          if (Number.isFinite(ev?.time) && ev.time < recentCut) break;
          if (ev?.type === 'tool/call' && activeTools.has(ev.data?.name)) { hasActiveIntervention = true; break; }
        }
      }
      if (!isHigh && !isLow && !hasActiveIntervention) return;
      const fallbackMin = isLow ? 15 : (isHigh ? 35 : 25);
      const anchorAt = Number.isFinite(state.monitor?.lastCheckedAt) ? state.monitor.lastCheckedAt : now;
      const desiredAt = Math.max(now + 60_000, anchorAt + fallbackMin * 60_000);
      if (monitorAlarm(state.monitor) <= desiredAt + 5 * 60_000) return;
      const afterMinutes = Math.max(1, Math.round((desiredAt - now) / 60_000));
      const round1 = v => Math.round(v * 10) / 10;
      const conditions = isLow
        ? [
            {type: 'time', afterMinutes, label: '低糖兜底复查', plan: '上次低糖回复未登记复查，系统自动兜底复查回升与补碳需求'},
            {type: 'glucose_threshold', below: Math.max(3.2, round1(mmolL - 0.3)), label: '低糖续跌兜底', plan: '血糖继续下探，立即唤醒告警与补碳'},
          ]
        : isHigh
          ? [
              {type: 'time', afterMinutes, label: '高糖兜底复查', plan: '上次高糖回复未登记复查，系统自动兜底复查走势、泵连接与补针需求'},
              {type: 'glucose_threshold', above: round1(Math.max(mmolL + 1.2, upper + 1.5)), label: '高糖上冲兜底', plan: '血糖继续上冲，提前唤醒评估补针或排障'},
              {type: 'glucose_threshold', below: Math.max(4.5, round1(lower + 0.5)), label: '下行保护兜底', plan: '血糖下行接近低糖区，提前唤醒保护'},
            ]
          : [
              {type: 'time', afterMinutes, label: '干预后兜底复查', plan: '近 1 小时有泵端干预且未登记复查，系统自动兜底核对血糖走势与低糖风险'},
              {type: 'glucose_threshold', below: Math.max(4.2, round1(lower + 0.5)), label: '干预后低糖兜底', plan: '血糖下探接近低糖线，提前唤醒保护'},
              {type: 'glucose_threshold', above: round1(upper + 1.0), label: '干预后反弹兜底', plan: '血糖反弹超上限，提前唤醒评估'},
            ];
      const reason = isLow
        ? `低糖（${round1(mmolL)}）未登记复查，系统自动 ${afterMinutes} 分兜底`
        : isHigh
          ? `高糖（${round1(mmolL)}）未登记复查，系统自动 ${afterMinutes} 分兜底`
          : `近 1 小时有泵端干预（${round1(mmolL)}）但未登记复查，系统自动 ${afterMinutes} 分兜底`;
      const next = {...state, nextWakeGroup: createNextWake({reason, conditions}, {now, cgm})};
      await save(next);
      arm();
    }).catch(error => fault('out-of-range fallback wake', error));
  }
  ctx.on('agent/status', ({agent, status}) => {
    if (agent.id === sessionId) {
      void setAgentInflight(coordDir, alarmWorkspaceId, {
        agentId: alarmAgentId,
        agentName: alarmAgentName,
        active: status !== 'idle',
        trigger: coordinationContext.isUserTurn() ? 'user' : 'monitor',
      });
      if (status === 'idle') {
        void ensureOutOfRangeFallbackWake(agent);
        compactDaily(agent);
      }
    }
  });
  // Agent creation invokes this plugin's scoped tool registration. Start it
  // outside profile activation so the host and the listener are already ready.
  ctx.timeout(() => {
    startup = (async () => {
      const workspace = await ctx.workspaceRegistry.create(workspacePath);
      let agent;
      if (config.sessionId || loaded.bound) {
        // Use the same resume path as native chat and Schedule. It shares a
        // single in-flight restoration when a reminder is due at startup.
        const result = await ctx.sessionController.resolveAgent(sessionId);
        if (result.error) throw result.error;
        agent = result.agent;
        if (agent.session.header.cwd !== workspace.path) throw Error('Configured workspace does not match session cwd');
        await workspace.attachSession(sessionId);
      } else {
        await ctx.sessionController.create({workspaceId: workspace.id, sessionId});
        agent = ctx.agents.get(sessionId);
      }
      shutdown.signal.throwIfAborted();
      await ctx.sessions.flush(agent.session);
      monitorAgent = agent;
      await transaction(async () => {
        const monitor = restoreMonitor(state.monitor, config.monitorIntervalMinutes, wakeNow(),
          () => lastSessionCheck(agent.session, wakeNow()), nextWakeTime(state.nextWakeGroup));
        const next = {...state, bound: true};
        if (monitor) next.monitor = monitor;
        else delete next.monitor;
        await save(next);
      });
      dailyScheduleId = await configureDaily(ctx.schedule, sessionId, config, shutdown.signal)
        .catch(error => fault('daily review', error));
      await pruneLegacyMonitoringSchedules(ctx.schedule, sessionId, shutdown.signal, {
        getOfflineStreak: () => state?.monitor?.offlineStreak ?? 0,
      }).catch(error => fault('schedule hygiene', error));
      await data.refreshDeviceConfig?.(shutdown.signal).catch(() => {});
      compactDaily(agent);
      logger.info('Glucose session %s', sessionId);
      arm();
      await ensureOutOfRangeFallbackWake(agent);
      if (config.nightscout || config.relay || state.pending) {
        ctx.interval(scan, config.scanSeconds * 1000);
        scan();
      }
      if (config.consoleLink === true) {
        closeWorkspace = await openWorkspace(agent).catch(error => {
          if (!shutdown.signal.aborted) console.warn('DSH workspace link failed:', error.code ?? error.name);
        });
      }
    })().catch(error => {
      if (!shutdown.signal.aborted) console.warn('DSH glucose session startup failed:', error.code ?? error.name, error.message ?? '', error.cause?.message ?? '');
    });
  }, 0);
}
