import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createTurnReader} from './chart-turns.mjs';
import {readDeviceWriteHistory} from './device-write-history.mjs';
import {observedPair, clusterActivity, chartTime} from '../harness/goal-console/chart-activity.js';

test('each turn has one marker across incremental reads and a partial append', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'chart-turns-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const now = Date.now();
  const folder = path.join(home, 'sessions', 'bucket', 'session-' + 'a'.repeat(32));
  await mkdir(folder, {recursive: true});
  const file = path.join(folder, 'session.v4.jsonl');
  const record = (type, time, data) => JSON.stringify({type,time,data});
  await writeFile(file, [
    record('turn/start',now-90000000,{turn:0}),
    record('turn/start',now-1000,{turn:1}),
    record('tool/call',now-900,{turn:1,name:'set_next_wake'}),
    '',
  ].join('\n'));
  const read = createTurnReader(), since = now-86400000;
  const initial = await read(home, since);
  assert.equal(initial.length, 1);
  assert.equal(initial[0].turn, 1);
  assert.equal(initial[0].status, 'open');
  const ending = record('turn/end', now, {turn:1, reason:{kind:'completed'}});
  await appendFile(file, ending.slice(0,21));
  assert.deepEqual(await read(home,since),initial);
  await appendFile(file, ending.slice(21) + '\n');
  const final = await Promise.all([read(home,since),read(home,since)]);
  assert.deepEqual(final[0],final[1]);assert.equal(final[0].length,1);
  assert.equal(final[0][0].finishedAt,now);assert.equal(final[0][0].status,'completed');
});

test('workspace markers include archived assistants, keep manual commands separate and exclude other bindings, and use verified receipts', async t => {
  const root = await mkdtemp(path.join(tmpdir(),'chart-commands-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const now = Date.now();
  async function agent(home, source, id, bound='pump') {
    await mkdir(path.join(home,'glucose/relay-requests'),{recursive:true});
    await writeFile(path.join(home,'agent.json'),JSON.stringify({workspaceId:'workspace', name:'助手', connection:{baseUrl:'https://t',deviceId:bound}}));
    await writeFile(path.join(home,'glucose/relay-requests', id.repeat(8)+'-0000-0000-0000-000000000000.json'),
      JSON.stringify({audit:{at:now-60000,sessionId:'s',deviceId:bound,source,tool:'aaps_bolus',parameters:{insulinU:1}},receipt:{operationId:'cmd_'+id,status:'pending'}}));
  }
  const current=path.join(root,'current'), archive=path.join(root,'archive');
  await agent(current,'manual','1');await agent(path.join(archive,'old'),'agent','2');await agent(path.join(archive,'other'),'agent','3','other');
  const data=await readDeviceWriteHistory({homes:[{id:'current',name:'当前助手',home:current}],archive,workspaceId:'workspace',baseUrl:'https://t',deviceId:'pump',
    summarizeSince:now-86400000,readAudit:async()=>({device_id:'pump',logs:[{command_id:'cmd_2',action:'executed'}]}),
    readTurns:async()=>[{key:'session:1',turn:1,at:now-70000,status:'completed'}]});
  assert.equal(data.activity.turns.length,2);assert.equal(new Set(data.activity.turns.map(t=>t.key)).size,2);
  assert.equal(data.activity.actions.length,1);assert.equal(data.activity.actions[0].status,'succeeded');assert.equal(data.dose.bolusU,1);
  assert.equal(data.activity.otherActions.length,1);assert.equal(data.activity.otherActions[0].source,'manual');assert.equal(data.activity.actions[0].operationId,'cmd_2');
});

test('the glucose comparison uses real nearby samples and keeps missing or future values distinct',()=>{
  const m=60000, at=100*m, p=(mins,mmolL)=>({at:at+mins*m,mmolL});
  const points=[p(-15,7),p(-3,8),p(1,9),p(58,6),p(64,8)];
  assert.deepEqual(observedPair(points,at,at+70*m),{baseline:points[1],followup:points[3],pending:false});
  assert.equal(observedPair(points,at,at+50*m).pending,true);
  assert.equal(observedPair([points[0],p(68,8)],at,at+70*m).followup,null);
  assert.equal(observedPair([points[0]],at,at+70*m).baseline,undefined);
  assert.deepEqual(clusterActivity([{at:10},{at:10},{at:12},{at:90}],0,100,100).map(g=>g.rows.length),[3,1]);
});

test('simulated events move by only the clock jumps that occurred after each event', () => {
  const jumps = [{wallAt: 1000, jumpMs: 300}, {wallAt: 1400, jumpMs: 500}];
  assert.equal(chartTime(900, jumps), 100);
  assert.equal(chartTime(1000, jumps), 500);
  assert.equal(chartTime(1500, jumps), 1500);
  assert.equal(chartTime(900), 900);
});

test('chart lanes show assistant actions and rounds, and classify device reports with user manual actions',async()=>{
  const {chartEvents,chartActor,activityLane}=await import('../harness/goal-console/chart-activity.js');
  const {treatmentOrigin}=await import('../private/native-runtime/src/dsh-device-trend.mjs');
  const time=Date.now(), action={key:'a',at:time,source:'agent',agent:'值班助手',operationId:'cmd_A',tool:'aaps_bolus'};
  const manual={...action,key:'m',operationId:'cmd_M',source:'manual'};
  const unknown={...action,key:'u',operationId:'cmd_U',source:null};
  const trend={insulin:[{at:time,insulinU:1,actor:'unknown',operationId:'cmd_A'},
    {at:time,insulinU:1,actor:'unknown'}, {at:time,actor:'loop',operationId:'cmd_A'}],
    basal:[{at:time,operationId:'cmd_A'},{at:time,actor:'manual'}]};
  const rows=chartEvents({actions:[action],otherActions:[manual,unknown],turns:[]},trend);
  const actors=(kind)=>rows.filter(r=>r.kind===kind).map(chartActor).sort();
  assert.deepEqual(actors('action'),['助手 · 值班助手','用户手动','用户手动'].sort());
  assert.deepEqual(actors('insulin'),['用户手动','用户手动','用户手动'].sort());
  assert.deepEqual(actors('basal'),['用户手动','用户手动'].sort());
  assert.equal(activityLane(rows.find(row => row.kind === 'action' && row.source === null)), 'manual');
    assert.equal(activityLane(rows.find(row => row.kind === 'basal' && row.actor === 'manual')), 'manual');
  assert.deepEqual(treatmentOrigin({app:'AAPS',type:'NORMAL',isSMB:false}),{actor:'unknown'});
  assert.deepEqual(treatmentOrigin({isSMB:true}),{actor:'loop'});
  assert.equal(treatmentOrigin({isSMB:true,isManual:true}).actor,'unknown');
  assert.equal(treatmentOrigin({source:'nightscout',origin:'user'}).actor,'manual');
  assert.equal(chartEvents(null,trend).length,5);
});

test('workspace request IDs identify the operator without assigning unlinked pump records to a person', async () => {
  const {chartEvents, chartActor, activityLane} = await import('../harness/goal-console/chart-activity.js');
  const {treatmentOrigin} = await import('../private/native-runtime/src/dsh-device-trend.mjs');
  const clientRequestId = '11111111-aaaa-aaaa-aaaa-000000000001';
  const source = treatmentOrigin({client_request_id: clientRequestId.toUpperCase()});
  assert.equal(source.clientRequestId, clientRequestId);
  const manual = {at: 10, tool: 'aaps_bolus', source: 'manual', operator: '小李', clientRequestId, operationId: 'cmd_M'};
  const agent = {...manual, source: 'agent', agent: '值班助手', clientRequestId: 'other', operationId: 'cmd_A'};
  const treatments = [
    {...source}, {...source, operationId: 'cmd_A'}, {...source, operationId: 'cmd_other'},
    treatmentOrigin({actor: 'loop'}), {actor: 'unknown'}, {...source, actor: 'agent'},
  ].map((fields, i) => ({at: 10 + i, insulinU: 1, ...fields}));
  const result = chartEvents({actions: [agent], otherActions: [manual]}, {insulin: treatments}).filter(row => row.kind === 'insulin');
  assert.deepEqual(result.map(activityLane), ['manual','manual','manual','manual','manual','manual']);
  assert.deepEqual(result.map(chartActor), ['用户手动 · 小李','用户手动','用户手动','用户手动','用户手动','用户手动']);
  const ambiguous = chartEvents({actions: [agent], otherActions: [manual, manual]}, {insulin: [treatments[0]]});
  assert.equal(activityLane(ambiguous.find(row => row.kind === 'insulin')), 'manual');
});
