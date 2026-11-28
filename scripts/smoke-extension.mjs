import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

const parent = path.resolve('.test-tmp');
await mkdir(parent, { recursive: true });
const data = await mkdtemp(path.join(parent, 'extension-smoke-'));
const reserve = net.createServer().listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise((resolve, reject) => reserve.close((error) => error ? reject(error) : resolve()));
const token = 'fixture-service-token';
const worker = spawn(process.execPath, ['dist/extension/service/main.js'], {
  stdio: 'ignore', env: {
    OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: token, OPENCHAMBER_SERVICE_DATA_DIR: data,
  },
});
const ended = once(worker, 'exit');
const api = `http://127.0.0.1:${port}`;
const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
try {
  let result;
  for (let i = 0; i < 80 && !result; i++) {
    result = await fetch(`${api}/health`, { signal: AbortSignal.timeout(500) }).catch(() => null);
    if (!result) await setTimeout(25);
  }
  assert.equal(result?.status, 401);
  assert.equal((await fetch(`${api}/health`, { headers: auth })).status, 200);
  assert.equal((await fetch(`${api}/session-events`, { headers: auth, method: 'POST', body: '{}' })).status, 400);
  const event = {
    v: 1, requestId: 'smoke-request', event: {
      id: 'smoke-event', type: 'session-created', at: Date.now(), linked: [],
      session: { id: 'ses_ignored', parentId: null }, project: { directory: '/unrelated' },
    },
  };
  assert.deepEqual(await (await fetch(`${api}/session-events`, {
    headers: auth, method: 'POST', body: JSON.stringify(event),
  })).json(), { ok: true });
  console.log('Bundled extension loopback smoke: 4 assertions passed.');
} finally {
  worker.kill('SIGTERM');
  const kill = globalThis.setTimeout(() => worker.kill('SIGKILL'), 2_000);
  await ended;
  clearTimeout(kill);
  await rm(data, { recursive: true, force: true });
}
