// Deployment-only network inheritance for SDK children with explicit env lists.
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';

const inherited = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy',
  'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS'];
const originalSpawn = childProcess.spawn;
childProcess.spawn = function(command, args, options) {
  if (!Array.isArray(args)) { options = args; args = []; }
  if (options?.env) {
    const env = {...options.env};
    for (const name of inherited) if (env[name] === undefined && process.env[name] !== undefined) env[name] = process.env[name];
    options = {...options, env};
  }
  return originalSpawn.call(this, command, args, options);
};
syncBuiltinESMExports();
