import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeTools} from '../src/runtime-tools.mjs';

test('tools use runtime primitives, never the old chat workflow or confirmation API',async()=>{
  const calls=[];
  const runtime={tool:async call=>{calls.push(call);return {status:'requires_user_confirmation'};},confirm:()=>{throw Error('model must not confirm');},chat:()=>{throw Error('must use DSH');}};
  const tools=createRuntimeTools(runtime,'session-test');
  assert(!tools.some(t=>/confirm|shell|exec|bash|chat/.test(t.name)));
  const prepare=tools.find(t=>t.name==='prepare_bolus');
  await prepare.execute({insulinU:0.1},{agent:{id:'session-test'},callId:'call-1'});
  assert.deepEqual(calls,[{id:'session-test:call-1',name:'aaps_bolus',arguments:{insulinU:0.1}}]);
  await assert.rejects(prepare.execute({insulinU:1},{agent:{id:'another'},callId:'call-2'}),/mismatch/);
});

test('snapshot IDs bind analysis and simulation to the same captured input',async()=>{
  const captured={entries:[],treatments:[],asOf:'2026-09-26T00:00:00Z'};
  const runtime={snapshot:async()=>captured,tool:async c=>c.arguments.snapshot,simulate:async c=>c.snapshot};
  const tools=createRuntimeTools(runtime,'owner'),exec={agent:{id:'owner'},callId:'1'};
  const s=await tools.find(t=>t.name==='read_patient_snapshot').execute({},exec);
  const args={snapshotId:s.snapshotId};
  assert.deepEqual(await tools.find(t=>t.name==='analyze_state').execute(args,exec),captured);
  assert.deepEqual(await tools.find(t=>t.name==='run_simulation').execute(args,exec),{...captured,asOf:new Date(captured.asOf)});
  await assert.rejects(tools.find(t=>t.name==='run_simulation').execute({snapshotId:'fake'},exec),/Unknown snapshot/);
});
