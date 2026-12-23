import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, rm, readFile, stat} from 'node:fs/promises';
import {createPlatformRelay} from './platform-relay.mjs';

function makeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

test('platform relay config save, mask, dashboard, detail, register, reset, delete', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diab-platform-relay-'));
  const calls = [];
  const mockFetcher = async (url, opts = {}) => {
    calls.push({url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body});
    const u = new URL(url);
    if (u.pathname === '/aapsserver/health') {
      return makeResponse(200, {status: 'ok'});
    }
    if (u.pathname === '/aapsserver/api/v1/device/register') {
      const payload = JSON.parse(opts.body);
      return makeResponse(200, {
        status: 'ok',
        data: {
          device_id: payload.device_id,
          api_key: 'aaps_api_123',
          ai_key: 'aaps_ai_456',
        },
      });
    }
    const adminKey = opts.headers?.['X-Admin-Key'];
    if (adminKey !== 'secret-admin-key') {
      return makeResponse(401, {detail: 'Invalid admin key'});
    }
    if (u.pathname === '/aapsserver/api/v1/admin/dashboard') {
      return makeResponse(200, {
        status: 'ok',
        data: {
          summary: {total_devices: 1, online_devices: 1},
          devices: [{
            device_id: 'dev_alpha',
            name: 'Alpha Phone',
            online: true,
            last_seen: '2026-12-13T10:00:00Z',
            bg: 144,
            iob: 1.5,
            cob: 10,
            loop_mode: 'closed',
          }],
          recent_commands: [{id: 1, type: 'bolus'}],
        },
      });
    }
    if (u.pathname === '/aapsserver/api/v1/admin/devices') {
      return makeResponse(200, {
        status: 'ok',
        data: {devices: [{device_id: 'dev_alpha', name: 'Alpha Phone', online: true}]},
      });
    }
    if (u.pathname === '/aapsserver/api/v1/admin/device/dev_alpha' && (opts.method || 'GET') === 'GET') {
      return makeResponse(200, {
        status: 'ok',
        data: {
          device: {
            device_id: 'dev_alpha',
            name: 'Alpha Phone',
            api_key: 'aaps_api_alpha',
            ai_key: 'aaps_ai_alpha',
            online: true,
            max_single_bolus: 8,
          },
        },
      });
    }
    if (u.pathname === '/aapsserver/api/v1/admin/device/dev_alpha/reset-key') {
      return makeResponse(200, {status: 'ok', data: {api_key: 'aaps_api_new'}});
    }
    if (u.pathname === '/aapsserver/api/v1/admin/device/dev_alpha/reset-ai-key') {
      return makeResponse(200, {status: 'ok', data: {ai_key: 'aaps_ai_new'}});
    }
    if (u.pathname === '/aapsserver/api/v1/admin/device/dev_alpha' && opts.method === 'DELETE') {
      return makeResponse(200, {status: 'ok', data: {deleted: true}});
    }
    return makeResponse(404, {detail: 'not found'});
  };

  try {
    const relay = createPlatformRelay(dir, {fetcher: mockFetcher});

    // Initially unconfigured
    const initial = await relay.publicConfig();
    assert.equal(initial.hasAdminKey, false);
    assert.equal('adminKey' in initial, false);
    const uncfgDash = await relay.dashboard();
    assert.equal(uncfgDash.hasAdminKey, false);
    assert.deepEqual(uncfgDash.devices, []);

    // Reject invalid Admin Key with 422
    await assert.rejects(
      () => relay.saveConfig({baseUrl: 'https://example.test/aapsserver/', adminKey: 'wrong-key'}),
      err => err.status === 422,
    );

    // Save valid config
    const saved = await relay.saveConfig({baseUrl: 'https://example.test/aapsserver/', adminKey: 'secret-admin-key'});
    assert.equal(saved.baseUrl, 'https://example.test/aapsserver');
    assert.equal(saved.hasAdminKey, true);
    assert.equal('adminKey' in saved, false);
    assert.deepEqual(saved.summary, {total_devices: 1, online_devices: 1});

    // Verify file written with 0600 permissions and publicConfig never leaks adminKey
    const cfgPath = path.join(dir, 'platform-relay.json');
    const rawFile = JSON.parse(await readFile(cfgPath, 'utf8'));
    assert.equal(rawFile.adminKey, 'secret-admin-key');
    const st = await stat(cfgPath);
    assert.equal(st.mode & 0o777, 0o600);
    const pub = await relay.publicConfig();
    assert.equal(pub.hasAdminKey, true);
    assert.equal('adminKey' in pub, false);

    // Dashboard maps bg mg/dL -> mmol/L and device status
    const dash = await relay.dashboard();
    assert.equal(dash.hasAdminKey, true);
    assert.equal(dash.devices.length, 1);
    assert.equal(dash.devices[0].deviceId, 'dev_alpha');
    assert.equal(dash.devices[0].bgMmolL, 8);
    assert.equal(dash.devices[0].iob, 1.5);
    assert.equal(dash.devices[0].loopMode, 'closed');

    // Device detail
    const detail = await relay.deviceDetail('dev_alpha');
    assert.equal(detail.apiKey, 'aaps_api_alpha');
    assert.equal(detail.aiKey, 'aaps_ai_alpha');
    assert.equal(detail.limits.max_single_bolus, 8);

    // Register device
    const reg = await relay.registerDevice({deviceId: 'dev_beta', name: 'Beta Phone', max_single_bolus: 5});
    assert.equal(reg.deviceId, 'dev_beta');
    assert.equal(reg.apiKey, 'aaps_api_123');
    assert.equal(reg.aiKey, 'aaps_ai_456');

    // Reset keys
    const resetApi = await relay.resetKey('dev_alpha', 'api');
    assert.equal(resetApi.apiKey, 'aaps_api_new');
    const resetAi = await relay.resetKey('dev_alpha', 'ai');
    assert.equal(resetAi.aiKey, 'aaps_ai_new');

    // Delete device
    const del = await relay.deleteDevice('dev_alpha');
    assert.deepEqual(del, {deleted: true, deviceId: 'dev_alpha'});

    // URL validation
    await assert.rejects(
      () => relay.saveConfig({baseUrl: 'ftp://invalid.test'}),
      err => err.status === 400,
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
