import fs from 'node:fs';
const root = process.env.SWEET_VERIFY_ROOT ?? '/service';
const config = JSON.parse(fs.readFileSync(root + '/private/goal.json'));
const checks = [
  ['model', config.model.baseUrl.replace(/\/$/, '') + '/models', {Authorization: 'Bearer ' + config.model.apiKey}],
  ['relay', config.relay.baseUrl.replace(/\/$/, '') + '/api/v1/device/' + encodeURIComponent(config.relay.deviceId) + '/status', {'X-AI-Key': config.relay.aiKey}],
  ['nightscout', config.nightscout.url.replace(/\/$/, '') + '/api/v1/status.json', {}],
];
const results = [];
for (const [name, url, headers] of checks) {
  const started = Date.now();
  try {
    const res = await fetch(url, {headers, redirect: 'error', signal: AbortSignal.timeout(20000)});
    const body = await res.json();
    results.push({name, httpStatus: res.status, elapsedMs: Date.now() - started,
      ...(name === 'relay' ? {apiStatus: body.status, expectedDevice: body.data?.device_id === config.relay.deviceId} : {}),
      ...(name === 'model' ? {configuredModelListed: body.data?.some(m => m.id === config.model.model)} : {})});
  } catch (error) {results.push({name, error: error.cause?.code ?? error.name, elapsedMs: Date.now() - started});}
}
fs.writeFileSync(root + '/ops/CONNECTION-VERIFICATION.json', JSON.stringify(results, null, 2) + '\n', {mode: 0o600});
console.log(JSON.stringify(results));
