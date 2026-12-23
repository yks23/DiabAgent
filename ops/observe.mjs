import fs from 'node:fs';
const root = '/service';
const config = JSON.parse(fs.readFileSync(root + '/private/goal.json'));
const state = JSON.parse(fs.readFileSync(root + '/private/state/' + config.stateRevision + '/goal.json'));
const summary = {at: new Date().toISOString(), runCount: state.runs.length, nextPeriodicAt: state.nextPeriodicAt,
  runs: state.runs.slice(-3).map(r => ({id: r.id, status: r.status, reason: r.reason,
    startedAt: r.startedAt, finishedAt: r.finishedAt, stage: r.stage, sessionId: r.sessionId,
    actions: (r.simulationActions ?? []).map(a => ({tool: a.tool, status: a.receipt?.status}))}))};
console.log(JSON.stringify(summary));
fs.writeFileSync(root + '/ops/LAST-OBSERVATION.json', JSON.stringify(summary, null, 2) + '\n', {mode: 0o600});
