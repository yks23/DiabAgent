import {publishPersona} from './publish-persona.mjs';
import {randomUUID} from 'node:crypto';
import {mkdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {atomicWrite} from '../harness/src/goal-platform.mjs';
import {openFeedbackGoalClient} from './feedback-goal-client.mjs';
import {prepareGoalWorkspace, verifyGoalWorkspace} from './feedback-goal-verification.mjs';
import {reportExcerpt} from './feedback-goal-workspace.mjs';

const final = new Set(['completed', 'unchanged', 'failed']);
const legacyFailure = row => row.status === 'failed' && !row.goal && row.verified === undefined;
const goalObjective = '复现这条血糖 Agent 反馈描述的问题，修复对应源码，并以同一案例的修改前失败、修改后通过作为验收条件。';
const instructions = '读取此反馈专属目录中的案例和验收说明。在隔离副本中修改对应源码，提交可独立运行的验收条件。修复过程用简短中文记录可见的进展。完成候选修改后交付给独立验证器。';
const timestamp = () => new Date().toISOString();
const queued = id => ({id, status: 'queued', attempts: 0, files: [], summary: ''});
const failure = (status, message) => Object.assign(Error(message), {status});
const shorten = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
function event(job, phase, message, extra = {}) {
  return {at: timestamp(), attempt: job.attempts, phase, message, ...extra};
}
function milestone(job, phase, message, fields = {}) {
  return {...job, stage: message, ...fields, goal: {...job.goal, ...fields.goal,
    events: [...job.goal.events, event(job, phase, message, phase === 'verification' ? {verification: fields.goal.verification} : {})]}};
}
function appendNative(job, remote) {
  if (!remote.threadId || (job.goal.threadId && job.goal.threadId !== remote.threadId)) throw Error('修复会话编号与反馈不一致');
  const known = new Set(job.goal.events.map(row => row.nativeId).filter(Boolean));
  const updates = [];
  for (const item of remote.events ?? []) {
    if (!item.id || known.has(item.id) || !item.text) continue;
    known.add(item.id);
    updates.push(event(job, item.kind || 'agent', shorten(item.text, 1200), {
      nativeId: item.id, ...(item.at && {at: item.at}),
    }));
  }
  if (!updates.length && job.goal.threadId === remote.threadId && job.goal.status === remote.goalStatus) return job;
  return {...job, goal: {...job.goal, threadId: remote.threadId, status: remote.goalStatus,
    events: [...job.goal.events, ...updates]}};
}
function proof(result) {
  return {status: result.outcome, criterion: result.criterion, before: result.before, after: result.after, summary: result.summary};
}
function sufficient(result) {
  return result.passed === true && result.outcome === 'verified' && result.before?.passed === false &&
    result.after?.passed === true && /^[a-f0-9]{64}$/.test(result.before.fixtureHash ?? '') &&
    result.before.fixtureHash === result.after.fixtureHash && Boolean(result.criterion?.trim()) && result.changes?.length > 0 &&
    result.changes.every(change => typeof change.path === 'string' && change.diff?.includes('@@'));
}
function publicStatus(row) {
  const {id, status, summary, attempts, files, stage, verified, updatedAt, patchPath} = row;
  return {id, status, summary, attempts, files, stage, verified, updatedAt, patchPath, ...(legacyFailure(row) && {legacyFailure:true})};
}

export function openFeedbackWorker({root, runtime, modelFile, modelFileFor = () => modelFile, store,
  native = openFeedbackGoalClient(path.join(root, 'private/developer-bridge/console.sock')),
  prepare = prepareGoalWorkspace, verify = verifyGoalWorkspace, scanMs = 15000, pollMs = 2000, concurrency = 3}) {
  const directory = path.join(root, 'private/feedback-edits');
  const states = new Map(), tasks = new Map(), deferred = new Map();
  const startingGoals = new Map();
  const shutdown = new AbortController(), signal = shutdown.signal;
  let timer, scanning, requested = false, started = false;
  function home(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw failure(404, '反馈不存在');
    return path.join(directory, id);
  }
  async function load(id) {
    const file = path.join(home(id), 'status.json');
    const existing = states.get(id);
    if (existing) return existing;
    const row = await readFile(file, 'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return queued(id);
    });
    if (!states.has(id)) states.set(id, row);
    return states.get(id);
  }
  async function save(row) {
    const dir = home(row.id);
    await mkdir(dir, {recursive: true, mode: 0o700});
    const next = {...row, updatedAt: timestamp()};
    await atomicWrite(path.join(dir, 'status.json'), JSON.stringify(next));
    states.set(next.id, next);
    return next;
  }
  const delay = ms => sleep(ms, undefined, {signal});
  function beginGoal(previous) {
    const id = previous.id;
    if (startingGoals.has(id)) return startingGoals.get(id);
    const job = states.get(id) ?? previous;
    if (job.goal) return Promise.resolve(job);
    const events = legacyFailure(job) ? [event(job, 'legacy', '上次修复未完成：' + (job.summary || '旧任务执行失败'),
      {at: job.updatedAt || timestamp()})] : [];
    const next = {...job, status: 'running', step: 'prepare', attempts: (job.attempts || 0) + 1,
      round: 1, summary: '', verified: false, files: [], patchPath: undefined,
      goal: {objective: goalObjective, status: 'queued', events}};
    const saving = save(milestone(next, 'queued', '已为这条反馈建立独立修复任务')).finally(() => startingGoals.delete(id));
    startingGoals.set(id, saving);
    return saving;
  }
  function finish(job, success, summary) {
    return save(milestone(job, 'result', summary, {step: 'finish', disposition: success ? 'complete' : 'blocked', summary}));
  }
  function revision(job, text, manual = false) {
    const next = {...job, status: 'running', attempts: job.attempts + 1, round: manual ? 1 : job.round + 1,
      step: 'resume', resumeId: randomUUID(), resumeText: text, files: [], patchPath: undefined,
      verified: false, disposition: undefined, summary: '', goal: {...job.goal, verification: undefined}};
    return save(milestone(next, 'retry', manual ? '已重新启动此反馈的修复任务' : '将验证结果交回同一修复会话'));
  }
  async function process(id) {
    let job = await load(id);
    const dir = path.join(root, 'private/feedback-goals', id);
    let report;
    const getReport = async () => report ??= await store.get(id);
    if (!job.goal) job = await beginGoal(job);
    while (!signal.aborted && !final.has(job.status)) {
      switch (job.step) {
        case 'prepare':
          await prepare({root, runtime, dir, report: await getReport(), signal});
          job = await save(milestone(job, 'prepare', '已保存修改前源码和反馈案例', {step: 'start'}));
          break;
        case 'start':
        case 'resume': {
          const remote = job.step === 'start' ?
            await native.start(id, {objective: goalObjective, instructions}, signal) :
            await native.resume(id, {requestId: job.resumeId, text: job.resumeText}, signal);
          job = await save(milestone(appendNative(job, remote), 'agent', '修复子 Agent 正在处理', {
            step: 'watch', resumeText: undefined, resumeId: undefined}));
          break;
        }
        case 'watch': {
          const remote = await native.status(id, signal);
          let updated = appendNative(job, remote);
          if (updated.stage === '等待修复服务恢复') updated = milestone(updated, 'connection', '修复子 Agent 正在处理');
          if (updated !== job) job = await save(updated);
          if (remote.readyForVerification || remote.goalStatus === 'complete') {
            job = await save(milestone(job, 'handoff', '已提交候选修改', {step: 'capture'}));
          } else if (['blocked', 'usageLimited', 'budgetLimited','paused'].includes(remote.goalStatus) ||
              ['failed', 'interrupted'].includes(remote.turnStatus)) {
            job = await finish(job, false, shorten(remote.summary, 1000) || '修复会话已停止，未取得验证结果');
          } else await delay(pollMs);
          break;
        }
        case 'capture': {
          if (store.finalize && !(await store.finalize(id)).ready) {
            deferred.set(id, Date.now() + Math.min(10000, scanMs));
            if (job.stage !== '等待本轮会话结束') await save(milestone(job, 'capture', '等待本轮会话结束'));
            return;
          }
          report = await store.get(id);
          if (report.completion?.supplemented && !job.reviewedOutcome) {
            const latest = JSON.stringify(reportExcerpt(report), null, 2);
            const file = path.join(dir, 'candidate', 'REPORT.json');
            if (await readFile(file, 'utf8') !== latest || job.syncingOutcome) {
              if (!job.syncingOutcome) job = await save({...job, syncingOutcome: true});
              await atomicWrite(file, latest);
              job = await save(milestone(job, 'capture', '已补录同一轮后续结果，交由原修复会话复核', {
                reviewedOutcome: true, syncingOutcome: undefined, step: 'resume', resumeId: randomUUID(),
                resumeText: 'REPORT.json 已补入同一轮的后续结果，请在现有工作副本中复核原反馈及修改，然后重新交付独立验收。'}));
              break;
            }
          }
          job = await save(milestone(job, 'verify', '正在独立复验同一案例', {step: 'verify'}));
          break;
        }
        case 'verify': {
          const evidence = await getReport();
          const result = await verify({root, runtime, modelFile: await modelFileFor(evidence), dir, report: evidence, signal,
            onEvent: async ({phase, message}) => {
              if (!signal.aborted && message) job = await save(milestone(job, phase || 'verify', shorten(message, 1600)));
            }});
          signal.throwIfAborted();
          const passed = sufficient(result);
          const verification = {...proof(result), attempt: job.attempts, at: timestamp()};
          if (!passed && verification.status === 'verified') {
            verification.status = 'inconclusive';
            verification.summary = '验收结果缺少对应案例的前后证据或源码差异';
          }
          const verdict = verification.summary || (passed ? '案例复验通过' : '尚无充分的修复证据');
          job = await save(milestone(job, 'verification', verdict, {goal: {verification}}));
          if (passed) {
            const artifactDir = path.join(home(id), 'attempt-' + job.attempts);
            await mkdir(artifactDir, {recursive: true, mode: 0o700});
            const file = path.join(artifactDir, 'changes.json');
            await atomicWrite(file, JSON.stringify(result.changes));
            const publication = result.persona ? await publishPersona(path.join(runtime, 'profiles/dsh-native.cordis.yml'),
              result.persona.before, result.persona.after) : null;
            job = await finish({...job, files: result.changes.map(c => c.path), verified: true,
              patchPath: path.relative(root, file)}, true, publication ? verdict + "。" + publication : verdict);
          } else if (job.round < 3 && verification.status !== 'not_reproduced') {
            job = await revision(job, '独立复验反馈：' + JSON.stringify(verification).slice(0, 4500) +
              '。请根据失败原因修正候选或补齐验收材料，再次交付。保留已冻结的验收条件。');
          } else job = await finish(job, false, verdict);
          break;
        }
        case 'finish':
          if (job.goal.threadId) await native.finish(id, {status: job.disposition}, signal);
          job = await save({...job, status: job.disposition === 'complete' && job.verified ? 'completed' : 'failed',
            goal: {...job.goal, status: job.disposition}, step: undefined, stage: undefined});
          break;
        default: throw Error('修复任务状态无效');
      }
    }
  }
  async function recover(id, error) {
    if (signal.aborted) return;
    const job = await load(id);
    if ([502, 503, 504, 429].includes(error.status)) {
      deferred.set(id, Date.now() + Math.min(scanMs, 10000));
      if (job.stage !== '等待修复服务恢复') {
        if (job.goal) await save(milestone(job, 'connection', '等待修复服务恢复'));
        else await save({...job, stage: '等待修复服务恢复'});
      }
      return;
    }
    const summary = shorten(error.message, 300) || '处理此反馈时出错';
    // A persisted failure is retryable. A native thread already in flight is
    // stopped before releasing the job, without launching another thread.
    if (job.goal?.threadId && job.step !== 'finish') {
      await finish(job, false, summary);
      return;
    }
    await save(job.goal ? milestone(job, 'failed', summary, {status: 'failed', verified: false, summary}) :
      {...job, status: 'failed', verified: false, summary});
  }
  async function scan() {
    const ids = await store.pendingIds();
    for (const id of ids) {
      if (signal.aborted || tasks.size >= concurrency) break;
      if (tasks.has(id) || (deferred.get(id) || 0) > Date.now()) continue;
      const job = await load(id).catch(() => null);
      if (!job || (final.has(job.status) && !legacyFailure(job))) continue;
      const task = process(id).catch(error => recover(id, error)).catch(error => {
        console.error('Feedback goal storage:', error.code || error.name);
        deferred.set(id, Date.now() + scanMs);
      }).finally(() => { tasks.delete(id); notify(); });
      tasks.set(id, task);
    }
  }
  function notify() {
    if (!started || signal.aborted) return;
    requested = true;
    if (scanning) return;
    scanning = (async () => {
      while (requested && !signal.aborted) { requested = false; await scan(); }
    })().catch(error => console.error('Feedback goal queue:', error.code || error.name))
      .finally(() => { scanning = undefined; if (requested) notify(); });
  }
  const retries = new Map();
  return {
    start() {
      if (started || signal.aborted) return;
      started = true;
      timer = setInterval(notify, scanMs); timer.unref(); notify();
    },
    notify,
    async status(id) { return publicStatus(await load(id)); },
    async goal(id) { return (await load(id)).goal; },
    retry(id) {
      if (retries.has(id)) return retries.get(id);
      const task = (async () => {
        const old = await load(id);
        if (!final.has(old.status)) return publicStatus(old);
        if (legacyFailure(old)) {
          const next = await beginGoal(old);
          notify();
          return publicStatus(next);
        }
        if (old.status !== 'failed' && old.goal) throw failure(409, '已验证的反馈已完成');
        if (tasks.has(id)) await tasks.get(id);
        deferred.delete(id);
        if (old.goal?.threadId && old.goal.verification?.status === 'not_reproduced') {
          const next = await save(milestone({...old, attempts:old.attempts + 1}, 'retry', '正在重新核对原反馈与已保存的修改', {
            step:'verify', status:'running', round:1, disposition:undefined, summary:'', verified:false,
            goal:{verification:undefined},
          }));
          notify();
          return publicStatus(next);
        }
        const next = old.goal?.threadId ?
          await revision(old, '用户请求重新处理原反馈。请复查上次验证结果并修复，再交付相同案例复验。', true) :
          old.goal ? await save(milestone({...old, attempts: old.attempts + 1}, 'retry', '重新准备该反馈的修复环境', {
            step: 'prepare', status: 'running', round: 1, verified: false, summary: ''})) :
          await save({...queued(id), attempts: old.attempts,
            legacyCandidate: old.legacyCandidate ?? (!old.goal && old.status === 'completed' ? publicStatus(old) : undefined)});
        notify();
        return publicStatus(next);
      })().finally(() => retries.delete(id));
      retries.set(id, task);
      return task;
    },
    async legacy(id) {
      const legacy = (await load(id)).legacyCandidate;
      if (!legacy) return;
      const changes = JSON.parse(await readFile(path.join(home(id), 'attempt-' + legacy.attempts, 'changes.json'), 'utf8'));
      return {processing: legacy, changes, patchPath: legacy.patchPath};
    },
    async changes(id) {
      const state = await load(id);
      if (state.status !== 'completed') return [];
      return JSON.parse(await readFile(path.join(home(id), 'attempt-' + state.attempts, 'changes.json'), 'utf8'));
    },
    async close() {
      clearInterval(timer); shutdown.abort();
      await scanning; await Promise.allSettled([...tasks.values()]);
    },
  };
}
