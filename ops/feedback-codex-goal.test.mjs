import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {openFeedbackCodexGoals} from './feedback-codex-goal.mjs';
import {repairFileTool} from './feedback-codex-files.mjs';

async function fixture(t) {
  const project=await mkdtemp(path.join(os.tmpdir(),'feedback-goal-rpc-'));
  t.after(()=>rm(project,{recursive:true,force:true}));
  const id=randomUUID().replaceAll('-',''), goalsDir=path.join(project,'private/feedback-goals');
  const candidate=path.join(goalsDir,id,'candidate');
  await mkdir(candidate,{recursive:true});
  for(const [name,contents] of [['REPAIR.md','instructions'],['REPORT.json','{}'],['example.js','export const oldName = 3;']]){
    await writeFile(path.join(candidate,name),contents);
  }
  return {id,project,goalsDir,candidate,receiptDir:path.join(project,'receipts')};
}

test('feedback tool can edit only candidate sources and acceptance; evidence, sibling and linked paths stay out of scope',async t=>{
  const {candidate,project}=await fixture(t);
  const external=path.join(project,'outside');
  await writeFile(external,'outside');
  await symlink(external,path.join(candidate,'link'));
  await symlink(project,path.join(candidate,'extra'));
  assert.deepEqual((await repairFileTool(candidate,'repair_list',{})).paths,['REPAIR.md','REPORT.json','example.js']);
  for(const relative of ['../outside','extra/outside','link','/etc/passwd']) {
    await assert.rejects(repairFileTool(candidate,'repair_read',{path:relative}));
  }
  for(const relative of ['REPAIR.md','REPORT.json']){
    await assert.rejects(repairFileTool(candidate,'repair_write',{path:relative,content:'wrong'}));
    await assert.rejects(repairFileTool(candidate,'repair_replace',{path:relative,before:'{}',after:'wrong'}));
  }
  await repairFileTool(candidate,'repair_write',{path:'acceptance.json',content:'{"approved":false}'});
  await repairFileTool(candidate,'repair_replace',{path:'example.js',before:'oldName',after:'correctName'});
  assert.equal(await readFile(path.join(candidate,'example.js'),'utf8'),'export const correctName = 3;');
});

test('scoped native thread has one durable goal, idempotent wake and private per-report event sources', async t=>{
  const f=await fixture(t);
  const api='/internal/feedback-goals/'+f.id+'/';
  const activity=[],thread={id:randomUUID(),cwd:f.candidate,environments:[],status:{type:'idle'}};
  const result={thread,runtimeWorkspaceRoots:[],sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never'};
  const source={stored:false,goal:null};
  function makeConnection(_,onMessage){
    source.emit=onMessage;
    return {async call(method,params){
      activity.push({method,params});
      if(method==='config/read')return {config:{mcp_servers:{separate:{}}}};
      if(method==='thread/list')return {data:source.stored?[thread]:[]};
      if(method==='thread/start'){source.stored=true;return result;}
      if(method==='thread/resume')return result;
      if(method==='thread/read')return {thread};
      if(method==='thread/turns/list')return {data:[]};
      if(method==='thread/goal/get')return {goal:source.goal};
      if(method==='thread/goal/set'){
        source.goal={...source.goal,...params,status:params.status||'active'};
        return {goal:source.goal};
      }
      assert.fail(method);
    },close(){},async reply(id,res){source.replies?.get(id)?.(res);}};
  }
  const options={...f,makeConnection,socketPath:'/unused'};
  let service=openFeedbackCodexGoals(options);
  const payload={objective:'fix example',instructions:'see REPAIR.md'};
  const [a,b]=await Promise.all([service.request('POST',api+'start',payload), service.request('POST',api+'start',payload)]);
  assert.equal(a.threadId,b.threadId);
  const creation=activity.filter(row=>row.method==='thread/start');
  assert.equal(creation.length,1);
  assert.deepEqual(creation[0].params.environments,[]);
  assert.equal(creation[0].params.config.mcp_servers.separate.enabled,false);
  assert.equal(creation[0].params.config.features.shell_tool,false);
  source.replies=new Map();
  const tool=(key,name,args)=>new Promise(resolve=>{
    source.replies.set(key,resolve);
    source.emit({id:key,method:'item/tool/call',params:{threadId:thread.id,turnId:'t1',callId:'local-'+key,tool:name,arguments:args}});
  });
  assert.equal((await tool(1,'repair_replace',{path:'example.js',before:'oldName',after:'newName'})).success,true);
  assert.equal((await tool(2,'repair_handoff',{summary:'更正导出值'})).success,true);
  const handed=await service.request('GET',api+'status');
  assert.equal(handed.readyForVerification,true);
  await service.close();service=openFeedbackCodexGoals(options);
  const resumed=await service.request('GET',api+'status');
  assert.equal(resumed.threadId,thread.id);
  assert.equal(resumed.summary,'更正导出值');
  assert.ok(resumed.events.some(row=>row.kind==='tool' && row.text.includes('example.js')));
  const retry={text:'continue with the same fixture',requestId:'round2'};
  const after=await service.request('POST',api+'continue',retry);
  assert.equal(after.readyForVerification,false);
  await service.request('POST',api+'continue',retry);
  assert.equal(activity.filter(x=>x.method==='thread/goal/set' && x.params.objective?.includes('[round2]')).length,1);
  await assert.rejects(service.request('POST',api+'continue',{...retry,text:'different'}),{status:409});
  const closed=await service.request('POST',api+'finish',{status:'complete'});
  assert.equal(closed.goalStatus,'complete');
  await service.close();
});
