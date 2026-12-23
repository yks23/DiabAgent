#!/usr/bin/env node
import path from 'node:path';
import {mkdir} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';
import {resolveDshHome} from '@deepseek-ai/dsh-home-paths';
import {configFile, readJson, validateGoalConfig} from '../src/dsh-goal-config.mjs';
import {atomicWrite} from '../src/goal-platform.mjs';
import {connectDsh} from './dsh-session-client.mjs';

const usage = [
  'npm run session -- list | resume [session-id] | send [session-id] -- <message>',
  'npm run session -- configure [--workspace PATH] [--session ID] [--scan-seconds N]',
  '                             [--time-zone IANA] [--daily-review HH:mm|off]',
].join('\n');
const tty = process.stdin.isTTY && process.stdout.isTTY;
const content = message => message?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');

function show(event) {
  if (event?.type !== 'user/message' && event?.type !== 'assistant/message') return;
  if (event.surfaceOp && event.surfaceOp !== 'append') return;
  const data = event.data;
  const text = content(data.message ?? data);
  if (text) console.log(`${event.type === 'user/message' ? '›' : 'Agent:'} ${text}`);
}

async function configure(args) {
  const {values} = parseArgs({args, options: Object.fromEntries(
    ['workspace', 'session', 'scan-seconds', 'time-zone', 'daily-review'].map(key => [key, {type: 'string'}]))});
  const file = configFile();
  const config = await readJson(file, {});
  const keys = {'workspace': 'workspace', 'session': 'sessionId', 'scan-seconds': 'scanSeconds',
    'time-zone': 'timeZone', 'daily-review': 'dailyReview'};
  for (const [key, value] of Object.entries(values)) {
    config[keys[key]] = key === 'scan-seconds' ? Number(value) :
      key === 'daily-review' && value === 'off' ? null :
      key === 'workspace' ? path.resolve(value) : value;
  }
  validateGoalConfig(config);
  await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  await atomicWrite(file, JSON.stringify(config, null, 2) + '\n');
  console.log('配置已保存。下次启动 DSH Web 时生效。', file);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['help', '-h', '--help'].includes(command)) {console.log(usage); return;}
  if (command === 'configure') {await configure(args); return;}
  if (!['list', 'resume', 'send'].includes(command)) throw Error(usage);
  if (!process.env.DSH_WEB_URL) throw Error('Set DSH_WEB_URL to the startup URL shown by dsh web');
  const client = await connectDsh(process.env.DSH_WEB_URL);
  if (command === 'list') {
    if (args.length) throw Error(usage);
    for (const item of (await client.list()).items.filter(item => !item.parentSessionId)) {
      console.log(item.sessionId, item.projections?.title ?? '', item.running ? 'running' : 'idle');
    }
    return;
  }
  let sessionId = args[0]?.startsWith('session-') ? args.shift() : null;
  if (!sessionId) {
    const file = path.join(resolveDshHome(), 'glucose', 'wake.json');
    sessionId = (await readJson(file, {})).sessionId;
  }
  if (!sessionId) throw Error('Provide a session ID from the list command');
  if (command === 'send') {
    if (args[0] === '--') args.shift();
    const text = args.join(' ').trim();
    if (!text) throw Error(usage);
    await client.send(sessionId, text);
    console.log('已提交到 DSH 会话', sessionId);
    return;
  }
  if (args.length) throw Error(usage);
  const session = client.follow(sessionId, frame => {
    if (frame.type === 'snapshot') {
      for (const record of frame.records) if (record.type === 'event') show(record.event);
    } else if (frame.type === 'event') show(frame.event);
  });
  let input;
  try {
    await session.ready;
    console.log(sessionId);
    input = createInterface({input: process.stdin, output: process.stdout, terminal: tty});
    if (tty) console.log('输入消息按回车。/exit 退出。');
    const write = (async () => {
      for await (const line of input) {
        if (line.trim() === '/exit') return;
        if (line.trim() === '/compact') {
          const result = await client.command(sessionId, '/compact');
          console.log(result.result?.text ?? JSON.stringify(result));
          continue;
        }
        if (line.trim()) await client.send(sessionId, line);
      }
    })();
    const error = await Promise.race([write, session.closed]);
    if (error) throw error;
  } finally {
    input?.close();
    session.close();
  }
}

main().catch(error => {console.error(error.message); process.exitCode = 1;});
