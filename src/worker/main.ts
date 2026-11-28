import { chmodSync, lstatSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { createServiceHost, SESSION_EVENTS_PATH, readSessionEventRequest } from '@openchamber/sdk';
import { body, HttpError, json, parseJson, sameSecret } from '../common.ts';
import { sameSelection, selectionOf } from '../control.ts';
import { loadApprovalOptIn, RemoteApprovals, WorkerApprovals } from './approvals.ts';
import { ConcurrentWorker } from './concurrent.ts';
import { bootstrapSchema, loadBootstrap, sameScope, saveBootstrap, scopeOf } from './config.ts';
import type { Bootstrap } from './config.ts';
import { GitWork } from './git.ts';
import { TurnJournals } from './journal.ts';
import { GatewayError, RemoteGateway, Runner, RuntimeAcceptanceRequired, SessionBindings, TurnPaused } from './runner.ts';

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
declare const __DEVBOT_APPROVAL_BUILD__: boolean;
// Only the separate artifact requests sessionAnswers. Method presence in the SDK is not a grant.
const answerPermission = typeof __DEVBOT_APPROVAL_BUILD__ !== 'undefined' && __DEVBOT_APPROVAL_BUILD__
  ? host.sessions.answerPermission : undefined;
const workerApprovals = (config: Bootstrap, revision?: string) => new WorkerApprovals(
  config, () => loadApprovalOptIn(dataDir, config), answerPermission, revision ? new RemoteApprovals(config, revision).send : undefined,
);
const concurrent = new ConcurrentWorker(host.sessions);
let legacyRunner: Runner | undefined;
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
const genericProblem = 'Devbot is paused: the gateway, saved state or session binding could not be verified. Check the gateway and recovery guide.';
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
function showAttention(error: unknown) {
  if (error instanceof TurnPaused) {
    switch (error.reason) {
      case 'route': status = 'route-paused'; notice(routeProblem); return;
      case 'protocol':
        status = 'paused';
        notice('Devbot is holding pending LAN work. Restore the gateway version that supports concurrent turns.');
        return;
      case 'local-input':
        status = 'paused';
        notice('A Devbot turn is holding its slot while it waits for input in OpenChamber.');
        return;
      case 'uncertain':
        status = 'paused';
        notice('A Devbot turn is holding its slot because its OpenChamber session may still be running. Inspect the session locally.');
        return;
      case 'reservation':
        status = 'paused';
        notice('Devbot could not verify a pending turn with the gateway. Its local journal was kept.');
        return;
    }
  }
  status = error instanceof RuntimeAcceptanceRequired ? 'runtime-approval-required'
    : (error instanceof GatewayError && error.status === 401) ? 'credentials-rejected' : 'paused';
  notice(status === 'credentials-rejected'
    ? 'The gateway rejected the saved credentials. Check the instance ID and enter a new token in the Devbot panel.'
    : status === 'runtime-approval-required' ? runtimeProblem : genericProblem);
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
      if (ticking || saving || concurrent.busy) throw new HttpError(409, 'worker-busy');
      saving = true;
      let changed = false;
      try {
        const config = checked.data;
        const current = loadBootstrap(dataDir);
        const journals = new TurnJournals(dataDir, current ?? config);
        let saved;
        try { saved = journals.read(); } catch { throw new HttpError(409, 'journal-unavailable'); }
        const active = [...saved.turns.values(), ...(saved.legacy ? [saved.legacy] : [])];
        const locked = active.length > 0 || saved.pending;
        if (locked && current && !sameScope(config, current)) throw new HttpError(409, 'active-turn-connection-locked');
        let snapshot;
        const gateway = new RemoteGateway(config, new SessionBindings(dataDir, config));
        try { snapshot = await gateway.preview(); }
        catch (error) {
          throw new HttpError(error instanceof GatewayError && error.status === 401 ? 422 : 503,
            error instanceof GatewayError && error.status === 401 ? 'gateway-credentials-rejected' : 'gateway-config-unavailable');
        }
        if ((saved.turns.size || saved.pending) && !gateway.concurrent) throw new HttpError(409, 'journal-unavailable');
        if (locked && ((current?.selection && !sameSelection(current.selection, snapshot))
          || active.some(({ job }) => !snapshot.repositories.some((r) => r.name === job.repo && r.route === job.route)))) {
          throw new HttpError(409, 'route-paused');
        }
        const selection = selectionOf(snapshot);
        // A verification request never enrolls a new model or agent. The local
        // panel must confirm what it displayed; re-read the gateway on that request.
        const accepted = config.selection ?? (current && sameScope(config, current) ? current.selection : undefined);
        if (!sameSelection(accepted, selection)) return json(res, 409, { error: 'runtime-approval-required', selection });
        if (!locked && saved.fenced) journals.releaseEmptyFence();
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
    if (legacyRunner) legacyRunner.observe(event);
    else {
      const config = loadBootstrap(dataDir);
      if (config) concurrent.observe(new TurnJournals(dataDir, config), event, workerApprovals(config));
    }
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
    const journals = new TurnJournals(dataDir, config);
    let saved;
    try { saved = journals.read(); } catch { status = 'journal-unavailable'; notice(journalProblem); return; }
    const snapshot = await gateway.refresh();
    interval = snapshot.pollSeconds * 1000;
    const repositories = Object.fromEntries(snapshot.repositories.map((r) => [r.name, r]));
    const work = new GitWork(repositories, dataDir);
    if (gateway.concurrent) {
      await concurrent.tick(journals, gateway, work, snapshot, workerApprovals(config, snapshot.revision));
      if (concurrent.attention) { failures = 0; showAttention(concurrent.attention); return; }
    } else {
      if (saved.turns.size || saved.pending || concurrent.busy) throw new TurnPaused('protocol');
      const job = saved.legacy?.job;
      if (job && !snapshot.repositories.some((r) => r.name === job.repo && r.route === job.route)) throw new TurnPaused('route');
      if (saved.fenced) journals.releaseEmptyFence();
      legacyRunner = new Runner(journals.legacy, gateway, host.sessions, work, snapshot);
      await legacyRunner.tick();
    }
    failures = 0;
    status = 'connected';
    notice(null);
  } catch (error) {
    showAttention(error);
    if (error instanceof TurnPaused) failures = 0;
    else if (++failures === 1 || failures % 60 === 0) console.error('devbot worker paused; configuration or reconciliation failed');
  } finally {
    legacyRunner = undefined;
    ticking = false;
    schedule(Math.min(60_000, interval * Math.max(1, Math.min(failures, 6))));
  }
}
server.listen(port, '127.0.0.1', () => { void loop(); });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { stopping = true; if (timer) clearTimeout(timer); server.close(() => process.exit(0)); });
}
