import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';

async function main() {
  const args = process.argv.slice(2);
  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const resume = args[0] === 'resume';
  const selector = resume ? args[1] : undefined;
  const [address, keyFile, agent = 'legacy', ...extra] = args.slice(resume ? 2 : 0);
  if (!address || !keyFile || extra.length || !/^(?:legacy|[a-f0-9]{32})$/.test(agent) ||
      (resume && !/^(?:latest|(?:session-)?[a-f0-9]{32})$/.test(selector ?? ''))) {
    throw Error('Usage: node goal-chat.mjs [resume SESSION_ID|latest] CONSOLE_URL CONSOLE_KEY_FILE [AGENT_ID]');
  }
  const expectedSessionId = resume && selector !== 'latest'
    ? (selector.startsWith('session-') ? selector : 'session-' + selector) : undefined;
  const base = new URL(address.endsWith('/') ? address : address + '/');
  if (base.username || base.password || base.search || base.hash ||
      !(base.protocol === 'https:' || base.protocol === 'http:' && base.hostname === '127.0.0.1')) {
    throw Error('Use an HTTPS Console URL or local HTTP via 127.0.0.1.');
  }
  let cookie;
  const request = async (route, payload) => {
    const response = await fetch(new URL('api/' + route, base), {redirect: 'error', signal: AbortSignal.timeout(15000),
      ...(payload ? {method: 'POST', body: JSON.stringify(payload)} : {}),
      headers: {Origin: base.origin, 'X-Sweet-Console': '1', 'Content-Type': 'application/json',
        ...(cookie ? {Cookie: cookie} : {})}});
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw Error(body?.error ?? ('Console HTTP ' + response.status + ' · ' + route));
    }
    if (route === 'login') cookie = response.headers.get('set-cookie')?.split(';')[0];
    return response.json();
  };

  await request('login', {key: (await readFile(keyFile, 'utf8')).trim()});
  const agentRoute = 'agents/' + agent;
  const current = await request(agentRoute);
  const currentId = current.currentSessionId ?? current.lastRun?.sessionId;
  if (resume && current.sessionResume !== true) throw Error('此工作台版本尚未提供会话恢复入口。');
  if (expectedSessionId && expectedSessionId !== currentId) {
    throw Error(`该 Agent 当前会话为 ${currentId ?? '未启动'}，指定会话未接入。`);
  }
  console.log(terminal ? `已连接 ${currentId ?? current.name}`
    : `Agent · ${current.name} · DSH ${currentId ?? '未启动会话'}`);
  if (resume && currentId) {
    const events = new Map((current.patientEvents ?? []).map(event => [event.id, event.text]));
    const history = (current.runs ?? []).filter(run => run.sessionId === currentId && run.text).slice(0, 3).reverse();
    for (const run of history) {
      for (const id of run.patientEventIds ?? []) {
        if (events.has(id)) console.log((terminal ? '你：' : '用户 · ') + events.get(id));
      }
      console.log(terminal ? 'Agent：' + run.text.trim()
        : `Agent · ${run.reason} · ${new Date(run.startedAt).toISOString()}\n${run.text}`);
    }
  }
  const input = createInterface({input: process.stdin, output: terminal ? process.stdout : undefined,
    terminal, prompt: '你：'});
  try {
    if (terminal) input.prompt();
    for await (const line of input) {
      const text = line.trim();
      if (text === '/exit') break;
      if (!text) { if (terminal) input.prompt(); continue; }
      const eventRoute = agentRoute + '/patient-events';
      const {eventId} = await request(eventRoute, {kind: 'request', occurredAt: new Date().toISOString(), text, expectedSessionId});
      if (!terminal) console.log('已入队 · ' + eventId);
      const deadline = Date.now() + 10 * 60000;
      const waiting = terminal ? setTimeout(() => console.log('正在等答复…'), 2500) : undefined;
      let receipt;
      try {
        do {
          receipt = await request(eventRoute + '/' + eventId);
          if (['completed', 'session_changed'].includes(receipt.status)) break;
          await sleep(1500);
        } while (Date.now() < deadline);
      } finally {
        clearTimeout(waiting);
      }
      if (receipt.status === 'session_changed') {
        throw Error('指定会话已轮换，这条消息未进入模型。可用 resume latest 进入当前 Agent。');
      }
      if (receipt.status === 'completed') {
        console.log(terminal ? 'Agent：' + receipt.reply.trim()
          : `DSH ${receipt.sessionId} · 轮次 ${receipt.runId}\n${receipt.reply}`);
      } else {
        console.log(terminal ? '暂未收到答复，可以稍后重连查看。'
          : '当前状态 · ' + receipt.status + ' · 消息仍可在看板查看。');
      }
      if (terminal) input.prompt();
    }
  } finally { input.close(); }
}

try { await main(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
