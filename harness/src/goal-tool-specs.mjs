import {createRuntimeTools} from './runtime-tools.mjs';

const runtimeSpecs = createRuntimeTools({}, 'schema-only');
const actionNames = [
  'record_carbs', 'bolus', 'extended_bolus', 'cancel_extended_bolus',
  'temp_basal_absolute', 'temp_basal_percent', 'cancel_temp_basal',
  'temp_target', 'get_operation_status',
];
const actions = new Set(actionNames.map(name => 'aaps_' + name));
export const isGoalAction = name => actions.has(name);
const exactParameters = {
  carbsG: 'Exact grams supported by a verified intake record or patient protocol.',
  insulinU: 'Exact units supported by compute_therapy_candidates, a deterministic calculation, or patient protocol.',
};
export const goalToolSpecs = [
  ...runtimeSpecs.filter(spec => !spec.name.startsWith('prepare_') && spec.name !== 'aaps_get_operation_status'),
  ...runtimeSpecs.filter(spec => spec.name.startsWith('prepare_')).map(spec => ({
    name: spec.name.replace(/^prepare_/, 'aaps_'),
    description: 'Submit this exact authorized operation to the configured AAPS device through its server. Use parameters backed by compute_therapy_candidates, current evidence, or patient protocol. A server receipt proves acceptance; check operation status for terminal execution. Do not repeat a submission with uncertain outcome.',
    parameters: Object.fromEntries(Object.entries(spec.parameters).map(([key, param]) =>
      [key, exactParameters[key] ? {...param, description: exactParameters[key]} : param])),
  })),
  {name: 'aaps_get_operation_status', description: 'Read the original operation receipt from the device server. Never resend a command.',
    parameters: {operationId: {type: 'string', required: true}}},
  {name: 'compute_therapy_candidates',
    description: 'Deterministically compute bounded, safety-checked therapy action candidates (conservative correction bolus, extended bolus, elevated/reduced temp basal percent, cancellation of opposing active agent actions, and temp target presets) from current verified CGM, Profile, configured AAPS relay status, and this Agent active commands. Read-only; call before choosing an intervention when glucose is out of range, trending steeply, or reversing.',
    parameters: {}},
  {name: 'schedule_goal_wake', description: 'Schedule an additional check 15 minutes to 7 days ahead, independent of regular scheduling. Set replace=true to overwrite an existing extra wake when the plan changes.',
    parameters: {afterMinutes: {type: 'number', description: 'Preferred: relative delay, 15 to 10080 minutes.'},
      at: {type: 'string', description: 'Alternative ISO time with timezone; supply exactly one of at or afterMinutes.'},
      replace: {type: 'boolean', description: 'Optional: set true to replace an existing extra wake even if the new time is later.'},
      reason: {type: 'string', required: true}}},
  {name: 'check_goal_conditions', description: 'Optionally check conditional follow-up plans for conflicting ranges and expiry. Read-only, no memory storage and no device command. Lower priority number wins when ranges overlap. Glucose is mg/dL; rate is mg/dL/min.',
    parameters: {
      expiresAt: {type: 'string', required: true}, changeReason: {type: 'string', required: true},
      conditions: {type: 'array', required: true, items: {type: 'object', additionalProperties: false, properties: {
        glucoseMin: {type: 'number'}, glucoseMax: {type: 'number'}, rateMin: {type: 'number'}, rateMax: {type: 'number'},
        priority: {type: 'integer', required: true}, response: {type: 'string', required: true},
      }}},
    }},
];
