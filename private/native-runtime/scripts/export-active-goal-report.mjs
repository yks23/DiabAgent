import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

const [config, stateRoot, output] = process.argv.slice(2);
if (!config || !stateRoot || !output) {
  console.error('Usage: node export-active-goal-report.mjs CONFIG STATE_ROOT REPORT.json');
  process.exit(2);
}
const {stateRevision} = JSON.parse(await readFile(config, 'utf8'));
if (stateRevision !== undefined && !/^[a-f0-9]{32}$/.test(stateRevision)) throw Error('Invalid revision');
const stateDir = path.resolve(stateRoot, stateRevision ?? '');
const state = JSON.parse(await readFile(path.join(stateDir, 'goal.json'), 'utf8'));
const recent = (state.runs ?? []).filter(run => run.sessionId).slice(-5);
const origin = recent[0]?.startedAt;
const rounds = recent.map(run => ({
  minute: (run.startedAt - origin) / 60000, startedAt: run.startedAt, runId: run.id, sessionId: run.sessionId,
  reason: run.reason, status: run.status, reply: run.text, input: {decisionFacts: {cgm: run.decisionFacts?.cgm}},
}));
await writeFile(output, JSON.stringify({kind: 'live', scenario: '当前线上 Agent · 最近 5 轮', stateDir, rounds}), {mode: 0o600});
