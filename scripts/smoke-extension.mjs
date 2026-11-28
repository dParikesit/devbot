import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const parent = path.resolve('.test-tmp');
await mkdir(parent, { recursive: true });
const data = await mkdtemp(path.join(parent, 'extension-smoke-'));
const certDir = await mkdtemp(path.join(parent, 'extension-tls-'));
const cert = path.join(certDir, 'cert.pem');
const key = path.join(certDir, 'key.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
const gatewayToken = randomBytes(32).toString('base64url');
const snapshot = { version: 1, instance: 'openchamber', revision: '', model: 'test/model', agent: 'devbot-builder',
  pollSeconds: 3, turnMinutes: 45, repositories: [] };
snapshot.revision = createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(snapshot).sort()))).digest('hex');
let nextPoll = 0;
let redirect = false;
let targetVisits = 0;
const gateway = createServer({ cert: await readFile(cert), key: await readFile(key) }, (req, res) => {
  if (req.url === '/unexpected') { targetVisits++; res.writeHead(401).end(); return; }
  if (req.headers.authorization !== `Bearer ${gatewayToken}` || req.headers['x-devbot-instance'] !== snapshot.instance) {
    res.writeHead(401).end();
    return;
  }
  if (req.url === '/worker/v1/config') {
    if (redirect) { res.writeHead(302, { location: '/unexpected' }).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(snapshot));
  } else if (req.url === '/worker/v1/next' && req.headers['x-devbot-config'] === snapshot.revision) {
    nextPoll++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"job":null}');
  } else res.writeHead(404).end();
}).listen(0, '127.0.0.1');
await once(gateway, 'listening');
const gatewayOrigin = `https://127.0.0.1:${gateway.address().port}`;
const reserve = net.createServer().listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise((resolve, reject) => reserve.close((error) => error ? reject(error) : resolve()));
const token = 'fixture-service-token';
const start = () => spawn(process.execPath, ['dist/extension/service/main.js'], {
  stdio: 'ignore', env: {
    OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: token, OPENCHAMBER_SERVICE_DATA_DIR: data,
    NODE_EXTRA_CA_CERTS: cert,
  },
});
let worker = start();
async function stop() {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const ended = once(worker, 'exit');
  worker.kill('SIGTERM');
  const kill = globalThis.setTimeout(() => worker.kill('SIGKILL'), 2_000);
  await ended;
  clearTimeout(kill);
}
const api = `http://127.0.0.1:${port}`;
const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
let checks = 0;
const eq = (...args) => { assert.equal(...args); checks++; };
const deepEq = (...args) => { assert.deepEqual(...args); checks++; };
async function until(fn) {
  for (let i = 0; i < 120; i++) {
    const value = await fn();
    if (value) return value;
    await setTimeout(25);
  }
  throw new Error('smoke test timed out');
}
const put = (payload, headers = auth) => fetch(`${api}/config`, { method: 'PUT', headers, body: JSON.stringify(payload) });
const get = async () => (await fetch(`${api}/config`, { headers: auth })).json();
const ready = () => until(() => fetch(`${api}/health`, { signal: AbortSignal.timeout(500) }).catch(() => null));
try {
  eq((await ready()).status, 401);
  eq((await fetch(`${api}/health`, { headers: auth })).status, 200);
  eq((await fetch(`${api}/config`)).status, 401);
  eq((await put({}, {})).status, 401);
  eq((await get()).configured, false);
  eq((await put({ gateway: gatewayOrigin, instance: 'openchamber' })).status, 400);
  eq((await put({ gateway: gatewayOrigin, instance: 'fake', token: gatewayToken })).status, 422);
  eq((await get()).configured, false);
  const settings = { gateway: gatewayOrigin, instance: snapshot.instance, token: gatewayToken };
  redirect = true;
  eq((await put(settings)).status, 503);
  eq(targetVisits, 0);
  eq((await get()).configured, false);
  redirect = false;
  const saved = await put(settings);
  eq(saved.status, 200);
  deepEq(await saved.json(), { configured: true, scope: { gateway: gatewayOrigin, instance: snapshot.instance }, status: 'checking' });
  await until(async () => nextPoll > 0 && (await get()).status === 'connected');
  const filename = path.join(data, 'bootstrap-v1.json');
  eq((await stat(filename)).mode & 0o777, 0o600);
  deepEq(JSON.parse(await readFile(filename, 'utf8')), settings);
  eq((await put({ ...settings, token: randomBytes(32).toString('base64url') })).status, 422);
  deepEq(JSON.parse(await readFile(filename, 'utf8')), settings);
  eq((await fetch(`${api}/session-events`, { headers: auth, method: 'POST', body: '{}' })).status, 400);
  const event = {
    v: 1, requestId: 'smoke-request', event: {
      id: 'smoke-event', type: 'session-created', at: Date.now(), linked: [],
      session: { id: 'ses_ignored', parentId: null }, project: { directory: '/unrelated' },
    },
  };
  deepEq(await (await fetch(`${api}/session-events`, {
    headers: auth, method: 'POST', body: JSON.stringify(event),
  })).json(), { ok: true });
  await stop();
  const oldPoll = nextPoll;
  worker = start();
  await ready();
  await until(async () => nextPoll > oldPoll && (await get()).status === 'connected');
  deepEq(await get(), { configured: true, scope: { gateway: gatewayOrigin, instance: snapshot.instance }, status: 'connected' });
  // Exercise the shipped classic script and actual SDK wire against a fake
  // authenticated parent. Only the parent has the local service bearer.
  let receive;
  let submit;
  const wire = [];
  const fields = Object.fromEntries(['gateway', 'instance', 'token', 'status', 'save'].map((id) =>
    [`#${id}`, { value: '', textContent: '', disabled: id === 'save' }]));
  fields['#settings'] = { addEventListener(kind, listener) { if (kind === 'submit') submit = listener; } };
  class FrameMessage { constructor(source, data) { this.source = source; this.data = data; } }
  const host = { postMessage(message) {
    const { channel, v } = message;
    const push = (data) => receive(new FrameMessage(host, { channel, v, ...data }));
    if (message.type === 'hello') queueMicrotask(() => {
      const ready = { type: 'ready', payload: { directory: null, session: null, connection: {}, settings: {}, item: null } };
      push(ready);
      push(ready);
    });
    else if (message.type === 'service-request') {
      const { path, method, body } = message.payload;
      wire.push([method, path]);
      void fetch(`${api}${path}`, { method, headers: auth, body }).then(async (response) => {
        const payload = { status: response.status, body: await response.text() };
        if (payload.body.includes(gatewayToken)) throw Error('secret leaked to the Devbot panel');
        push({ type: 'result', id: message.id, ok: true, payload });
      });
    }
  } };
  runInNewContext(await readFile('dist/extension/panel/main.js', 'utf8'), {
    window: { parent: host, addEventListener(kind, listener) { if (kind === 'message') receive = listener; } },
    document: { querySelector: (selector) => fields[selector] }, MessageEvent: FrameMessage,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  });
  await until(() => !fields['#save'].disabled);
  deepEq(wire, [['GET', '/config']]);
  eq(fields['#gateway'].value, gatewayOrigin);
  eq(fields['#instance'].value, snapshot.instance);
  eq(fields['#token'].value, '');
  fields['#token'].value = gatewayToken;
  await submit({ preventDefault() {} });
  eq(fields['#token'].value, '');
  deepEq(wire, [['GET', '/config'], ['PUT', '/config'], ['GET', '/config']]);
  eq(fields['#status'].textContent, 'Connection saved.');
  console.log(`Bundled extension loopback/TLS smoke: ${checks} assertions passed.`);
} finally {
  await stop();
  await new Promise((resolve) => { gateway.close(resolve); gateway.closeAllConnections(); });
  await rm(data, { recursive: true, force: true });
  await rm(certDir, { recursive: true, force: true });
}
