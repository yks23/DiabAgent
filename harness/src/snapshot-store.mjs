import {mkdir,readFile,writeFile,rename,unlink,readdir} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// Data is private to the DSH session directory, never accepted from model text.
export class SnapshotStore {
  constructor(directory){this.directory=directory;}
  filename(id){
    if(!/^[a-f0-9-]{36}$/.test(id))throw Error('Invalid snapshot ID');
    return path.join(this.directory,`${id}.json`);
  }
  async put(data){
    await mkdir(this.directory,{recursive:true,mode:0o700});
    const id=randomUUID(),file=this.filename(id),temporary=`${file}.tmp`;
    await writeFile(temporary,JSON.stringify(data),{mode:0o600});
    await rename(temporary,file);
    const files=(await readdir(this.directory)).filter(f=>/^[a-f0-9-]{36}\.json$/.test(f));
    // Bounded storage; dropping an old snapshot is explicit on subsequent use.
    if(files.length>32){
      const {stat}=await import('node:fs/promises');
      const dated=await Promise.all(files.map(async f=>({f,time:(await stat(path.join(this.directory,f))).mtimeMs})));
      dated.sort((a,b)=>a.time-b.time);
      for(const item of dated.slice(0,files.length-32))await unlink(path.join(this.directory,item.f));
    }
    return id;
  }
  async get(id){
    try{return JSON.parse(await readFile(this.filename(id),'utf8'));}
    catch(error){if(error.code==='ENOENT')throw Error('Unknown or expired snapshot ID; read a fresh snapshot');throw error;}
  }
}
