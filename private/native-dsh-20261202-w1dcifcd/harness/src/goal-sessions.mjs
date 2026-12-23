import path from 'node:path';
import {readdir, readFile} from 'node:fs/promises';

async function directories(directory) {
  try {
    return (await readdir(directory, {withFileTypes: true})).filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export const GOAL_SESSION_ID_PATTERN = '^(?:session-)?(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$';
const sessionIdPattern = new RegExp(GOAL_SESSION_ID_PATTERN);

export async function findGoalSessionLog(home, sessionId) {
  if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId)) return null;
  const name = sessionId.startsWith('session-') ? sessionId : 'session-' + sessionId;
  const sessions = path.join(home, 'sessions');
  for (const workspace of await directories(sessions)) {
    const folder = path.join(sessions, workspace);
    if ((await directories(folder)).includes(name)) return path.join(folder, name, 'session.v4.jsonl');
  }
  return null;
}

const traceTypes = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result',
  'turn/start', 'turn/end', 'compaction/start', 'compaction/end']);

function messageText(content, limit) {
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') : '';
  return text.slice(0, limit);
}

export async function readGoalSessionTrace(home, sessionId, {cursor = 0, limit = 20} = {}) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
    throw new RangeError('Invalid trace cursor or limit');
  }
  const file = await findGoalSessionLog(home, sessionId);
  if (!file) throw Error('Session unavailable');
  const lines = (await readFile(file, 'utf8')).split('\n');
  // A running session can be in the middle of appending the final line.
  if (lines.at(-1) !== '') lines.pop();
  const events = [];
  let index = cursor;
  for (; index < lines.length && events.length < limit; index++) {
    if (!lines[index].trim()) continue;
    const event = JSON.parse(lines[index]);
    if (!traceTypes.has(event.type)) continue;
    const data = event.data ?? {};
    const message = data.message ?? data;
    const text = messageText(message.content, 6000);
    if (event.type === 'assistant/message' && !text) continue;
    events.push({line: index + 1, type: event.type, time: event.time, turn: data.turn, step: data.step,
      ...(event.type === 'user/message' ? {source: message.source?.kind} : {}),
      callId: data.callId ?? message.toolCallId,
      ...(event.type === 'tool/call' ? {tool: data.name, arguments: String(data.arguments ?? '').slice(0, 2000)} : {}),
      ...(text ? {text} : {})});
  }
  return {sessionId, events, nextCursor: index < lines.length - 1 ? index : null, cursor: Math.min(index, lines.length - 1)};
}

export async function goalSessionIndex(stateDirectory) {
  let state;
  try { state = JSON.parse(await readFile(path.join(stateDirectory, 'goal.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') state = {}; else throw error; }
  return {currentSessionId: state.sessionId ?? null, runs: (state.runs ?? [])
    .filter(run => run.sessionId).slice(-100).reverse().map(run => ({runId: run.id, sessionId: run.sessionId,
      startedAt: run.startedAt, status: run.status, reason: run.reason, wakeTriggers: run.wakeTriggers ?? [], controlTransitions: run.controlTransitions ?? [], resumedFromSessionId: run.resumedFromSessionId ?? null,
      replacedSessionId: run.replacedSessionId ?? null}))};
}

export async function readGoalRound(directory, runId, {part = 'summary', offset = 0} = {}) {
  if (typeof runId !== 'string' || !['summary', 'input', 'output'].includes(part) ||
      !Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid round request');
  const state = JSON.parse(await readFile(path.join(directory, 'goal.json'), 'utf8'));
  const run = (state.runs ?? []).find(item => item.id === runId);
  if (!run?.sessionId) throw Error('Round unavailable');
  const file = await findGoalSessionLog(path.join(directory, 'dsh'), run.sessionId);
  const lines = file ? (await readFile(file, 'utf8')).split('\n') : [];
  if (lines.at(-1) !== '') lines.pop();
  const prefix = '后台目标唤醒。当前时间 ' + new Date(run.startedAt).toISOString() + '，';
  let input, matching = false;
  const calls = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    const data = event.data ?? {};
    if (event.type === 'user/message') {
      const text = messageText(data.message?.content ?? data.content, Infinity);
      if (text.startsWith(prefix)) {
        input = text;
        matching = true;
      }
    }
    if (matching && event.type === 'tool/call') calls.push(data.name);
    if (matching && event.type === 'turn/end') break;
  }
  const output = typeof run.text === 'string' ? run.text : null;
  const summary = {runId, sessionId: run.sessionId, startedAt: run.startedAt, scheduledAt: run.scheduledAt,
    reason: run.reason, wakeTriggers: run.wakeTriggers ?? [], status: run.status,
    inputChars: input?.length ?? null, outputChars: output?.length ?? null, tools: calls};
  if (part === 'summary') return summary;
  const value = part === 'input' ? input : output;
  const end = offset + 8000;
  return {...summary, part, offset, text: value?.slice(offset, end) ?? null,
    nextOffset: value && end < value.length ? end : null};
}
