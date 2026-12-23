import {createHash} from 'node:crypto';
import {mkdir,readFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {atomicWrite} from '../harness/src/goal-platform.mjs';

// One durable sequence per workspace. A lost HTTP response or a console restart
// resumes the current segment with the same patient-side idempotency key.
export function simulationRuns(directory, inspect, advance) {
  const active=new Map(), locks=new Map();
  function run(id,input) {
    const task=(locks.get(id)??Promise.resolve()).then(()=>start(id,input));
    const lock=task.catch(()=>{}); locks.set(id,lock);
    lock.finally(()=>{if(locks.get(id)===lock)locks.delete(id)});
    return task;
  }
  async function start(id,input) {
    if(!Number.isFinite(input.hours)||input.hours<0.1||input.hours>24||
       !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.requestId))throw Object.assign(Error('无效的快进参数'),{status:400});
    const file=path.join(directory,id+'.json');
    await mkdir(directory,{recursive:true,mode:0o700});
    let job=active.get(id);
    if(!job) {
      job=await readFile(file,'utf8').then(JSON.parse).catch(e=>{if(e.code!=='ENOENT')throw e});
      if(job?.id!==input.requestId){
        if(job && !job.done && !job.error)throw Object.assign(Error('工作区仍有快进任务'),{status:409});
        const archived=path.join(directory,id+'-'+input.requestId+'.json');
        const old=await readFile(archived,'utf8').then(JSON.parse).catch(e=>{if(e.code!=='ENOENT')throw e});
        if(old)return old;
        job={id:input.requestId,hours:input.hours,elapsed:0,parts:0,points:[],deliveries:[],phase:'advancing'};
      }
      if(job.error && !input.retry) throw Object.assign(Error(job.error),{status:503});
      if(!job.done) {
        delete job.error;active.set(id,job);
        await atomicWrite(file,JSON.stringify(job));
        void drive(id,file,job).catch(async e=>{job.error=e.message;await atomicWrite(file,JSON.stringify(job))})
          .finally(()=>active.delete(id));
      }
    }
    if(job.id!==input.requestId||job.hours!==input.hours)throw Object.assign(Error('工作区快进任务不匹配'),{status:409});
    if(job.done)return job;
    return {pending:true,phase:job.phase,elapsed:job.elapsed,hours:job.hours};
  }
  async function drive(id,file,job) {
    while(!job.done){
      const agents=await inspect(id);
      if(agents.some(a=>a.busy)){job.phase='waiting';await delay(1200);continue}
      if(job.elapsed>=Math.round(job.hours*3600000)){
        job.done=true;delete job.segment;await atomicWrite(path.join(directory,id+'-'+job.id+'.json'),JSON.stringify(job));
        await atomicWrite(file,JSON.stringify(job));break;
      }
      job.phase='advancing';
      if(!job.segment){
        const hash=createHash('sha256').update(job.id+':'+job.parts).digest('hex').slice(0,32);
        const key=hash.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
        const conditions=agents.flatMap(a=>a.conditions);
        job.segment={requestId:key,hours:(Math.round(job.hours*3600000)-job.elapsed)/3600000,conditions};
        await atomicWrite(file,JSON.stringify(job));
      }
      const part=await advance(id,job.segment);
      if(!Number.isFinite(part.hours)||part.hours<=0)throw Error('仿真器没有推进时间');
      if(!job.parts)job.start=part.start;
      for(const [seconds,value] of part.points) {
        const t=job.elapsed/1000+seconds;
        if(!job.points.length||t>job.points.at(-1)[0])job.points.push([t,value]);
      }
      job.elapsed+=Math.round(part.hours*3600000);job.parts++;job.fixed=part.fixed;
      job.deliveries=[...new Map([...job.deliveries,...part.deliveries].map(r=>[r.agentId,r])).values()];
      delete job.segment;await atomicWrite(file,JSON.stringify(job));
      if(part.deliveries.length)await delay(1000);
    }
  }
  return run;
}
