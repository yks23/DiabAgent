import assert from 'node:assert/strict';
import fs from 'node:fs';

const origin = 'https://diabagent.example.com';
const prefix = origin + '/agent-console';
const root = process.env.SWEET_VERIFY_ROOT ?? '/service';
const key = fs.readFileSync(root + '/private/console-key', 'utf8').trim();
const request = (url, options = {}) => fetch(url, {...options, signal: options.signal ?? AbortSignal.timeout(20000)});
const statuses = {};
for (const path of ['/aapsserver/health', '/aapsserver/docs', '/aapssim/health', '/aapssim/docs',
  '/agent-console/', '/agent-console/console.js', '/agent-console/console.css']) {
  const response = await request(origin + path);
  assert.equal(response.status, 200, path);
  await response.arrayBuffer();
  statuses[path] = response.status;
}
assert.equal((await request(prefix + '/api/agents')).status, 401);
const login = await request(prefix + '/api/login', {method: 'POST', headers: {
  'Content-Type': 'application/json', Origin: origin, 'X-Sweet-Console': '1'}, body: JSON.stringify({key})});
assert.equal(login.status, 200);
const cookie = login.headers.get('set-cookie').split(';')[0];
assert(login.headers.get('set-cookie').includes('Secure'));
const response = await request(prefix + '/api/agents', {headers: {Cookie: cookie}});
assert.equal(response.status, 200);
const data = await response.json();
const list = Array.isArray(data) ? data : data.agents;
assert(Array.isArray(list));
const detail = await request(prefix + '/api/agents/legacy', {headers: {Cookie: cookie}});
assert.equal(detail.status, 200);
const agent = await detail.json();
const source = JSON.parse(fs.readFileSync(root + '/private/goal.json'));
assert.equal(agent.intervalMinutes, source.intervalMinutes);
assert.equal(agent.modelName, source.model.model);
const abort = new AbortController();
const started = Date.now();
const live = await request(prefix + '/api/agents/live', {headers: {Cookie: cookie}, signal: abort.signal});
assert.equal(live.status, 200);
assert(live.headers.get('content-type').includes('text/event-stream'));
const timer = setTimeout(() => abort.abort(), 10000);
const reader = live.body.getReader();
let text = '';
try {
  while (!text.includes('event: agents')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += new TextDecoder().decode(chunk.value);
  }
} finally {clearTimeout(timer); abort.abort();}
assert(text.includes('event: agents'), 'SSE agent update not received');
const report = {at: new Date().toISOString(), statuses, unauthorizedDenied: true,
  originalKeyLogin: true, agentCount: list.length, state: agent.system,
  intervalMinutes: agent.intervalMinutes, model: agent.modelName,
  sseFirstSnapshotMs: Date.now() - started, historicalRunsVisible: agent.runs.length};
fs.writeFileSync(root + '/ops/PUBLIC-VERIFICATION.json', JSON.stringify(report, null, 2) + '\n', {mode: 0o600});
console.log(JSON.stringify(report));
