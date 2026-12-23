import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {timingSafeEqual} from 'node:crypto';
import {HarnessGateway,ownerFromToken} from './gateway.mjs';
import {SessionStore} from './session-store.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
export function createHarnessServer({gateway,tokens,tls}) {
  if(!Array.isArray(tokens)||!tokens.length||tokens.some(t=>typeof t!=='string'||t.length<32))throw Error('Each Harness access token must contain at least 32 characters');
  const handler=async(req,res)=>{
  const credential=req.headers.authorization?.replace(/^Bearer /,'')??'';
  const valid=tokens.some(token=>Buffer.byteLength(credential)===Buffer.byteLength(token)&&timingSafeEqual(Buffer.from(credential),Buffer.from(token)));
  if(!valid){res.writeHead(401).end();return;}
  const owner=ownerFromToken(credential);
  const match=new URL(req.url,'http://localhost').pathname.match(/^\/v1\/sessions(?:\/([a-zA-Z0-9-]+))?(?:\/(turn|confirm))?$/);
  const send=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
  const emit=event=>{if(!res.destroyed)res.write(JSON.stringify(event)+'\n');};
  try{
    if(req.url==='/health'&&req.method==='GET'){send(200,{engine:'deepseek-harness',version:'0.1.7-rc.2'});return;}
    if(!match){send(404,{error:'not_found'});return;}
    const [,id,operation]=match;
    if(req.method==='GET'&&id&&!operation){send(200,gateway.snapshot(owner,id));return;}
    if(req.method==='DELETE'&&id&&!operation){await gateway.close(owner,id);send(200,{closed:true});return;}
    if(req.method!=='POST'){send(405,{error:'method_not_allowed'});return;}
    let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>128000)throw Error('Request too large');}
    const body=JSON.parse(raw);
    if(!id){send(201,await gateway.open(owner,body));return;}
    gateway.get(owner,id);
    res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store','X-Accel-Buffering':'no'});
    const heartbeat=setInterval(()=>emit({type:'heartbeat'}),10000);
    try{
      if(operation==='turn')await gateway.run(owner,id,body.text,emit);
      else if(operation==='confirm'){
        if(body.confirmed!==true)throw Error('Explicit confirmation required');
        let completed=false;
        const forward=event=>{if(event.type==='complete')completed=true;emit(event);};
        const answer=await gateway.confirmAndExplain(owner,id,body.confirmationId,forward);
        if(!completed)emit({type:'complete',...answer});
      }else throw Error('Unknown operation');
    }catch{emit({type:'error',message:'Harness request failed. No automatic treatment retry was performed.'});}
    finally{clearInterval(heartbeat);res.end();}
  }catch{if(!res.headersSent)send(400,{error:'request_failed'});else res.end();}
  };
  const server=tls?https.createServer(tls,handler):http.createServer(handler);
  server.requestTimeout=30000;
  server.headersTimeout=15000;
  return server;
}

export async function startServer() {
const tokens=process.env.SWEET_HARNESS_TOKENS?JSON.parse(process.env.SWEET_HARNESS_TOKENS):[process.env.SWEET_HARNESS_TOKEN];
const skillRoot=process.env.SWEET_SKILL_ROOT??path.join(root,'skill-source/skills/blood-glucose-management');
const stateRoot=process.env.SWEET_STATE_ROOT??path.join(root,'.state');
const key=process.env.SWEET_STATE_KEY?Buffer.from(process.env.SWEET_STATE_KEY,'base64'):null;
const store=key?new SessionStore(path.join(stateRoot,'metadata'),key):undefined;
const gateway=new HarnessGateway({stateRoot,skillRoot,runtimeModule:path.join(skillRoot,'runtime/dist/index.js'),store});
await gateway.restore();
const tls=process.env.SWEET_TLS_CERT&&process.env.SWEET_TLS_KEY?{
  cert:fs.readFileSync(process.env.SWEET_TLS_CERT),key:fs.readFileSync(process.env.SWEET_TLS_KEY),
}:undefined;
const server=createHarnessServer({gateway,tokens,tls});
const reaper=setInterval(()=>gateway.reapIdle().catch(()=>{}),60000);
reaper.unref();
// Only loopback by default. External deployment requires an authenticated TLS reverse proxy.
server.listen(Number(process.env.PORT??3091),process.env.HOST??'127.0.0.1',()=>console.log('Sweet DeepSeek Harness gateway ready'));
let closing=false;
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,async()=>{
  if(closing)return;closing=true;clearInterval(reaper);server.close();await gateway.dispose({preserve:true});process.exit(0);
});
return {server,gateway};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await startServer();
