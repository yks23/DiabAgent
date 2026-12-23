import {mkdir,readFile,writeFile,rename,unlink,readdir} from 'node:fs/promises';
import path from 'node:path';
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

// Optional durable gateway metadata. The encryption key is operator-owned and
// never stored next to session records. DSH's own logs still need disk encryption.
export class SessionStore {
  constructor(directory,key){
    if(!Buffer.isBuffer(key)||key.length!==32)throw Error('Session encryption key must be 32 bytes');
    this.directory=directory;this.key=key;
  }
  filename(id){if(!/^[a-f0-9-]{36}$/.test(id))throw Error('Invalid session ID');return path.join(this.directory,`${id}.enc`);}
  async put(record){
    await mkdir(this.directory,{recursive:true,mode:0o700});
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,iv);
    cipher.setAAD(Buffer.from(record.id));
    const ciphertext=Buffer.concat([cipher.update(JSON.stringify(record),'utf8'),cipher.final()]);
    const file=this.filename(record.id),temporary=`${file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary,Buffer.concat([iv,cipher.getAuthTag(),ciphertext]),{mode:0o600});
    await rename(temporary,file);
  }
  async get(id){
    const raw=await readFile(this.filename(id));
    if(raw.length<28)throw Error('Invalid encrypted session');
    const decipher=createDecipheriv('aes-256-gcm',this.key,raw.subarray(0,12));
    decipher.setAAD(Buffer.from(id));decipher.setAuthTag(raw.subarray(12,28));
    const record=JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)),decipher.final()]).toString('utf8'));
    if(record.id!==id)throw Error('Session identity mismatch');
    return record;
  }
  async ids(){
    try{return (await readdir(this.directory)).filter(f=>/^[a-f0-9-]{36}\.enc$/.test(f)).map(f=>f.slice(0,-4));}
    catch(error){if(error.code==='ENOENT')return [];throw error;}
  }
  async remove(id){try{await unlink(this.filename(id));}catch(error){if(error.code!=='ENOENT')throw error;}}
}
