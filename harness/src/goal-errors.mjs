export function errorDetail(error, stage, secrets = []) {
  let message = String(error?.message ?? 'Unknown failure');
  for (const secret of secrets.filter(value => typeof value === 'string' && value.length > 0)) message = message.split(secret).join('[redacted]');
  message = message.replace(/https?:\/\/\S+/g, '[url]')
    .replace(/\b(?:sk-|Bearer\s+)[a-zA-Z0-9_\-.]+/gi, '[redacted]');
  const kind = String(error?.code ?? error?.name ?? 'Error').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  return {kind, stage, message: message.slice(0, 800), retryable: false,
    ...(Number.isInteger(error?.status) ? {httpStatus: error.status} : {}),
    ...(error?.earliestAt ? {earliestAt: error.earliestAt} : {}),
    commandReplayAllowed: false};
}

// Retry only saving the same in-memory state, never the preceding tool or model invocation.
export async function saveDurably(save, observe, {signal, wait = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  let attempt = 0;
  for (;;) {
    try { return await save(); }
    catch (error) {
      if (!['ENOSPC', 'EDQUOT', 'EIO'].includes(error?.code)) throw error;
      observe({event: 'state_persistence_failed', kind: error.code, attempt: ++attempt, durable: false});
      if (signal?.aborted) throw error;
      await wait(Math.min(30000, 1000 * 2 ** Math.min(attempt - 1, 5)));
    }
  }
}
