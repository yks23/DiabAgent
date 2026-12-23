import fs from 'node:fs/promises';
import path from 'node:path';

export const name = 'sweet-session-state';
export const inject = ['sessionPersistence'];

/** Export original DSH session logs, excluding credentials and profile config. */
export function apply(ctx) {
  let active = false;
  const receive = async event => {
    const request = event.data;
    if (request?.type !== 'sweet.state.export' || typeof request.id !== 'string') return;
    if (active) {
      globalThis.postMessage({type: 'sweet.state.result', id: request.id, ok: false, error: 'Export already active'});
      return;
    }
    active = true;
    try {
      await ctx.sessionPersistence.flush();
      const files = {};
      let bytes = 0, count = 0;
      const walk = async directory => {
        for (const entry of await fs.readdir(directory, {withFileTypes: true})) {
          const full = path.join(directory, entry.name);
          if (entry.isDirectory()) {await walk(full); continue;}
          if (!entry.isFile()) throw new Error('Unexpected session-store entry');
          const content = await fs.readFile(full);
          bytes += content.byteLength; count++;
          if (bytes > 16 * 1024 * 1024 || count > 1000) throw new Error('Session backup exceeds storage limit');
          files[path.relative('/dsh', full)] = new Uint8Array(content);
        }
      };
      try {await walk('/dsh/home/sessions');} catch (error) {if (error.code !== 'ENOENT') throw error;}
      const archive = await globalThis.sweetPackSessionOverlay(files);
      globalThis.postMessage({type: 'sweet.state.result', id: request.id, ok: true,
        overlayBase64: Buffer.from(archive).toString('base64'), bytes, count});
    } catch (error) {
      globalThis.postMessage({type: 'sweet.state.result', id: request.id, ok: false, error: String(error.message)});
    } finally {active = false;}
  };
  globalThis.addEventListener('message', receive);
  ctx.on('dispose', () => globalThis.removeEventListener('message', receive));
}
