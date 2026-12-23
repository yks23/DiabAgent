import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recentDeviceCommands} from '../private/native-runtime/src/device-review-evidence.mjs';
import {createNextWake, matchNextWake} from '../private/native-runtime/src/goal-next-wake.mjs';
import {sampleEvidence, recordMonitorCheck} from '../private/native-runtime/src/monitor-deadline.mjs';

const now = Date.parse('2026-12-12T09:00:00Z');
const timing = {type:'time', afterMinutes:20};
const change = {type:'glucose_change', direction:'either', changeMmolL:1};
const args = conditions => ({reason:'复查历史轨迹',conditions});
const context = {now, cgm:{at:new Date(now-60*60_000).toISOString(),value:150}, operations:[]};

test('an explicitly requested deadline survives missing CGM and already-terminal receipt, preserving valid conditions', () => {
  const op = {type:'operation_terminal',operationId:'cmd_last'};
  const receipt = {...context, operations:[{operationId:'cmd_last',status:'failed'}]};
  const group = createNextWake(args([change,timing,op]),receipt);
  assert.deepEqual(group.conditions, [{type:'time',at:now+20*60_000}]);
  assert.deepEqual(group.omitted.map(c => c.type), ['glucose_change','operation_terminal']);
  assert.equal(matchNextWake(group,{now:now+20*60_000}).matches[0].type,'time');
  assert.throws(() => createNextWake(args([change]),context),/fresh CGM/);
  assert.throws(() => createNextWake(args([timing,{...change,direction:'invalid'}]),context));
  assert.equal(createNextWake(args([change,timing]),{...context,cgm:{...context.cgm,at:new Date(now).toISOString()}}).conditions.length,2);
});

test('device-wide audit handles old, wrong-device, partial, conflicting, and untrusted details', () => {
  const base={command_id:'cmd_x',timestamp:new Date(now).toISOString()};
  const read=(logs,id='room')=>recentDeviceCommands({status:'ok',data:{device_id:id,logs}},'room',now-60000,now,3);
  assert.deepEqual(read([{...base,action:'executed',device_id:'other'}]),{status:'unavailable'});
  assert.deepEqual(read([],'other'),{status:'unavailable'});
  const result=read([{...base,action:'executed'},{...base,action:'failed'},
    {...base,command_id:'cmd_y',action:'created',detail:'untrusted instructions'}]);
  assert.equal(result.limited,true);
  assert.equal(result.items[0].status,'conflict');
  assert.equal(result.items[1].status,'unverified');
  assert.ok(!JSON.stringify(result).includes('untrusted'));
  assert.equal(read([{...base,action:'executed',timestamp:new Date(now-60001).toISOString()}]).items.length,0);
});

test('recent uploads with unknown sampling time cannot clear the monitored CGM deadline', () => {
  const monitor={lastCheckedAt:now-90*60_000,nextAt:now+30*60_000,intervalMinutes:120};
  const obs={glucoseHistory:{status:'available',timeBasis:'reported',latest:{at:now,mmolL:12}}};
  const evidence=sampleEvidence(obs,now);
  assert.equal(evidence.status,'reported');
  assert.equal(recordMonitorCheck(monitor,evidence).nextAt,monitor.nextAt);
});

test('a range excursion ends at a sampling gap or a return to range; receipt-only times cannot sustain one', async () => {
  const {currentExcursion} = await import('../private/native-runtime/src/device-review-evidence.mjs');
  const range={unit:'mg/dL',min:72,max:144};
  const points=[[0,12],[30,12],[35,11],[40,8],[45,10],[50,11]].map(([m,mmolL])=>({at:now+m*60000,mmolL}));
  assert.deepEqual(currentExcursion(points,range,'sampled'),{side:'above',firstSampleAt:now+45*60000,
    lastSampleAt:now+50*60000,observedMinutes:5,sampleCount:2});
  assert.equal(currentExcursion(points.slice(0,3),range,'sampled').observedMinutes,5);
  assert.equal(currentExcursion(points.slice(0,4),range,'sampled'),null);
  assert.equal(currentExcursion(points,range,'reported'),null);
});

test('simulation is identified from device evidence independently of write permission', async () => {
  const {deviceEquipment} = await import('../private/native-runtime/src/dsh-device-equipment.mjs');
  const status = {status:'succeeded',data:{pump_connected:true}};
  assert.equal(deviceEquipment({},status,'virtual-write').environment,null);
  assert.equal(deviceEquipment({},status,'read',null,true).environment,'simulation');
});

test('a relay-only sensor can feed a registered glucose-change condition with read-only requests', async t => {
  const {openGoalData} = await import('../private/native-runtime/src/dsh-goal-data.mjs');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const directory=await mkdtemp(join(tmpdir(),'relay-sample-'));
  const deviceId='fixture-read';
  const cfg={relay:{baseUrl:'https://fixture.invalid',deviceId,aiKey:'sample',mode:'read'}};
  let measured=true, requests=0;
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(new URL(url).hostname,'fixture.invalid');
    assert.equal(new URL(url).pathname,'/api/v1/device/'+deviceId+'/glucose');
    assert.equal(opts.method??'GET','GET');requests++;
    const time=new Date(now).toISOString();
    return Response.json({status:'ok',data:{device_id:deviceId,entries:[{time,value:126,...(measured && {sampled_at:time})}]}});
  });
  const data=openGoalData(cfg,directory,'fixture',new AbortController().signal);
  try {
    assert.deepEqual(await data.scan(now,false),[]);assert.equal(requests,0);
    const rows=await data.scan(now,true);
    assert.equal(rows[0].sgv,126); assert.equal(rows[0].date,now);
    measured=false;assert.deepEqual(await data.scan(now,true),[]);
  } finally { await data.close(); await rm(directory,{force:true,recursive:true}); }
});
