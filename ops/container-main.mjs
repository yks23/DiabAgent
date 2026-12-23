import fs from 'node:fs';
import {createServer} from 'node:http';
import path from 'node:path';
import {setGlobalProxyFromEnv} from 'node:http';
import {createGoalConsole, testRelayConnection} from '../harness/src/goal-console.mjs';
import {ProcessUnits} from './process-units.mjs';
import {openNativeAgents} from './native-agents.mjs';
import {atomicWrite} from '../harness/src/goal-platform.mjs';
import {openCodeEdits, validatePersonaEdit} from './code-edits.mjs';
import {openAgentFeedbackStore} from './agent-feedback-store.mjs';
import {openFeedbackWorker} from './feedback-worker.mjs';
import {openDeveloperSessionClient} from '../harness/src/developer-session-link.mjs';

process.umask(0o077);
const root = '/service';
const units = new ProcessUnits({root, desiredFile: root + '/ops/desired.json', logDirectory: root + '/ops/logs'});
const accessKey = fs.readFileSync(root + '/private/console-key', 'utf8').trim();
const publicHost = 'diabagent.example.com';
const deployment = JSON.parse(fs.readFileSync(root + '/ops/native-externals.json', 'utf8'));
process.env.SWEET_TEST_DEVICE_BINDINGS = fs.readFileSync(root + '/ops/test-device-bindings.json', 'utf8');
const liveHome = path.join(root, deployment.defaultsHome);
setGlobalProxyFromEnv({...process.env, ...JSON.parse(fs.readFileSync(liveHome + '/network.json', 'utf8'))});
const runtime = root + '/private/native-runtime';
const personaFile = path.join(runtime, 'profiles/dsh-native.cordis.yml');
let syncing = false;
async function syncPersonaProfiles() {
  if (syncing) return;
  syncing = true;
  try {
    const current = await fs.promises.readFile(personaFile, 'utf8');
    for (const relative of deployment.personaProfiles ?? []) {
      const file = path.join(root, relative);
      const previous = await fs.promises.readFile(file, 'utf8');
      if (previous === current) continue;
      validatePersonaEdit(previous, current);
      await atomicWrite(file, current);
    }
  } catch (error) { console.error('提示词同步失败', error.message); }
  finally { syncing = false; }
}
await syncPersonaProfiles();
fs.watchFile(personaFile, {interval: 500, persistent: false}, syncPersonaProfiles);
const nativeAgents = await openNativeAgents(root, liveHome, runtime,
  relay => testRelayConnection(relay, fetch, {requireIdentity: true}), deployment);
const codeEdits = openCodeEdits({root, runtime, modelFile: liveHome + '/model.json'});
const store = await openAgentFeedbackStore({root, nativeAgents});
const worker = await openFeedbackWorker({root, runtime, store,
  modelFileFor: report => path.join(nativeAgents.home(report.agentId), 'model.json')});
const developerSessions = openDeveloperSessionClient(path.join(root, 'private/developer-bridge/console.sock'));
const live = createGoalConsole({root: root + '/private', accessKey, units, publicHost, dshHome: liveHome,
  nativeAgents, codeEdits, developerSessions, agentFeedback: {store, worker, developerSessions}});
const aliases = new Map(Object.entries(deployment.aliases ?? {}));
const server = createServer({requestTimeout: 120000, headersTimeout: 66000, keepAliveTimeout: 65000, maxHeaderSize: 8192}, (req, res) => {
  const pathname = req.url.split('?')[0];
  const alias = pathname.match(/^\/agent-console\/([a-z0-9-]+)\/?$/);
  const agent = alias && aliases.get(alias[1]);
  if (agent) {
    res.writeHead(307, {Location: '/agent-console/?agent=' + encodeURIComponent(agent)});
    return res.end();
  }
  live.emit('request', req, res);
});
server.listen(18449, '0.0.0.0', () => {
  console.log(JSON.stringify({event: 'console_ready', port: 18449}));
  units.startEnabled();
  nativeAgents.start();
  // Complete captures for reports submitted during a turn.
  let capturing = false;
  const capture = async () => {
    if (capturing) return;
    capturing = true;
    try {
      for (const id of await store.pendingIds()) await store.finalize(id).catch(() => {});
    } finally { capturing = false; }
  };
  const timer = setInterval(() => capture().catch(console.error), 30000);
  timer.unref();
});
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  await Promise.all([units.close(), nativeAgents.close(), worker.close()]);
  process.exit(0);
});
