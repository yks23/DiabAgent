import http from 'node:http';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {goalToolSpecs, isGoalAction} from './goal-tool-specs.mjs';

export const name = 'sweet-goal-tools';
export const inject = ['tools'];
export function apply(ctx) {
  for (const spec of goalToolSpecs.filter(tool => process.env.SWEET_GOAL_WRITE === '1' || !isGoalAction(tool.name))) ctx.tools.register(defineTool({
    name: spec.name, description: spec.description, parameters: spec.parameters,
    output: {schema: {type: 'json'}, render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}]},
    execute(args, execution) {
      return new Promise((resolve, reject) => {
        const body = JSON.stringify({name: spec.name, args, sessionId: execution.agent?.id, callId: String(execution.callId ?? '')});
        const req = http.request({socketPath: process.env.SWEET_GOAL_SOCKET, method: 'POST', path: '/tool',
          headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)}, signal: execution.signal}, res => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { raw += chunk; });
          res.on('error', reject);
          res.on('end', () => {
            try {
              const reply = JSON.parse(raw);
              if (!reply.ok) throw Error(typeof reply.error === 'object' ? JSON.stringify(reply.error) : reply.error);
              resolve(reply.result);
            } catch (error) { reject(error); }
          });
        });
        req.on('error', reject);
        req.end(body);
      });
    },
  }));
}
