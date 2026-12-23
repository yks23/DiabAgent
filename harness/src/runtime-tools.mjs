import {randomUUID} from 'node:crypto';
import {goalActivityEvidence} from './goal-activity-evidence.mjs';
import {profileAt} from './goal-decision-facts.mjs';

export function simulationInputEvidence(snapshot) {
  const status = snapshot.deviceStatus;
  const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const profile = profileAt(snapshot.profile, snapshot.asOf);
  return {source: 'captured_nightscout_snapshot', asOf: snapshot.asOf,
    relayStatusIncluded: false, deviceStatusRecordedAt: status?.created_at ?? status?.timestamp ?? null,
    iobU: finite(status?.loop?.iob?.iob ?? status?.openaps?.iob?.iob),
    cobG: finite(status?.loop?.cob?.cob ?? status?.openaps?.suggested?.COB),
    suggestedRateUph: finite(status?.openaps?.suggested?.rate),
    scheduledBasalUph: profile.values?.basal?.value ?? null,
    basalMeaning: 'runtime_uses_openaps_suggested_rate_else_profile_schedule_not_measured_delivery',
    missingValuesAreNotZero: true, modelOutputIsNotFutureMeasurement: true};
}

const number = description => ({type:'number', description});
const string = description => ({type:'string', description});
const window = {historyMinutes:number('Recent minutes; 1440 = one day, 10080 = one week'), asOf:string('Optional ISO timestamp or latest for historical NS data')};

export const READ_TOOL_SPECS = [
  {name:'search_knowledge', description:'Search the packaged, reviewed glucose knowledge. Judge relevance; read skill references before making medical claims.', parameters:{query:{...string('Search query in user language'),required:true},limit:number('Maximum candidates, up to 24')}},
  {name:'aaps_read_history', description:'Read treatment history ending at current time. Prefer the configured AAPS relay, falling back to NS if unavailable or empty. Check source and coverage; do not assume complete AAPS history. For historical windows use read_patient_snapshot with an explicit asOf.', parameters:{historyMinutes:window.historyMinutes}},
  {name:'aaps_read_state', description:'Read NS patient observations and AAPS relay status separately. Only the relay describes the configured device. Missing or stale values are not zero. For a specified time window use read_patient_snapshot instead.', parameters:{}},
  {name:'aaps_read_profile', description:'Read the current configured Nightscout profile, not a historical profile. Read-only; not a permanent profile edit tool.', parameters:{}},
  {name:'aaps_read_pump_status', description:'Read status of the configured device from its AAPS relay only. Check connection and field freshness separately. Never substitute Nightscout values for missing relay fields.', parameters:{}},
  {name:'aaps_get_operation_status', description:'Check the receipt of an existing operation. Never resubmit the treatment command to poll its status.', parameters:{operationId:{...string('Existing operation ID'),required:true}}},
];

const ACTION_SPECS = [
  {operation:'aaps_record_carbs', parameters:{carbsG:{...number('User-specified carbohydrate grams'),required:true}}},
  {operation:'aaps_bolus', parameters:{insulinU:{...number('Exact insulin units backed by deterministic calculation or patient protocol'),required:true}}},
  {operation:'aaps_extended_bolus', parameters:{insulinU:{...number('Total extended (square-wave) insulin units backed by deterministic calculation'),required:true},durationMinutes:{...number('Explicit positive integer duration in minutes (15-360)'),required:true}}},
  {operation:'aaps_cancel_extended_bolus', parameters:{}},
  {operation:'aaps_temp_basal_absolute', parameters:{rateUph:{...number('Final absolute U/h (use non-integer decimals like 0.75 or 1.25, or 0 to suspend)'),required:true},durationMinutes:{...number('Explicit positive integer duration in minutes'),required:true}}},
  {operation:'aaps_temp_basal_percent', parameters:{percent:{...number('Final integer percentage (0-500) of scheduled Profile basal'),required:true},durationMinutes:{...number('Explicit positive integer duration in minutes'),required:true}}},
  {operation:'aaps_cancel_temp_basal', parameters:{}},
  {operation:'aaps_temp_target', parameters:{preset:{type:'string',enum:['MEAL','ACTIVITY','HYPO','CANCEL'],description:'Temporary target preset: MEAL (lower target before/during rise), ACTIVITY (higher target for exercise/gentle drop), HYPO (protective high target), or CANCEL (restore normal target)',required:true}}},
];

/** Native DSH tools wrap the existing runtime; its chat/planner entry is never used. */
export function createRuntimeTools(runtime, ownerId, snapshotStore) {
  const snapshots = new Map();
  const own = (exec) => {
    if (String(exec.agent?.id) !== ownerId) throw Error('Tool session mismatch');
  };
  const snapshot = async id => {
    if(snapshotStore)return snapshotStore.get(id);
    if (!snapshots.has(id)) throw Error('Unknown snapshot ID; read a snapshot in this session first');
    return snapshots.get(id);
  };
  const tools = READ_TOOL_SPECS.map(spec => ({...spec, async execute(args, exec) {
    own(exec);
    return runtime.tool({id:String(exec.callId),name:spec.name,arguments:spec.name==='aaps_read_pump_status'?{requireRelay:true}:args});
  }}));
  tools.push({name:'read_patient_snapshot', description:'Read a coherent NS time window for analysis/simulation. Choose the time anchor explicitly: latest ends at the latest actual glucose reading (including historical sources); now ends at device time; ISO selects a historical instant. Honor the user requested anchor. Reuse the returned snapshotId for analysis and simulation.',parameters:{...window,asOf:{...string('Required: latest, now, or an ISO timestamp. Use latest when asked to end at the latest available reading.'),required:true}},async execute(args,exec){
    own(exec);
    const data=await runtime.snapshot({...args,...(args.asOf==='now'?{asOf:undefined}:{})});
    const id=snapshotStore?await snapshotStore.put(data):randomUUID();
    if(snapshots.size>=8)snapshots.delete(snapshots.keys().next().value);
    snapshots.set(id,data);
    return {snapshotId:id,source:data.sourceUrl??'configured_nightscout',asOf:data.asOf,
      counts:{glucose:data.entries?.length??0,treatments:data.treatments?.length??0},
      recentGlucose:data.entries?.slice(-12),recentTreatments:data.treatments?.slice(-20),
      profile:data.profile, deviceStatus:data.deviceStatus,warnings:data.warnings,
      missingInputEvidence:goalActivityEvidence(data)};
  }});
  tools.push({name:'analyze_state',description:'Compute deterministic glucose statistics, trends and risk flags for an existing snapshot; does not generate the final answer.',parameters:{snapshotId:{type:'string',required:true},route:{type:'string',enum:['current_state','daily_report','weekly_report']}},async execute(args,exec){
    own(exec);
    const data=await snapshot(args.snapshotId);
    const normalized={...data,
      ...(typeof data.rangeStart==='string'?{rangeStart:new Date(data.rangeStart)}:{}),
      ...(typeof data.rangeEnd==='string'?{rangeEnd:new Date(data.rangeEnd)}:{}),
    };
    return runtime.tool({id:String(exec.callId),name:'analyze_state',arguments:{snapshot:normalized,route:args.route??'current_state'}});
  }});
  tools.push({name:'review_safety',description:'Evaluate the existing deterministic safety warnings for a captured patient snapshot. Warnings do not replace interpretation or prove a treatment action is safe.',parameters:{snapshotId:{type:'string',required:true}},async execute(args,exec){
    own(exec);const data=await snapshot(args.snapshotId);
    return runtime.tool({id:String(exec.callId),name:'review_safety',arguments:{snapshot:{...data,...(typeof data.rangeStart==='string'?{rangeStart:new Date(data.rangeStart)}:{})}}});
  }});
  tools.push({name:'run_simulation',description:'Run the existing LoopInsighT1 patient simulation and candidate evaluation on a captured snapshot. Model predictions are not actual future measurements. Do not fabricate approved patient parameters.',parameters:{snapshotId:{type:'string',required:true}},async execute(args,exec){
    own(exec);
    const data=await snapshot(args.snapshotId);
    const result = await runtime.simulate({snapshot:{...data,...(typeof data.asOf==='string'?{asOf:new Date(data.asOf)}:{})}});
    return {...result, inputEvidence: simulationInputEvidence(data)};
  }});
  tools.push({name:'run_scenario',description:'Run a synthetic LoopInsighT1 scenario with explicit parameters, meals and exercise; not a patient treatment command.',parameters:{
    start:{type:'string',required:true},end:{type:'string',required:true},dtMinutes:{type:'number',required:true},seed:{type:'integer',required:true},basalRateUPerHour:{type:'number',required:true},
    meals:{type:'array',required:true,items:{type:'object',additionalProperties:false,properties:{start:{type:'string',required:true},duration:{type:'number',required:true},carbs:{type:'number',required:true}}}},
    exercise:{type:'array',required:true,items:{type:'object',additionalProperties:false,properties:{start:{type:'string',required:true},duration:{type:'number',required:true},intensity:{type:'number',required:true}}}},
    patientParameters:{type:'object',additionalProperties:true,description:'Optional explicit model parameter values for synthetic experiments. Do not invent patient-specific calibration.'},
  },async execute(args,exec){own(exec);return runtime.tool({id:String(exec.callId),name:'run_scenario',arguments:args});}});
  for(const spec of ACTION_SPECS)tools.push({name:`prepare_${spec.operation.slice(5)}`,description:`Prepare ${spec.operation} for external user confirmation. This tool never sends a treatment command. Missing numbers require a user question. You cannot confirm this operation yourself.`,parameters:spec.parameters,async execute(args,exec){
    own(exec);
    return runtime.tool({id:`${ownerId}:${String(exec.callId)}`,name:spec.operation,arguments:args});
  }});
  return tools;
}
