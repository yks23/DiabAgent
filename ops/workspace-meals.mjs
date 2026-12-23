import {appendFile,open,link,mkdir,readFile,stat} from 'node:fs/promises';
import path from 'node:path';

export function workspaceMeals(directory) {
  const root = path.join(directory,'meals');
  const file = id => path.join(root,id+'.jsonl');
  async function ensure(id) {
    await mkdir(root,{recursive:true,mode:0o700});
    await appendFile(file(id),'',{mode:0o600});
    await appendFile(file(id)+'.photos','',{mode:0o600});
  }
  async function list(id) {
    const data = await readFile(file(id),'utf8').catch(error=>{
      if(error.code==='ENOENT')return ''; throw error;
    });
    return data.split('\n').filter(Boolean).map(row=>JSON.parse(row));
  }
  return {
    list,
    async attach(id,home) {
      await ensure(id);
      for (const suffix of ['', '.photos']) {
      const local = path.join(home,'workspace-meals.jsonl'+suffix);
      try {await link(file(id)+suffix,local);}
      catch(error) {
        if(error.code!=='EEXIST')throw error;
        const [source,target]=await Promise.all([stat(file(id)+suffix),stat(local)]);
        if(source.ino!==target.ino||source.dev!==target.dev)throw Error('工作区餐食文件绑定不一致');
      }
      }
    },
    async image(id,mealId) {
      const row=(await list(id)).find(row=>row.id===mealId);
      if(!row?.photo)throw Object.assign(Error('餐照不存在'),{status:404});
      const handle=await open(file(id)+'.photos','r');
      try {
        const buffer=Buffer.alloc(row.photo.bytes);
        const result=await handle.read(buffer,0,buffer.length,row.photo.offset);
        if(result.bytesRead!==buffer.length)throw Error('餐照不完整');
        return buffer;
      } finally {await handle.close();}
    },
    async save(id,body,photo) {
      const food=typeof body?.food==='string'?body.food.trim():'';
      const when=Date.parse(body?.eatenAt);
      if(!food||food.length>180||!Number.isFinite(when)||when>Date.now()+60000||
         !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body?.requestId))
        throw Object.assign(Error('请核对食物和用餐时间'),{status:400});
      const meal={id:body.requestId,eventType:body.imageType?'ImageAttachment':'Meal',source:body.imageType?'user_upload':'patient_confirmed_photo',food,eatenAt:new Date(when).toISOString(),
        ...(body.imageType && {mediaType:body.imageType,sha256:body.sha256})};
      const prior=(await list(id)).find(r=>r.id===meal.id);
      if(prior){
        if(prior.food!==meal.food||prior.eatenAt!==meal.eatenAt||prior.sha256!==meal.sha256)throw Object.assign(Error('记录编号已用于其他餐食'),{status:409});
        return prior;
      }
      await ensure(id);
      if (!Buffer.isBuffer(photo)||!photo.length)throw Object.assign(Error('请重新上传餐照'),{status:400});
      const photos=file(id)+'.photos';
      meal.photo={offset:(await stat(photos)).size,bytes:photo.length};
      await appendFile(photos,photo,{flush:true});
      await appendFile(file(id),JSON.stringify(meal)+'\n',{flush:true});
      return meal;
    }
  };
}
