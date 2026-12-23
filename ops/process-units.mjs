import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';

const valid = /^(legacy|[a-f0-9]{32})$/;
export class ProcessUnits {
  constructor({root, desiredFile, logDirectory, command, restartMs = 20000, stopMs = 30000}) {
    Object.assign(this, {root, desiredFile, logDirectory, command, restartMs, stopMs});
    this.desired = JSON.parse(fs.readFileSync(desiredFile, 'utf8'));
    this.records = new Map();
    this.closing = false;
    fs.mkdirSync(logDirectory, {recursive: true, mode: 0o700});
  }
  check(id) { if (!valid.test(id)) throw Error('Invalid agent identity'); }
  persist() {
    const tmp = this.desiredFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.desired) + '\n', {mode: 0o600});
    fs.renameSync(tmp, this.desiredFile);
  }
  async status(id) {
    this.check(id);
    const r = this.records.get(id);
    return {state: r?.state ?? 'inactive', detail: r?.detail ?? 'dead',
      enabled: this.desired[id] === true, pid: r?.child?.pid ?? null, restarts: r?.restarts ?? 0};
  }
  async statusMany(ids) { return new Map(await Promise.all(ids.map(async id => [id, await this.status(id)]))); }
  launch(id) {
    this.check(id);
    if (this.closing) throw Error('Service shutting down');
    const prior = this.records.get(id);
    if (prior?.child) return;
    if (prior?.timer) clearTimeout(prior.timer);
    const record = {state: 'activating', detail: 'start', restarts: prior?.restarts ?? 0};
    this.records.set(id, record);
    const relative = id === 'legacy' ? '' : `instances/${id}/`;
    const config = path.join(this.root, 'private', relative, 'goal.json');
    const state = path.join(this.root, 'private', relative, 'state');
    if (!this.command && !fs.existsSync(config)) {
      record.state = 'failed'; record.detail = 'missing-configuration';
      return;
    }
    if (!this.command) fs.mkdirSync(state, {recursive: true, mode: 0o700});
    const log = fs.openSync(path.join(this.logDirectory, id + '.log'), 'a', 0o600);
    const custom = typeof this.command === 'function' ? this.command(id) : null;
    const command = custom?.args ?? this.command ?? ['/usr/bin/flock', '--no-fork', '--nonblock', path.join(state, 'service.lock'),
      process.execPath, 'src/goal-service.mjs', config, state];
    let child;
    try {
      child = spawn(command[0], command.slice(1), {cwd: custom?.cwd ?? path.join(this.root, 'harness'),
        detached: true, stdio: ['ignore', log, log], env: {...process.env, ...custom?.env}});
    } finally { fs.closeSync(log); }
    record.child = child;
    const finished = (code, signal) => {
      if (record.finished) return;
      record.finished = true;
      record.child = null;
      record.state = code === 0 || record.stopping ? 'inactive' : 'failed';
      record.detail = record.state === 'inactive' ? 'dead' : 'failed';
      console.log(JSON.stringify({event: 'agent_exit', id, code, signal}));
      if (!this.closing && !record.stopping && this.desired[id] && code !== 0) {
        record.state = 'activating'; record.detail = 'auto-restart';
        record.timer = setTimeout(() => { record.restarts++; this.launch(id); }, this.restartMs);
      }
      record.resolveExit?.();
    };
    record.exit = new Promise(resolve => { record.resolveExit = resolve; });
    child.once('spawn', () => { if (!record.stopping) {record.state = 'active'; record.detail = 'running';} });
    child.once('error', () => finished(1, null));
    child.once('exit', finished);
  }
  async stop(id, force = false) {
    const r = this.records.get(id);
    if (!r) return;
    r.stopping = true;
    clearTimeout(r.timer);
    const child = r.child;
    if (!child) {r.state = 'inactive'; r.detail = 'dead'; return;}
    r.state = 'deactivating'; r.detail = force ? 'stop-sigkill' : 'stop-sigterm';
    const signalGroup = signal => { try { process.kill(-child.pid, signal); } catch (e) { if (e.code !== 'ESRCH') throw e; } };
    signalGroup(force ? 'SIGKILL' : 'SIGTERM');
    if (force) return r.exit;
    const timer = setTimeout(() => signalGroup('SIGKILL'), this.stopMs);
    try { await r.exit; } finally { clearTimeout(timer); }
  }
  async control(id, action) {
    this.check(id);
    if (this.closing) throw Error('Service shutting down');
    if (!['start', 'stop', 'kill'].includes(action)) throw Error('Unsupported action');
    this.desired[id] = action === 'start';
    this.persist();
    if (action === 'start') this.launch(id);
    else await this.stop(id, action === 'kill');
  }
  forget(id) {
    this.check(id);
    if (this.records.get(id)?.child || this.desired[id]) throw Error('Stop the agent before removing its entry');
    delete this.desired[id];
    this.persist();
    this.records.delete(id);
  }
  startEnabled() { for (const [id, enabled] of Object.entries(this.desired)) if (enabled) this.launch(id); }
  async close() {
    this.closing = true;
    await Promise.all([...this.records.keys()].map(id => this.stop(id)));
  }
}
