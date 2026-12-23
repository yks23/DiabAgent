import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readWorkspaceDeviceOverview} from '../private/native-runtime/src/workspace-device-overview.mjs';

const now = Date.UTC(2026, 0, 2, 12);
const minute = 60000;
const ago = n => new Date(now - n * minute).toISOString();
const relay = {baseUrl: 'https://relay.test/prefix', deviceId: 'test-device', aiKey: 'relay-test-key'};
const ns = {url: 'https://ns.test/tenant', apiToken: 'ns-test-key', authType: 'access_token'};
const nsProfile = {startDate: ago(1500), defaultProfile: 'fixture', units: 'mg/dL',
  store: {fixture: {timezone: 'UTC', units: 'mg/dL', dia: 4, basal: [{time:'00:00',value:0.5}],
    target_low: [{time:'00:00',value:80}], target_high: [{time:'00:00',value:160}]}}};

function fixture(routes) {
  const requests = [];
  return {requests, fetcher: async (address, options) => {
    const url = new URL(address);
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    const headers = new Headers(options.headers);
    assert.equal(headers.get('X-AI-Key'), url.hostname === 'relay.test' ? relay.aiKey : null);
    assert.equal(headers.get('api-secret'), url.hostname === 'ns.test' ? ns.apiToken : null);
    const key = url.pathname.split('/').at(-1);
    requests.push({key,url});
    assert.ok(Object.hasOwn(routes, key), 'unexpected request: ' + key);
    const route = typeof routes[key] === 'function' ? routes[key](url) : routes[key];
    if (typeof route === 'number') return new Response(null, {status: route});
    const result = url.hostname === 'relay.test' ? {status:'ok',data:{device_id:relay.deviceId,...route}} : route;
    return Response.json(result);
  }};
}

const status = {pump_connected:true, cgm_model:'Test CGM', currentBasalUph:0.3, currentBasalAt:ago(2),
  iob:1.25, source_timestamps:{iob:ago(8)}};
const treatments = {treatments:[{type:'Bolus', value:4, units:'U', time:ago(16), status:'confirmed'}]};

test('relay history uses all real report timestamps, correct units, and never counts an order as an injection', async () => {
  const entries = [{time:ago(1439).slice(0,-1),value:108}, {time:ago(10),value:126},
    {time:ago(10),value:126}, {time:ago(9),value:126}, {time:ago(0),value:8,units:'mmol/L'},
    {time:ago(-1),value:108}, {time:ago(4400),value:108}, {time:'nonsense',value:145},
    {time:ago(7),value:6,units:'unknown'}, {time:ago(6),value:null}];
  const client = fixture({glucose:{entries}, status, treatments});
  const data = await readWorkspaceDeviceOverview({relay}, {now,fetcher:client.fetcher});
  assert.equal(data.glucoseSource, 'relay');assert.equal(data.glucoseStatus,'available');assert.equal(data.glucoseTimeBasis,'reported');
  assert.equal(client.requests.find(r=>r.key==='glucose').url.searchParams.get('hours'),'72');
  assert.ok(Number(client.requests.find(r=>r.key==='glucose').url.searchParams.get('limit')) >= 2880);
  assert.deepEqual(client.requests.map(r=>r.key).sort(),['glucose','profile','status','treatments']);
  assert.deepEqual(data.trend.points, [1439,10,9,0].map((n,i)=>({at:Date.parse(ago(n)),mmolL:[6,7,7,8][i]})));
  assert.deepEqual(data.glucose, data.trend.points.slice(1).reverse());
  assert.deepEqual(data.trend.insulin,[]); assert.deepEqual(data.trend.basal,[]);
  assert.equal(data.operations[0].requestedAmount,'4 U'); assert.equal(data.operations[0].amount,null);
  assert.equal(data.basal.reportedUph,0.3); assert.equal(data.basal.reportedAt,ago(2));
  assert.deepEqual(data.estimates.iob,{value:1.25,at:ago(8)}); assert.equal(data.equipment.cgm.model,'Test CGM');
  assert.ok(!JSON.stringify(data).includes(relay.aiKey));
});

test('relay distinguishes an empty period from unreadable data and rejects a different device', async () => {
  for(const [glucose, expected] of [[{entries:[]},'empty'],[{entries:[{time:ago(4400),value:90}]},'empty'],
    [401,'unavailable'],[{device_id:'someone-else',entries:[]},'unavailable'],
    [{entries:[{time:ago(5),device_id:'other',value:100}]},'unavailable'],[{},'unavailable'],
    [{entries:[{time:ago(1),value:7,unit:'unknown'}]},'unavailable']]){
    const client=fixture({glucose,status,treatments:503});
    const data=await readWorkspaceDeviceOverview({relay},{now,fetcher:client.fetcher});
    assert.equal(data.glucoseStatus,expected); assert.deepEqual(data.trend.points,[]);
    assert.equal(data.operationsAvailable,false); assert.equal(data.basal.reportedUph,0.3);
  }
});

test('repeated sensor samples collapse by sampling time independent of receipt order',async()=>{
  const entries=[{sampled_at:ago(15),time:ago(10),value:108},{sampled_at:ago(15),time:ago(13),value:126},
    {time:ago(1),value:180},{sampled_at:ago(-2),time:ago(0),value:126}];
  const client=fixture({glucose:{entries},status:404,treatments:404});
  const data=await readWorkspaceDeviceOverview({relay},{now,fetcher:client.fetcher});
  assert.equal(data.glucoseTimeBasis,'sampled');assert.deepEqual(data.trend.points,[{at:Date.parse(ago(15)),mmolL:6}]);
});

test('configured Nightscout preserves the full trend, therapy, profiles and hardware apart from the relay stream',async()=>{
  const client=fixture({status,treatments,'entries.json':[
    {type:'sgv',date:Date.parse(ago(1100)),sgv:5,units:'mmol/L',sensorModel:'Sense'},
    {type:'sgv',date:Date.parse(ago(1)),sgv:180,units:'mg/dL'},
    {type:'mbg',date:Date.parse(ago(10)),sgv:720}], 'profile.json':[nsProfile],
    'treatments.json':[{eventType:'Bolus',date:Date.parse(ago(30)),insulin:1},
      {eventType:'Bolus',kind:'command_record',date:Date.parse(ago(24)),insulin:10},
      {eventType:'Temp Basal',date:Date.parse(ago(20)),absolute:0.8,duration:30}],
    'devicestatus.json':url=>url.searchParams.has('find[device]') ? [{device:'uploader',app:'AAPS',
      created_at:ago(120),configuration:{pump:'Driver'}}] : [{device:'uploader', app:'AAPS',
      created_at:ago(3),openaps:{suggested:{sensitivityRatio:1.2,timestamp:ago(4)}}}]});
  const data=await readWorkspaceDeviceOverview({relay,monitoring:{nightscout:ns}},{now,fetcher:client.fetcher});
  assert.equal(data.glucoseSource,'nightscout');assert.equal(data.glucoseTimeBasis,'sampled');
  assert.equal(data.glucoseStatus,'available');assert.deepEqual(data.trend.points.map(p=>p.mmolL),[5,10]);
  assert.deepEqual(data.trend.distribution.counts,{below:0,within:1,above:1});
  assert.deepEqual(data.trend.insulin.map(p=>p.insulinU),[1]);assert.deepEqual(data.trend.basal.map(p=>p.rateUph),[0.8]);
  assert.equal(data.trend.insulinActivity.status,'estimated');assert.equal(data.basal.scheduledUph,0.5);
  assert.deepEqual(data.estimates.sensitivityRatio,{value:1.2,at:ago(4)});assert.equal(data.equipment.pump.driver,'Driver');
  assert.ok(!client.requests.some(r=>r.key==='glucose'));
});

test('a failed Nightscout glucose collection leaves independent therapy history, profile and device data available', async()=>{
  for (const [entries,state] of [[503,'unavailable'],[[],'empty']]){
    const client=fixture({status,treatments,'entries.json':entries,'profile.json':[nsProfile],'devicestatus.json':[],
      'treatments.json':[{eventType:'Meal Bolus',date:Date.parse(ago(10)),insulin:0.8}]});
    const data=await readWorkspaceDeviceOverview({relay,monitoring:{nightscout:ns}},{fetcher:client.fetcher,now});
    assert.equal(data.glucoseStatus,state);assert.deepEqual(data.trend.points,[]);assert.equal(data.trend.insulin[0].insulinU,0.8);
    assert.equal(data.basal.scheduledUph,0.5);assert.equal(data.equipment.cgm.model,'Test CGM');
    assert.ok(!client.requests.some(r=>r.key==='glucose'));
  }
});

test('feedback 710614: a relay-only observation returns the requested glucose window and pump status in one read', async () => {
  const entries = Array.from({length: 181}, (_, i) => ({time: ago(i), value: i === 42 ? 180 : 108}));
  const client = fixture({glucose:{entries}, status:{...status, loop_mode:'open'}, audit:{logs:[
    {command_id:'cmd_previous',action:'created',detail:'AI 创建命令 BASAL 0.4 30',timestamp:ago(8)},
    {command_id:'cmd_previous',action:'executed',timestamp:ago(7)},
    {command_id:'cmd_other',action:'created',timestamp:ago(3)},
  ]}});
  const data = await readWorkspaceDeviceOverview({relay}, {now, fetcher:client.fetcher, observationMinutes:120});
  assert.deepEqual(client.requests.map(request => request.key).sort(), ['audit','glucose','profile','status']);
  assert.deepEqual(data.recentDeviceCommands.items.map(r => [r.operationId,r.status,r.command]),
    [['cmd_other','unverified',null],['cmd_previous','succeeded','BASAL']]);
  assert.equal(client.requests.find(r => r.key === 'glucose').url.searchParams.get('hours'), '2');
  assert.equal(data.glucoseHistory.count, 121);
  assert.equal(data.glucoseHistory.timeBasis, 'reported');
  assert.equal(data.glucoseHistory.samples.length, 48);
  assert.equal(data.glucoseHistory.max, 10);
  assert.equal(data.glucoseHistory.latest.at, now);
  assert.equal(data.deviceStatus.data.loop_mode, 'open');
  assert.equal(data.equipment.pump.connected, true);
  assert.equal(data.profile.status, 'unavailable');
});

test('a missing collection affects only the corresponding part of the observation', async () => {
  const client = fixture({status, audit:403, 'entries.json':503, 'profile.json':[nsProfile],
    'devicestatus.json':[], 'treatments.json':[]});
  const data = await readWorkspaceDeviceOverview({relay, monitoring:{nightscout:ns}},
    {now, fetcher:client.fetcher, observationMinutes:60});
  assert.equal(data.glucoseHistory.status, 'unavailable');
  assert.equal(data.recentDeviceCommands.status, 'unavailable');
  assert.equal(data.deviceStatus.status, 'succeeded');
  assert.equal(data.profile.status, 'available');

  const relayOnly = fixture({status:503, glucose:{entries:[{time:ago(1),value:108}]}});
  const partial = await readWorkspaceDeviceOverview({relay}, {now, fetcher:relayOnly.fetcher, observationMinutes:60});
  assert.equal(partial.deviceStatus.status, 'failed');
  assert.equal(partial.glucoseHistory.latest.mmolL, 6);
});

test('monitoring receives separate Nightscout bolus and basal observations, with source ambiguity retained',async()=>{
  const client=fixture({status, audit:{logs:[]},'profile.json':[],'entries.json':[],'devicestatus.json':[],
    'treatments.json':[{eventType:'Correction Bolus',type:'SMB',insulin:0.2,date:now-60000},
      {eventType:'Meal Bolus',type:'NORMAL',insulin:1,date:now-120000},
      {eventType:'Bolus',isValid:false,insulin:3,date:now-180000},
      {eventType:'Bolus',cmd:'BOLUS 2',insulin:2,date:now-240000},
      {eventType:'Temp Basal',absolute:0.6,duration:30,source:'manual',date:now-300000}]});
  const view=await readWorkspaceDeviceOverview({relay,monitoring:{nightscout:ns}},{now,fetcher:client.fetcher,observationMinutes:60});
  assert.equal(view.reportedInsulinHistory.status,'available');
  assert.deepEqual(view.reportedInsulinHistory.boluses.map(r=>r.actor),['unknown','loop']);
  assert.equal(view.reportedInsulinHistory.temporaryBasals[0].actor,'manual');
  const offline=fixture({status,audit:{logs:[]},'profile.json':[],'entries.json':[],'devicestatus.json':[],'treatments.json':503});
  const partial=await readWorkspaceDeviceOverview({relay,monitoring:{nightscout:ns}},{now,fetcher:offline.fetcher,observationMinutes:60});
  assert.equal(partial.reportedInsulinHistory.status,'unavailable');
});

test('selectMatchingDeviceStatus isolates bound physical phone from mixed GENERIC_AAPS virtual uploader', async () => {
  const {selectMatchingDeviceStatus} = await import('../private/native-runtime/src/workspace-device-overview.mjs');
  const devices = [
    {device: 'openaps://Xiaomi 24094RAD4C', created_at: new Date(now - 6 * 60_000).toISOString(), pump: {}},
    {
      device: 'openaps://ShouTangWeiShi Pro',
      created_at: new Date(now - 60_000).toISOString(),
      configuration: {pump: 'GENERIC_AAPS'},
      openaps: {iob: {iob: 2.33}, suggested: {bg: 185, units: 0.1, timestamp: new Date(now - 60_000).toISOString()}},
    },
  ];
  const pick = selectMatchingDeviceStatus(devices, {
    relayDeviceName: 'Xiaomi 24094RAD4C',
    hasRealPhysicalPump: true,
    virtualTimes: [now - 60_000],
    realTimes: [now - 180 * 60_000],
  });
  assert.equal(pick.matchedRelayDevice, true);
  assert.equal(pick.selectedDevice, 'openaps://Xiaomi 24094RAD4C');
  assert.equal(pick.status?.openaps, undefined);
  assert.deepEqual(pick.excludedVirtualDevices, ['openaps://ShouTangWeiShi Pro']);

  // Also handles spaced "Generic AAPS" configuration.pump when relayDeviceName does not match (e.g. Loop iOS)
  const spacedDevices = [
    {device: 'openaps://Xiaomi 24094RAD4C', created_at: new Date(now - 6 * 60_000).toISOString(), pump: {}},
    {device: 'openaps://ShouTangWeiShi Pro', created_at: new Date(now - 20 * 60_000).toISOString(), configuration: {pump: 'Generic AAPS'}},
    {device: 'openaps://ShouTangWeiShi Pro', created_at: new Date(now - 60_000).toISOString(), openaps: {iob: {iob: 1.85}}},
  ];
  const pickUnmatched = selectMatchingDeviceStatus(spacedDevices, {
    relayDeviceName: 'Loop iOS (iPhone)',
    hasRealPhysicalPump: true,
  });
  assert.equal(pickUnmatched.matchedRelayDevice, false);
  assert.equal(pickUnmatched.selectedDevice, 'openaps://Xiaomi 24094RAD4C');
  assert.equal(pickUnmatched.status?.openaps, undefined);
  assert.deepEqual(pickUnmatched.excludedVirtualDevices, ['openaps://ShouTangWeiShi Pro']);
});
