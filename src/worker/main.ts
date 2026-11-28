import { chmodSync, lstatSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { createServiceHost, SESSION_EVENTS_PATH, readSessionEventRequest } from '@openchamber/sdk';
import { body, json, sameSecret } from '../common.ts';
import { workerConfigSchema } from './config.ts';
import { GitWork } from './git.ts';
import { FileJournal, RemoteGateway, Runner } from './runner.ts';

const env = process.env;
const port = Number(env.OPENCHAMBER_SERVICE_PORT);
const token = env.OPENCHAMBER_SERVICE_TOKEN;
const dataDir = env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!port || !token || !dataDir || !path.isAbsolute(dataDir)) {
  console.error('devbot must be started by OpenChamber');
  process.exit(1);
}
const host = createServiceHost({ env });
let runner: Runner | undefined;
let interval = 5_000;
let noted = false;
let failures = 0;
let stopping = false;

const server = createServer({ requestTimeout: 5_000, headersTimeout: 3_000 }, (req, res) => {
  if (!sameSecret(req.headers.authorization, `Bearer ${token}`)) return json(res, 401, { ok: false });
  if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true });
  if (req.method !== 'POST' || req.url !== SESSION_EVENTS_PATH) return json(res, 404, { ok: false });
  void (async () => {
    const event = readSessionEventRequest((await body(req, 500_000)).toString());
    if (!event) return json(res, 400, { ok: false, error: 'invalid session event' });
    runner?.observe(event);
    json(res, 200, { ok: true });
  })().catch(() => json(res, 503, { ok: false, error: 'session event unavailable' }));
});
server.setTimeout(7_000, (socket) => socket.destroy());

async function loop() {
  if (stopping) return;
  try {
    if (!runner) {
      process.umask(0o077);
      chmodSync(dataDir!, 0o700);
      const filename = path.join(dataDir!, 'config.json');
      const stat = lstatSync(filename);
      if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('worker config permissions');
      const config = workerConfigSchema.parse(JSON.parse(readFileSync(filename, 'utf8')));
      runner = new Runner(new FileJournal(dataDir!), new RemoteGateway(config), host.sessions,
        new GitWork(config.repositories, dataDir!), config);
      interval = config.pollSeconds * 1_000;
      await host.needsConfiguration(null).catch(() => {});
    }
    await runner.tick();
    failures = 0;
  } catch {
    failures++;
    if (!runner && !noted) {
      noted = true;
      console.error('devbot worker not configured; check the service data directory, config and journal');
      await host.needsConfiguration('Add a private config.json to the Devbot service data directory on the LAN host.').catch(() => {});
    } else if (runner && (failures === 1 || failures % 60 === 0)) console.error('devbot worker poll/reconciliation failed');
  } finally {
    if (!stopping) setTimeout(() => { void loop(); }, Math.min(60_000, interval * Math.max(1, Math.min(failures, 6)))).unref();
  }
}
server.listen(port, '127.0.0.1', () => { void loop(); });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { stopping = true; server.close(() => process.exit(0)); });
}
