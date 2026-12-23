import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {SnapshotStore} from '../src/snapshot-store.mjs';
import {createRuntimeTools} from '../src/runtime-tools.mjs';

test('captured data remain usable after tool plugin recreation but not across owners',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'sweet-snapshots-'));
  try{
    const data={entries:[],treatments:[],asOf:'2026-09-26T00:00:00Z',rangeStart:'2026-09-25T00:00:00Z'};
    const runtime={snapshot:async()=>data,tool:async c=>c.arguments.snapshot};
    const exec={agent:{id:'owner'},callId:'read'};
    let tools=createRuntimeTools(runtime,'owner',new SnapshotStore(path.join(root,'owner')));
    const s=await tools.find(t=>t.name==='read_patient_snapshot').execute({},exec);
    tools=createRuntimeTools(runtime,'owner',new SnapshotStore(path.join(root,'owner')));
    const result=await tools.find(t=>t.name==='analyze_state').execute({snapshotId:s.snapshotId},exec);
    assert.equal(result.asOf,data.asOf);assert(result.rangeStart instanceof Date);
    await assert.rejects(new SnapshotStore(path.join(root,'other')).get(s.snapshotId),/Unknown/);
    await assert.rejects(new SnapshotStore(path.join(root,'owner')).get('../outside'));
  }finally{await rm(root,{recursive:true,force:true});}
});
