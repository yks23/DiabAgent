import {readFile, readdir, stat} from 'node:fs/promises';
import path from 'node:path';

const read = file => readFile(file, 'utf8').then(JSON.parse);
async function entries(directory) {
  try { return await readdir(directory, {withFileTypes: true}); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export async function readDeviceWriteHistory({homes, archive, workspaceId, baseUrl, deviceId, before, actor, manualHome, receipts, summarizeSince, readAudit, readTurns}) {
  const archived = await Promise.all((await entries(archive)).filter(row => row.isDirectory()).map(async row => {
    const home = path.join(archive, row.name);
    const meta = await read(path.join(home, 'agent.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (meta?.workspaceId !== workspaceId) return null;
    const bound = meta.connection;
    if (bound && (bound.deviceId !== deviceId || (baseUrl && bound.baseUrl.replace(/\/+$/, '') !== baseUrl.replace(/\/+$/, '')))) return null;
    return {...meta, id: meta.agentId ?? row.name.replace(/-\d{13}$/, ''), home};
  }));
  const sources = [...homes, ...archived.filter(Boolean)];
  const actors = Array.from(new Map(sources.map(agent => [agent.id, {id: agent.id, name: agent.name}])).values());
  const displayName = agent => actors.some(other => other.id !== agent.id && other.name === agent.name)
    ? agent.name + ' · ' + agent.id.slice(-6) : agent.name;
  const turns = readTurns && Promise.all(sources.map(async agent => {
    try {
      const events = await readTurns(agent.home, summarizeSince);
      return {events: events.map(event => ({...event, key: (agent.id ?? '') + ':' + event.key, agent: displayName(agent), agentId: agent.id})), complete: true};
    } catch { return {events: [], complete: false}; }
  }));
  const journals = manualHome ? [...sources, {home: manualHome}] : sources;
  const rows = await Promise.all(journals.map(async agent => {
    const journal = path.join(agent.home, 'glucose', 'relay-requests');
    const files = (await entries(journal)).filter(row => row.isFile() && /^[a-f0-9-]{36}\.json$/.test(row.name));
    const records = [];
    for (const row of files) {
      const file = path.join(journal, row.name);
      const record = await read(file).catch(error => {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      });
      if (!record || (record.audit?.deviceId && record.audit.deviceId !== deviceId)) continue;
      const receipt = record.receipt ?? record;
      const audit = record.audit;
      const at = audit?.at ?? (await stat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      }))?.mtimeMs;
      if (!Number.isFinite(at)) continue;
      records.push({
        key: String(Math.trunc(at)).padStart(15, '0') + '-' + row.name.slice(0, -5),
        at, workspaceId, deviceId: audit?.deviceId ?? deviceId,
        clientRequestId: row.name.slice(0, -5), sessionId: agent.id ? audit?.sessionId ?? null : null,
        agentId: audit?.source === 'agent' ? agent.id ?? null : null,
        agent: audit?.source === 'agent' ? agent.name ?? null : null,
        toolCallId: audit?.toolCallId ?? null, turn: audit?.turn ?? null,
        operator: audit?.source === 'manual' ? audit.operator ?? null : null,
        code: receipt.code ?? null, tool: typeof audit?.tool === 'string' ? audit.tool : null,
        source: audit?.source ?? null, parameters: audit?.parameters ?? {},
        status: receipt.status ?? 'unverified', operationId: receipt.operationId ?? null,
      });
    }
    return records;
  }));
  const sorted = rows.flat().filter(row => (!before || row.key < before) &&
    (!actor || (actor.startsWith('agent:') ? row.agentId === actor.slice(6) : actor === 'manual' ? row.source !== 'agent' : row.source === actor)))
    .sort((a, b) => b.key.localeCompare(a.key));
  const summary = Number.isFinite(summarizeSince);
  const relevant = summary ? sorted.filter(row => row.at >= summarizeSince && (turns || row.source === 'agent')) : sorted.slice(0, 60);
  const commands = relevant.filter(row => row.operationId);
  if (commands.length) {
    const audit = await readAudit?.().catch(() => null);
    for (const row of commands) {
      const logs = audit?.device_id === deviceId && Array.isArray(audit.logs)
        ? audit.logs.filter(log => log?.command_id === row.operationId) : [];
      const success = logs.find(log => ['success', 'executed'].includes(log.action));
      const failure = logs.find(log => ['failed', 'error', 'rejected'].includes(log.action));
      let observed;
      if (logs.some(log => log.device_id != null && log.device_id !== deviceId) || (success && failure)) {
        observed = {status: 'unverified', code: 'audit_conflict'};
      } else if (success || failure) {
        const at = Date.parse((success ?? failure).timestamp);
        observed = {status: success ? 'succeeded' : 'failed', ...(Number.isFinite(at) && {receiptAt: at})};
      }
      const verified = receipts ? await receipts.reconcile(row.operationId, observed) : observed;
      if (verified) Object.assign(row, verified);
    }
  }
  if (summary) {
    const dose = summarizeDose(relevant, summarizeSince);
    if (!turns) return dose;
    const sessions = await turns;
    const writes = relevant.map(({key, at, agent, agentId, sessionId, turn, toolCallId, operator, source, tool, parameters, status, operationId, clientRequestId}) =>
      ({key, at, agent: agentId ? displayName({id: agentId, name: agent}) : null, agentId, sessionId, turn, toolCallId,
        operator: operator?.name ?? null, source, tool, parameters, status, operationId, clientRequestId}));
    const actions = writes.filter(row => row.source === 'agent');
    return {dose, activity: {turns: sessions.flatMap(source => source.events), actions, otherActions:writes.filter(row => row.source !== 'agent'),
      turnsComplete: sessions.every(source => source.complete)}};
  }
  const items = relevant;
  return {items, actors, next: sorted.length > items.length ? items.at(-1).key : null};
}

export function summarizeDose(rows,since){
  let bolusU=0, extendedU=0, basalChanges=0, pending=0;
  const seen=new Set();
  for(const row of rows){
    if(row.at<since||row.source!=='agent')continue;
    const bolus=['aaps_bolus','aaps_extended_bolus'].includes(row.tool);
    if(!bolus&&!['aaps_temp_basal_absolute','aaps_temp_basal_percent','aaps_cancel_temp_basal'].includes(row.tool))continue;
    if(row.status!=='succeeded'){
      if(['pending','unverified'].includes(row.status))pending++;
      continue;
    }
    const key=row.operationId??row.key;
    if(seen.has(key))continue;
    seen.add(key);
    if(!bolus){basalChanges++;continue;}
    const units=row.parameters.insulinU;
    if(!Number.isFinite(units)||units<=0)continue;
    if(row.tool==='aaps_bolus')bolusU+=units;else extendedU+=units;
  }
  return {bolusU,extendedU,basalChanges,pending};
}
