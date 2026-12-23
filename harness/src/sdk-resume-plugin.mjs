import {HarnessSdkJsonRpcServer} from '@deepseek-ai/dsh-sdk-jsonrpc-server';
import {JsonRpcLineTransport} from '@deepseek-ai/dsh-sdk-protocol';

export const name='sweet-sdk-resume';
export const inject=['agents'];

// Pinned to 0.1.7-rc.2: upstream SDK createSession is create-only despite the
// core exposing agents.resume. This narrow adapter retains the upstream wire
// server, lifecycle and agent loop; integration tests exercise actual restart.
class ResumableServer extends HarnessSdkJsonRpcServer {
  async createSession(sessionId){
    if(sessionId!==process.env.SWEET_RESUME_SESSION)return super.createSession(sessionId);
    const handle=await this.ctx.agents.resume({resumeSessionId:sessionId,agentOptions:{
      provider:this.provider,model:this.model,
      ...(this.maxTokens===undefined?{}:{maxTokens:this.maxTokens}),
      ...(this.reasoningEffort===undefined?{}:{reasoningEffort:this.reasoningEffort}),
    }});
    const record={handle};this.sessions.set(sessionId,record);return record;
  }
}

export function apply(ctx){
  const transport=new JsonRpcLineTransport(process.stdin,process.stdout);
  const server=new ResumableServer(ctx,transport,{maxTokensAsSuccess:false});
  let closing;
  const close=()=>closing??=(async()=>{
    await Promise.allSettled([transport.flush()]);
    await ctx.root.fiber.dispose();process.exit(0);
  })();
  transport.onRequest(async(method,params)=>{
    if(method==='initialize')await ctx.get('loader')?.await();
    const result=await server.handleRequest(method,params);
    if(method==='shutdown')setImmediate(()=>{void close();});
    return result;
  });
  ctx.effect(()=>{transport.start();return async()=>{await server.shutdown();transport.close();};},'sweet.sdk.serve');
}
