import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {mkdir, mkdtemp, readFile, readdir, rm, stat} from 'node:fs/promises';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {createSweetSession} from './session.mjs';
import {createRuntimeTools} from './runtime-tools.mjs';
import {goalToolSpecs, isGoalAction} from './goal-tool-specs.mjs';
import {projectDeviceEvidence, projectOperation, priorOperation, renderDeviceGoal, upgradeDecisionSession} from './goal-device-policy.mjs';
import {SnapshotStore} from './snapshot-store.mjs';
import {goalTrendReview} from './goal-trend-review.mjs';
import {decisionFacts, observationIndex} from './goal-decision-facts.mjs';
import {computeTherapyCandidates} from './goal-therapy-candidates.mjs';
import {checkGoalConditions} from './goal-condition-check.mjs';
import {errorDetail, saveDurably} from './goal-errors.mjs';
import {atomicWrite, bindGoalPlatform} from './goal-platform.mjs';
import {denyRelayWrite, isWriteMode, profileForSnapshot, stateDirectory} from './goal-instance-config.mjs';
import {allowlistFile, permitsBinding, readWriteBindings} from './goal-relay-allowlist.mjs';
import {AapsRelayClient, createGoalSimulationActions, executeGoalCycle, goalToolEvidence,
  simulationTransport, validateGoalInterval, validateGoalRecheck} from '../dist/goal-shared.mjs';

const skillRoot = fileURLToPath(new URL('../skill-source/skills/blood-glucose-management/', import.meta.url));
const operationQuery = 'aaps_get_operation_status';
const relayTool = new AsyncLocalStorage();
export const MAX_RESUMABLE_USER_MESSAGES = 32;
export const MAX_RESUMABLE_USER_TEXT_BYTES = 256 * 1024;
const iso = at => new Date(at).toISOString();

function textBytes(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (Array.isArray(value)) return value.reduce((total, item) => total + textBytes(item), 0);
  if (!value || typeof value !== 'object') return 0;
  if (typeof value.text === 'string') return Buffer.byteLength(value.text, 'utf8');
  return 0;
}

// A persistent goal keeps its logical state and action journal independently
// from the SDK conversation. Once the model-visible user context becomes too
// large for the configured gateway, start a fresh physical session while
// preserving that durable goal state. Tool results and assistant output may be
// large without increasing the user context budget by themselves.
export async function sessionHistoryWithinBudget(home, sessionId,
  maxUserMessages = MAX_RESUMABLE_USER_MESSAGES,
  maxUserTextBytes = MAX_RESUMABLE_USER_TEXT_BYTES) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const target = sessionId.startsWith('session-') ? sessionId : 'session-' + sessionId;
  async function find(dir) {
    let entries;
    try { entries = await readdir(dir, {withFileTypes: true}); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    for (const entry of entries) {
      const current = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name === target) {
        let text;
        try { text = await readFile(path.join(current, 'session.v4.jsonl'), 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
        let userMessages = 0;
        let userTextBytes = 0;
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); }
          catch { return false; }
          if (event?.type !== 'user/message') continue;
          userMessages += 1;
          userTextBytes += textBytes(event.data?.message?.content ?? event.data?.content);
          if (userMessages > maxUserMessages || userTextBytes > maxUserTextBytes) return false;
        }
        return true;
      }
      if (entry.isDirectory() && await find(current)) return true;
    }
    return false;
  }
  return find(home);
}

async function untilAbort(signal, start) {
  signal.throwIfAborted();
  let abort;
  try {
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
    });
    return await Promise.race([start(), cancelled]);
  } finally { signal.removeEventListener('abort', abort); }
}

export function validateConfig(config, probe = false, allowsWrite = denyRelayWrite, allowRevoked = false) {
  validateGoalInterval(config.intervalMinutes);
  if (typeof config.objective !== 'string' || !config.objective.trim() || config.objective.length > 2000) {
    throw Error('Invalid goal objective');
  }
  if ((probe && !isWriteMode(config.relay)) || (!allowRevoked && isWriteMode(config.relay) && !allowsWrite(config.relay))) throw Error('Unapproved simulator binding');
  if (config.relay && (!['write', 'read'].includes(config.relay.mode ?? 'write') ||
      !config.relay.aiKey?.trim() || !/^[a-zA-Z0-9_-]+$/.test(config.relay.deviceId) ||
      new URL(config.relay.baseUrl).protocol !== 'https:')) throw Error('Invalid relay binding');
  if (!probe && (typeof config.nightscout?.url !== 'string' || new URL(config.nightscout.url).protocol !== 'https:')) {
    throw Error('Configure an HTTPS Nightscout source');
  }
  return config;
}

export function takeDue(state, now, interval, firstReason) {
  const due = Math.min(state.nextPeriodicAt, state.extraWake?.at ?? Infinity);
  if (now < due && !firstReason) return null;
  const periodic = state.nextPeriodicAt <= now;
  if (periodic) state.nextPeriodicAt += (Math.floor((now - state.nextPeriodicAt) / interval) + 1) * interval;
  const consumedExtra = state.extraWake?.at <= now || (periodic && interval >= 300000 && state.extraWake?.at <= now + 60000);
  const mergedWake = periodic && consumedExtra ? {...state.extraWake} : undefined;
  if (consumedExtra) delete state.extraWake;
  return {reason: firstReason ?? (periodic ? 'periodic' : 'extra'), scheduledAt: firstReason ? now : due,
    ...(mergedWake ? {mergedWake} : {})};
}

export function schedulerFacts(state) {
  const periodic = Number.isFinite(state.nextPeriodicAt) ? state.nextPeriodicAt : Infinity;
  const extra = Number.isFinite(state.extraWake?.at) ? state.extraWake.at : Infinity;
  const time = at => Number.isFinite(at) ? iso(at) : null;
  return {nextPeriodicAt: time(periodic), extraWake: Number.isFinite(extra)
    ? {at: iso(extra), reason: state.extraWake.reason} : null,
    nextWakeAt: time(Math.min(periodic, extra)),
    extraWakePolicy: 'single_earliest_only_periodic_within_60_seconds_may_consume_extra'};
}

export function goalWake(args, now) {
  if ((args.at != null) === (args.afterMinutes != null)) throw Object.assign(Error('Provide exactly one of at or afterMinutes.'), {code: 'INVALID_WAKE'});
  if (args.afterMinutes != null && (!Number.isFinite(args.afterMinutes) || args.afterMinutes < 15 || args.afterMinutes > 10080)) {
    throw Object.assign(Error('afterMinutes must be between 15 and 10080.'), {code: 'INVALID_WAKE'});
  }
  try { return validateGoalRecheck(args.at ?? iso(now + args.afterMinutes * 60000), args.reason, now); }
  catch (error) { throw Object.assign(error, {code: 'INVALID_WAKE', earliestAt: iso(now + 15 * 60000)}); }
}

export function scopedRelayRequest(runId, config, signal, observe, fetcher = fetch, allowsWrite = denyRelayWrite) {
  const root = config.baseUrl + '/api/v1/';
  const device = root + 'device/' + encodeURIComponent(config.deviceId) + '/';
  return async (requestRun, method, address, headerJson, body) => {
    signal.throwIfAborted();
    const url = new URL(address);
    const target = url.origin + url.pathname;
    const tail = target.startsWith(device) ? target.slice(device.length) : '';
    if (requestRun !== runId || url.username || url.password || url.hash ||
        JSON.parse(headerJson)['X-AI-Key'] !== config.aiKey ||
        !((method === 'POST' && tail === 'commands' && !url.search) ||
          (method === 'GET' && (/^(status|treatments|capabilities|audit|requests\/[A-Za-z0-9_-]+)$/.test(tail) ||
            (target.startsWith(root) && /^commands\/[A-Za-z0-9_-]+$/.test(target.slice(root.length))))))) {
      throw Error('Request outside allowed simulation API');
    }
    const headers = JSON.parse(headerJson);
    const limited = {'X-AI-Key': config.aiKey};
    for (const key of ['Content-Type', 'X-Request-ID']) if (typeof headers[key] === 'string') limited[key] = headers[key];
    if (method === 'POST') {
      const tool = relayTool.getStore();
      if (!isGoalAction(tool) || tool === operationQuery || !await allowsWrite(config)) throw Error('Unapproved command submission');
      signal.throwIfAborted();
      const command = JSON.parse(body);
      // Do not match the older software consumer's dispatch namespace.
      command.reason = 'sweet-goal-command-v2/' + tool + ' ' + command.reason.replace(/^Agent 持续目标仿真：/, '');
      body = JSON.stringify(command);
      observe({event: 'simulator_post_attempt', runId, tool, requestId: limited['X-Request-ID']});
    }
    const response = await fetcher(url, {method, headers: limited, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), ...(method === 'POST' ? {body} : {})});
    const responseBody = await response.text();
    if (responseBody.length > 2 * 1024 * 1024) throw Error('Simulator response too large');
    if (method === 'POST') {
      let data;
      try { data = JSON.parse(responseBody).data; } catch {}
      observe({event: 'simulator_post_response', runId, httpStatus: response.status,
        requestId: limited['X-Request-ID'], operationId: data?.command_id, relayStatus: data?.status});
    }
    return {status: response.status, body: responseBody};
  };
}

async function openToolBridge(invoke, secrets) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sweet-goal-'));
  const socket = path.join(directory, 'tools.sock');
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.method !== 'POST' || req.url !== '/tool') throw Error('Unexpected bridge request');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 65536) throw Error('Oversized tool arguments');
      }
      res.end(JSON.stringify({ok: true, result: (await invoke(JSON.parse(raw))) ?? null}));
    } catch (error) {
      res.end(JSON.stringify({ok: false, error: errorDetail(error, 'tool', secrets)}));
    }
  });
  try {
    await new Promise((resolve, reject) => {server.once('error', reject); server.listen(socket, resolve);});
    return {socket, async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(directory, {recursive: true, force: true});
    }};
  } catch (error) { await rm(directory, {recursive: true, force: true}); throw error; }
}

export async function runGoal({config, directory, journalDirectory = path.join(directory, 'action-journal'), state, run, signal,
  save, observe, probe, allowsWrite = denyRelayWrite}) {
  let runtime, harness, bridge, simulator, unbind, session, tools;
  const mayWrite = Boolean(config.relay) && await allowsWrite(config.relay);
  const relayConfig = config.relay ? {...config.relay, mode: mayWrite ? 'write' : 'read'} : null;
  const calls = new Set(goalToolSpecs.map(spec => spec.name));
  const actions = [];
  const pending = new Set();
  let probeCallId;
  let probeAccepted = false;
  let currentFacts;
  let currentPump;
  let currentTrendReview;
  let currentPrevious = [];
  const refreshPrevious = async (nowMs = Date.now()) => {
    const allPrevious = (await simulator?.context() ?? []).slice(-30).map(priorOperation);
    currentPrevious = allPrevious.filter(item => {
      if (!['succeeded', 'failed'].includes(item.status)) return true;
      const startMs = Date.parse(item.commandEvidence?.executed_at ?? item.commandEvidence?.auditAt ?? item.submittedAt ?? '');
      if (!Number.isFinite(startMs)) return true;
      const durationMin = Number(item.requestedParameters?.durationMinutes);
      const endMs = Number.isFinite(durationMin) ? startMs + durationMin * 60000 : startMs;
      return (nowMs - startMs) <= 4 * 3600000 || (nowMs - endMs) <= 2 * 3600000;
    });
    return currentPrevious;
  };
  const dispatch = async (name, args, callId) => {
    signal.throwIfAborted();
    if (!calls.has(name) || !args || typeof args !== 'object' || Array.isArray(args) || !callId) throw Error('Invalid tool call');
    if (name === 'schedule_goal_wake') {
      const wake = goalWake(args, Date.now());
      const replace = args.replace === true;
      const shouldUpdate = !state.extraWake || replace || wake.at < state.extraWake.at;
      if (shouldUpdate) {
        state.extraWake = wake;
        await save();
      }
      return {scheduled: shouldUpdate, replaced: Boolean(replace && shouldUpdate), keptEarlierWake: !shouldUpdate,
        requestedAt: iso(wake.at), at: iso(state.extraWake.at), reason: state.extraWake.reason,
        scheduler: schedulerFacts(state)};
    }
    if (name === 'compute_therapy_candidates') {
      return computeTherapyCandidates({
        decisionFacts: currentFacts, pump: currentPump, trendReview: currentTrendReview,
        previous: currentPrevious, now: Date.now(),
      });
    }
    if (name === 'check_goal_conditions') {
      return checkGoalConditions(args, Date.now());
    }
    if (isGoalAction(name)) {
      if (!simulator) throw Error('This goal has no operation tools');
      const mutation = name !== operationQuery;
      if (probe && mutation) {
        if (name !== 'aaps_record_carbs' || args.carbsG !== 1 || (probeCallId && probeCallId !== callId)) {
          throw Error('Only the exact requested record is permitted');
        }
        probeCallId = callId;
      }
      const record = await relayTool.run(name, () => simulator.invoke(name.replace(/^aaps_/, 'simulation_'), args, callId));
      const receipt = projectOperation(record.receipt);
      actions.push({...record, tool: name, receipt: {...record.receipt, ...receipt}});
      run.simulationActions = actions;
      await save();
      await refreshPrevious().catch(() => {});
      observe({event: 'device_tool_result', runId: run.id, tool: name, status: receipt.status,
        operationId: record.receipt.operationId, code: record.receipt.diagnostics?.code ?? record.receipt.errorCode});
      return receipt;
    }
    const read = async (toolName, parameters) => {
      const tool = tools.find(item => item.name === toolName);
      try {
        return projectDeviceEvidence(toolName, goalToolEvidence(toolName,
          await tool.execute(parameters, {callId, agent: {id: session.id}})));
      } catch (error) {
        signal.throwIfAborted();
        if (toolName !== 'aaps_read_pump_status') throw error;
        return {...projectDeviceEvidence(toolName, null), error: errorDetail(error, toolName,
          [config.model?.apiKey, config.relay?.aiKey, config.nightscout?.apiToken])};
      }
    };
    if (name !== 'aaps_read_state') return read(name, args);
    const [patient, configuredDevice] = await Promise.allSettled([
      read(name, args), read('aaps_read_pump_status', {}),
    ]);
    signal.throwIfAborted();
    return {
      nightscoutPatient: patient.status === 'fulfilled' ? patient.value : {source: 'nightscout', status: 'failed'},
      configuredDevice: configuredDevice.status === 'fulfilled' ? configuredDevice.value : projectDeviceEvidence('aaps_read_pump_status', null),
    };
  };
  const invoke = (...args) => {
    const task = dispatch(...args);
    pending.add(task);
    void task.finally(() => pending.delete(task)).catch(() => {});
    return task;
  };
  const relayAudit = event => {
    if (event.event === 'simulator_post_response' && event.httpStatus >= 200 && event.httpStatus < 300 &&
        /^cmd_[a-z0-9_-]+$/i.test(event.operationId ?? '')) probeAccepted = true;
    observe(event);
  };
  try {
    run.stage = 'harness_start';
    bridge = await openToolBridge(({sessionId, name, args, callId}) => {
      if (!session || sessionId !== session.id) throw Error('Goal session mismatch');
      if (isGoalAction(name)) observe({event: 'model_tool_call', runId: run.id, tool: name, callId});
      return invoke(name, args, callId);
    }, [config.model?.apiKey, config.relay?.aiKey, config.nightscout?.apiToken]);
    const dshHome = path.join(directory, 'dsh');
    const priorSessionId = state.sessionId;
    const resumeSessionId = await sessionHistoryWithinBudget(dshHome, priorSessionId)
      ? priorSessionId : undefined;
    if (priorSessionId && !resumeSessionId) {
      run.sessionRollover = {reason: 'session_history_over_budget'};
      observe({event: 'goal_session_rollover', runId: run.id, reason: 'session_history_over_budget'});
    }
    harness = createSweetSession({model: config.model, skillRoot, home: dshHome,
      resumeSessionId, goalSocket: bridge.socket, goalWrite: mayWrite});
    await untilAbort(signal, () => harness.start());
    session = resumeSessionId ? harness.session(resumeSessionId) : harness.session();
    state.sessionId = session.id;
    run.sessionId = session.id;
    await save();
    if (relayConfig) unbind = bindGoalPlatform({journal: journalDirectory,
      request: scopedRelayRequest(run.id, relayConfig, signal, relayAudit, fetch, allowsWrite)});
    const relay = relayConfig ? new AapsRelayClient(relayConfig, simulationTransport(run.id, relayConfig)) : undefined;
    const {createRuntime} = await import(pathToFileURL(path.join(skillRoot, 'runtime/dist/index.js')).href);
    const ns = probe ? undefined : config.nightscout;
    runtime = createRuntime({nightscout: ns, stateDir: path.join(directory, 'skill')}, {
      relayProvider: relay,
      async fetch(input, options) {
        const headers = new Headers(options.headers);
        if (ns?.authType === 'access_token' && ns.apiToken) headers.set('api-secret', ns.apiToken);
        return fetch(input, {...options, headers, signal: AbortSignal.any([signal, options.signal].filter(Boolean)), redirect: 'error'});
      },
    });
    const goalRuntime = config.profile && !probe ? {...runtime, async snapshot(options) {
      const captured = await runtime.snapshot(options);
      return {...captured, profile: profileForSnapshot(config.profile, captured.asOf),
        warnings: [...(captured.warnings ?? []), 'Profile is a manually configured snapshot override for this goal; not verified as the active/historical pump profile.']};
    }} : runtime;
    const snapshotStore = new SnapshotStore(path.join(directory, 'snapshots'));
    tools = createRuntimeTools(goalRuntime, session.id, snapshotStore);
    if (mayWrite) simulator = createGoalSimulationActions(session.id, run.id, relayConfig, async () => relay, async () => signal.throwIfAborted());
    run.stage = 'goal_cycle';
    const previous = await refreshPrevious(run.startedAt ?? Date.now());
    const recentPreflightFailures = state.runs?.slice(-6).flatMap(round => (round.simulationActions ?? [])
      .filter(action => action.receipt?.errorCode === 'preflight_failed')
      .map(action => ({tool: action.tool, ...projectOperation(action.receipt)}))).slice(-5);
    const objective = probe ? '请将我明确提供的 1 g 碳水记录提交到配置的设备，不要提交其他操作。提交后查询同一命令编号并报告服务器回执。' : config.objective;
    run.text = await executeGoalCycle({
      async invoke(name, args) {
        try { return await invoke(name, args, run.id + ':' + name); }
        catch (error) {
          signal.throwIfAborted();
          return {status: 'failed', unavailable: true, error: errorDetail(error, name,
            [config.model?.apiKey, config.relay?.aiKey, config.nightscout?.apiToken])};
        }
      },
      async turn(prompt) {
        const result = await untilAbort(signal, () => session.run(prompt));
        if (!result.finalResponse?.trim()) throw Object.assign(Error('Model returned no final answer.'), {code: 'EMPTY_MODEL_ANSWER'});
        return result.finalResponse;
      },
    }, objective, new Date(run.startedAt), run.reason, {baseUrl: '', deviceId: ''}, config.intervalMinutes,
    async evidence => {
      const snapshot = evidence.snapshot?.snapshotId && !probe
        ? await snapshotStore.get(evidence.snapshot.snapshotId).catch(() => null) : null;
      const trendReview = probe ? undefined : goalTrendReview(snapshot, (state.runs ?? []).filter(item => item.id !== run.id));
      if (trendReview) {
        run.trendForecast = trendReview.forecast;
        run.trendChecks = trendReview.checks;
      }
      currentFacts = decisionFacts(snapshot, state.observationIndex);
      currentPump = evidence.pump;
      currentTrendReview = trendReview;
      run.decisionFacts = currentFacts;
      if (snapshot) state.observationIndex = observationIndex(snapshot);
      await save();
      return renderDeviceGoal({evidence, now: new Date(run.startedAt), reason: probe ? '用户请求' : run.reason,
        objective, intervalMinutes: config.intervalMinutes, mayWrite, previous, recentPreflightFailures, rawSnapshot: snapshot,
        patient: config.patient ?? {}, glucose: config.glucose ?? {}, trendReview, decisionFacts: currentFacts,
        scheduler: {...schedulerFacts(state), mergedWake: run.mergedWake ?? null}});
    });
    if (probe && !probeAccepted) throw Error('Simulator record not accepted');
  } finally {
    run.simulationActions = actions;
    simulator?.close();
    try { await harness?.close(); }
    finally {
      try { await bridge?.close(); await Promise.allSettled([...pending]); }
      finally { runtime?.close(); unbind?.(); }
    }
  }
}

async function main() {
  process.umask(0o077);
  const [configFile, stateDir, mode, ...rest] = process.argv.slice(2);
  if (!configFile || !stateDir || rest.length || (mode && mode !== '--probe')) throw Error('Usage: start:goal -- CONFIG STATE [--probe]');
  if (((await stat(configFile)).mode & 0o077) !== 0) throw Error('Configuration must be private');
  const probe = mode === '--probe';
  const raw = JSON.parse(await readFile(configFile, 'utf8'));
  const allowsWrite = async relay => {
    try { return permitsBinding(await readWriteBindings(allowlistFile), relay); }
    catch { return false; }
  };
  const permitted = await allowsWrite(raw.relay);
  const config = validateConfig(raw, probe, () => permitted, !probe);
  const directory = stateDirectory(stateDir, config.stateRevision);
  await mkdir(directory, {recursive: true, mode: 0o700});
  if (((await stat(directory)).mode & 0o077) !== 0) throw Error('State directory must be private');
  const file = path.join(directory, 'goal.json');
  const interval = config.intervalMinutes * 60000;
  const binding = createHash('sha256').update(JSON.stringify([probe, config.objective, config.nightscout?.url,
    config.relay?.baseUrl, config.relay?.deviceId, config.model.baseUrl, config.model.model, interval])).digest('hex');
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = {version: 1, binding, nextPeriodicAt: Date.now(), runs: []};
  }
  if (state.version !== 1 || state.binding !== binding || !Array.isArray(state.runs) ||
      !Number.isSafeInteger(state.nextPeriodicAt) || (state.extraWake && !Number.isSafeInteger(state.extraWake.at))) {
    throw Error('Invalid state or changed goal binding; use a new state directory');
  }
  if (probe && state.runs.length) throw Error('Probe already attempted; never replay');
  upgradeDecisionSession(state);
  let saving = Promise.resolve();
  const persist = () => {
    const payload = JSON.stringify(state);
    return saving = saving.catch(() => {}).then(() => atomicWrite(file, payload));
  };
  const observe = entry => console.log(JSON.stringify({at: iso(Date.now()), ...entry}));
  const shutdown = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => shutdown.abort());
  const save = () => saveDurably(persist, observe, {signal: shutdown.signal});
  const interrupted = [];
  for (const item of state.runs) if (item.status === 'running') {
    item.status = 'interrupted';
    item.finishedAt = Date.now();
    interrupted.push(item.id);
  }
  await save();
  for (const runId of interrupted) observe({event: 'previous_round_interrupted', runId, durable: true});
  observe({event: 'service_ready', intervalMinutes: config.intervalMinutes, nextPeriodicAt: iso(state.nextPeriodicAt), probe});
  while (!shutdown.signal.aborted) {
    const now = Date.now();
    const due = takeDue(state, now, interval, probe ? 'simulation_probe' : undefined);
    if (!due) {
      await sleep(Math.min(30000, Math.min(state.nextPeriodicAt, state.extraWake?.at ?? Infinity) - now),
        undefined, {signal: shutdown.signal}).catch(error => { if (!shutdown.signal.aborted) throw error; });
      continue;
    }
    const run = {id: randomUUID(), ...due, startedAt: now, status: 'running'};
    state.runs = [...state.runs, run].slice(-100);
    await save();
    observe({event: 'round_started', runId: run.id, reason: run.reason, scheduledAt: iso(run.scheduledAt),
      nextPeriodicAt: iso(state.nextPeriodicAt)});
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(8 * 60000)]);
    try {
      await runGoal({config, directory, journalDirectory: path.resolve(stateDir, 'action-journal'),
        state, run, signal, save, observe, probe, allowsWrite});
      run.status = 'completed';
    } catch (error) {
      run.status = signal.aborted ? 'interrupted' : 'failed';
      run.error = errorDetail(error, run.stage, [config.model?.apiKey, config.relay?.aiKey, config.nightscout?.apiToken]);
    }
    run.finishedAt = Date.now();
    await save();
    observe({event: 'round_finished', runId: run.id, status: run.status, sessionId: run.sessionId,
      stage: run.stage, nextPeriodicAt: iso(state.nextPeriodicAt), extraAt: state.extraWake && iso(state.extraWake.at)});
    if (run.error) observe({event: 'round_error', runId: run.id, ...run.error});
    if (probe) return run.status === 'completed' ? 0 : 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = await main(); }
  catch (error) {
    console.error(JSON.stringify({event: 'service_failed', kind: error.code ?? error.name}));
    process.exitCode = 1;
  }
}
