import { chmodSync, lstatSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { createServiceHost, SESSION_EVENTS_PATH, readSessionEventRequest } from '@openchamber/sdk';
import { body, HttpError, json, parseJson, sameSecret } from '../common.ts';
import { sameSelection, selectionOf } from '../control.ts';
import { bootstrapSchema, loadBootstrap, sameScope, saveBootstrap, scopeOf } from './config.ts';
import { GitWork } from './git.ts';
import { FileJournal, GatewayError, RemoteGateway, Runner, RuntimeAcceptanceRequired, SessionBindings } from './runner.ts';

const env = process.env;
const port = Number(env.OPENCHAMBER_SERVICE_PORT);
const token = env.OPENCHAMBER_SERVICE_TOKEN;
const dir = env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!port || !token || !dir || !path.isAbsolute(dir)) {
  console.error('devbot must be started by OpenChamber');
  process.exit(1);
}
const dataDir: string = dir;
process.umask(0o077);
try {
  const stat = lstatSync(dataDir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || realpathSync(dataDir) !== dataDir) throw new Error();
  chmodSync(dataDir, 0o700);
} catch {
  console.error('devbot service data directory is unsafe');
  process.exit(1);
}
const host = createServiceHost({ env });
let runner: Runner | undefined;
let saving = false;
let ticking = false;
let failures = 0;
let stopping = false;
let timer: NodeJS.Timeout | undefined;
let lastNotice: string | null | undefined;
const missing = 'Open the Devbot panel and enter the gateway URL, instance ID and token.';
const journalProblem = 'Devbot paused: the local turn journal could not be safely read or is for another connection. See the migration/recovery guide.';
const routeProblem = 'Devbot paused: restore the active turn’s original repository route in the gateway TOML.';
const runtimeProblem = 'Devbot paused: verify the gateway and confirm its model and agent in the Devbot panel.';
let status = 'starting';

function notice(text: string | null) {
  if (lastNotice === text) return;
  lastNotice = text;
  void host.needsConfiguration(text).catch(() => { if (lastNotice === text) lastNotice = undefined; });
}
function schedule(delay: number) {
  if (timer) clearTimeout(timer);
  if (!stopping) timer = setTimeout(() => { timer = undefined; void loop(); }, delay).unref();
}

const server = createServer({ requestTimeout: 5_000, headersTimeout: 3_000 }, (req, res) => {
  if (!sameSecret(req.headers.authorization, `Bearer ${token}`)) return json(res, 401, { ok: false });
  void (async () => {
    if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true });
    if (req.method === 'GET' && req.url === '/config') {
      try {
        const saved = loadBootstrap(dataDir);
        return json(res, 200, { configured: !!saved, scope: saved ? scopeOf(saved) : null, status });
      } catch { return json(res, 200, { configured: false, scope: null, status: 'unsafe-local-settings' }); }
    }
    if (req.method === 'PUT' && req.url === '/config') {
      const checked = bootstrapSchema.safeParse(parseJson(await body(req, 4096)));
      if (!checked.success) throw new HttpError(400, 'invalid-settings');
      if (ticking || saving) throw new HttpError(409, 'worker-busy');
      saving = true;
      let changed = false;
      try {
        const config = checked.data;
        const current = loadBootstrap(dataDir);
        const journal = new FileJournal(dataDir, current ?? config);
        let active;
        try { active = journal.read(); } catch { throw new HttpError(409, 'journal-unavailable'); }
        if (active && current && !sameScope(config, current)) throw new HttpError(409, 'active-turn-connection-locked');
        let snapshot;
        try { snapshot = await new RemoteGateway(config, new SessionBindings(dataDir, config)).preview(); }
        catch (error) {
          throw new HttpError(error instanceof GatewayError && error.status === 401 ? 422 : 503,
            error instanceof GatewayError && error.status === 401 ? 'gateway-credentials-rejected' : 'gateway-config-unavailable');
        }
        if (active && ((current?.selection && !sameSelection(current.selection, snapshot))
          || !snapshot.repositories.some((r) => r.name === active.job.repo && r.route === active.job.route))) {
          throw new HttpError(409, 'route-paused');
        }
        const selection = selectionOf(snapshot);
        // A verification request never enrolls a new model or agent. The local
        // panel must confirm what it displayed; re-read the gateway on that request.
        const accepted = config.selection ?? (current && sameScope(config, current) ? current.selection : undefined);
        if (!sameSelection(accepted, selection)) return json(res, 409, { error: 'runtime-approval-required', selection });
        saveBootstrap(dataDir, { ...config, selection });
        changed = true;
        status = 'checking';
        return json(res, 200, { configured: true, scope: scopeOf(config), status });
      } finally {
        saving = false;
        if (changed || !timer) schedule(0);
      }
    }
    if (req.method !== 'POST' || req.url !== SESSION_EVENTS_PATH) throw new HttpError(404, 'not-found');
    const event = readSessionEventRequest((await body(req, 500_000)).toString());
    if (!event) throw new HttpError(400, 'invalid-session-event');
    runner?.observe(event);
    json(res, 200, { ok: true });
  })().catch((error: unknown) => {
    const code = error instanceof HttpError ? error.code : 'service-data-unavailable';
    json(res, error instanceof HttpError ? error.status : 503, { error: code });
  });
});
server.setTimeout(20_000, (socket) => socket.destroy());

async function loop() {
  if (stopping || saving || ticking) return;
  ticking = true;
  let interval = 5_000;
  try {
    const config = loadBootstrap(dataDir);
    if (!config) { status = 'needs-configuration'; notice(missing); return; }
    const gateway = new RemoteGateway(config, new SessionBindings(dataDir, config));
    const journal = new FileJournal(dataDir, config);
    let active;
    try { active = journal.read(); } catch { status = 'journal-unavailable'; notice(journalProblem); return; }
    const snapshot = await gateway.refresh();
    interval = snapshot.pollSeconds * 1000;
    // A callback could have updated the active state during refresh. Runner reloads it synchronously below.
    if (active && !snapshot.repositories.some((r) => r.name === active.job.repo && r.route === active.job.route)) {
      status = 'route-paused'; notice(routeProblem); return;
    }
    const repositories = Object.fromEntries(snapshot.repositories.map((r) => [r.name, r]));
    const work = new GitWork(repositories, dataDir);
    runner = new Runner(journal, gateway, host.sessions, work, snapshot);
    await runner.tick();
    if (!journal.read()) await gateway.cleanOffered(work, host.sessions);
    failures = 0;
    status = 'connected';
    notice(null);
  } catch (error) {
    failures++;
    status = error instanceof RuntimeAcceptanceRequired ? 'runtime-approval-required'
      : (error instanceof GatewayError && error.status === 401) ? 'credentials-rejected' : 'paused';
    const message = status === 'credentials-rejected'
      ? 'The gateway rejected the saved credentials. Check the instance ID and enter a new token in the Devbot panel.'
      : status === 'runtime-approval-required' ? runtimeProblem
        : 'Devbot is paused: the gateway, saved state or session binding could not be verified. Check the gateway and recovery guide.';
    notice(message);
    if (failures === 1 || failures % 60 === 0) console.error('devbot worker paused; configuration or reconciliation failed');
  } finally {
    ticking = false;
    schedule(Math.min(60_000, interval * Math.max(1, Math.min(failures, 6))));
  }
}
server.listen(port, '127.0.0.1', () => { void loop(); });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { stopping = true; if (timer) clearTimeout(timer); server.close(() => process.exit(0)); });
}
