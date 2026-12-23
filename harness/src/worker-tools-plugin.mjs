import {defineTool} from '@deepseek-ai/dsh-tools';
import {createRuntimeTools} from './runtime-tools.mjs';
import {createWorkerToolTransport} from './worker-tool-transport.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const name = 'sweet-native-tools';
export const inject = ['tools'];

/** The host dispatches only these registered tools; confirmation is UI-only. */
export function apply(ctx) {
  const transport = createWorkerToolTransport(globalThis);
  for (const spec of createRuntimeTools({}, 'schema-only').filter(tool => tool.name.startsWith('prepare_'))) {
    const toolName = spec.name.replace(/^prepare_/, 'simulation_');
    ctx.tools.register(defineTool({name: toolName,
      description: 'Background goal simulator only. Send this explicit action to the user-authorized hardware-disconnected simulation relay and query its receipt. Never sends to the real relay. Available only in a goal session; the enabled simulation goal authorizes these simulated actions without another confirmation. Report actual receipt, including unknown or failure; do not retry writes.',
      parameters: spec.parameters,
      output: {schema: {type: 'json'}, render: (_args, result) => [{type: 'text', text: JSON.stringify(result)}]},
      execute(args, execution) {
        return transport.invoke({sessionId: String(execution.agent?.id ?? ''), callId: String(execution.callId ?? ''),
          name: toolName, arguments: args}, execution.signal);
      },
    }));
  }
  ctx.tools.register(defineTool({name: 'simulation_get_operation_status',
    description: 'Query the original simulator operation receipt from a background goal. Read-only; never resend a command.',
    parameters: {operationId: {type: 'string', required: true}},
    output: {schema: {type: 'json'}, render: (_args, result) => [{type: 'text', text: JSON.stringify(result)}]},
    execute(args, execution) {
      return transport.invoke({sessionId: String(execution.agent?.id ?? ''), callId: String(execution.callId ?? ''),
        name: 'simulation_get_operation_status', arguments: args}, execution.signal);
    },
  }));
  ctx.tools.register(defineTool({name: 'schedule_goal_wake',
    description: 'Schedule an additional background goal check, only in an enabled goal session. Use an ISO timestamp with timezone 15 minutes to 7 days ahead and a concrete reason. Does not replace the hourly check or authorize treatment. Respect the actual accepted time returned by the host.',
    parameters: {at: {type: 'string', required: true}, reason: {type: 'string', required: true}},
    output: {schema: {type: 'json'}, render: (_args, result) => [{type: 'text', text: JSON.stringify(result)}]},
    execute(args, execution) {
      return transport.invoke({sessionId: String(execution.agent?.id ?? ''), callId: String(execution.callId ?? ''),
        name: 'schedule_goal_wake', arguments: args}, execution.signal);
    },
  }));
  ctx.tools.register(defineTool({name: 'read_glucose_skill',
    description: 'Read SKILL.md or a Markdown reference in the packaged glucose skill. Start with SKILL.md.',
    parameters: {path: {type: 'string', required: true}, offset: {type: 'integer'}, limit: {type: 'integer'}},
    output: {schema: {type: 'string'}, render: (_args, text) => [{type: 'text', text}]},
    async execute(args) {
      if (args.path !== 'SKILL.md' && !/^references\/[a-zA-Z0-9._/-]+\.md$/.test(args.path)) throw new Error('Invalid skill reference');
      const target = path.resolve('/dsh/workspace/skill', args.path);
      if (!target.startsWith('/dsh/workspace/skill/')) throw new Error('Reference escapes skill');
      const offset = args.offset ?? 0, limit = args.limit ?? 24000;
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 48000) throw new Error('Invalid reference window');
      const text = await fs.readFile(target, 'utf8');
      return text.slice(offset, offset + limit) + (offset + limit < text.length ? `\n[Next offset: ${offset + limit}; total characters: ${text.length}]` : '');
    },
  }));
  for (const spec of createRuntimeTools({}, 'schema-only')) {
    ctx.tools.register(defineTool({
      name: spec.name, description: spec.description, parameters: spec.parameters,
      output: {schema: {type: 'json'}, render: (_args, result) => [{type: 'text', text: JSON.stringify(result)}]},
      execute(args, execution) {
        return transport.invoke({sessionId: String(execution.agent?.id ?? ''),
          callId: String(execution.callId ?? ''), name: spec.name, arguments: args}, execution.signal);
      },
    }));
  }
  ctx.on('dispose', () => transport.close());
}
