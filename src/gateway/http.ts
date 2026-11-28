import { createServer } from 'node:http';
import { approvalPath, approvalPolicyRequest, approvalProtocol, approvalProtocolHeader, approvalRequest } from '../approval-transport.ts';
import { MAX_REPORT, MAX_WEBHOOK, HttpError, body, cleanupProtocol, cleanupReportSchema, json, parseJson, reportSchema, sameSecret } from '../common.ts';
import { maxTurnPollBytes, turnNext, turnPollSchema, turnProtocol, turnProtocolHeader, turnReport } from '../turn-protocol.ts';
import type { Engine } from './engine.ts';
import { takeEvent, verifyWebhook } from './webhook.ts';

const workerPath = '/worker/v1/';

export function gatewayServer(engine: Engine, webhookSecret: string) {
  let pending = 0;
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 12_000, maxHeaderSize: 8_192 }, (req, res) => {
    if (pending >= 40) { json(res, 503, { error: 'busy' }); return; }
    pending++;
    void (async () => {
      const path = req.url;
      if (path === '/healthz' && req.method === 'GET') return json(res, 200, { ok: true });
      if (path === '/github/webhook' && req.method === 'POST') {
        const signature = req.headers['x-hub-signature-256'];
        const delivery = req.headers['x-github-delivery'];
        const event = req.headers['x-github-event'];
        if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature)) throw new HttpError(401, 'bad-signature');
        const raw = await body(req, MAX_WEBHOOK);
        if (!verifyWebhook(raw, signature, webhookSecret)) throw new HttpError(401, 'bad-signature');
        if (typeof delivery !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(delivery) || typeof event !== 'string') {
          throw new HttpError(400, 'missing-webhook-headers');
        }
        const candidate = takeEvent(event, parseJson(raw), engine.config, delivery, (repoId) => engine.approvals.policy(repoId));
        const intake = candidate?.kind === 'approval' && !engine.approvals.accepts(candidate.comment) ? null : candidate;
        const result = engine.store.accept(delivery, intake, Date.now());
        if (result === 'full') throw new HttpError(503, 'inbox-full');
        return json(res, 202, { status: intake ? result : 'ignored' });
      }
      const negotiated = path === `${workerPath}${turnNext}` || path === `${workerPath}${turnReport}`;
      if (req.method === 'POST' && (negotiated || path === approvalPath || path === `${workerPath}config`
        || path === `${workerPath}next` || path === `${workerPath}report`)) {
        const id = req.headers['x-devbot-instance'];
        const identity = typeof id === 'string' && engine.config.instances.get(id);
        if (!identity || !sameSecret(req.headers.authorization, `Bearer ${identity.token}`)) throw new HttpError(401, 'worker-unauthorized');
        const instance = identity.snapshot.instance;
        const asksForTurns = req.headers[turnProtocolHeader] === turnProtocol;
        if (path === approvalPath) {
          if (req.headers[approvalProtocolHeader] !== approvalProtocol) throw new HttpError(404, 'not-found');
          if (req.headers['x-devbot-config'] !== identity.snapshot.revision) throw new HttpError(409, 'stale-config');
          const value = parseJson(await body(req, 4096));
          res.setHeader(approvalProtocolHeader, approvalProtocol);
          if (approvalPolicyRequest.safeParse(value).success) return json(res, 200, engine.approvals.pins(instance));
          const request = approvalRequest.safeParse(value);
          if (!request.success) throw new HttpError(400, 'invalid-approval-request');
          return json(res, 200, await engine.approvals.request(instance, request.data, () => !res.destroyed));
        }
        if (path === `${workerPath}config`) {
          await body(req, 1024);
          if (asksForTurns) res.setHeader(turnProtocolHeader, turnProtocol);
          return json(res, 200, identity.snapshot);
        }
        if (negotiated !== asksForTurns) throw new HttpError(404, 'not-found');
        if (req.headers['x-devbot-config'] !== identity.snapshot.revision) throw new HttpError(409, 'stale-config');
        if (negotiated) res.setHeader(turnProtocolHeader, turnProtocol);
        if (path === `${workerPath}${turnNext}`) {
          const poll = turnPollSchema.safeParse(parseJson(await body(req, maxTurnPollBytes)));
          if (!poll.success) throw new HttpError(400, 'invalid-turn-inventory');
          return json(res, 200, await engine.pollTurns(instance, poll.data.owned));
        }
        if (path === `${workerPath}next`) {
          const raw = await body(req, 1024);
          const wantsCleanup = !!raw.length && (parseJson(raw) as { cleanup?: unknown } | null)?.cleanup === cleanupProtocol;
          const job = await engine.next(instance);
          const cleanup = !job && wantsCleanup ? { cleanup: await engine.nextCleanup(instance) } : {};
          // A null legacy offer is normally interpreted as a completed outcome.
          if (engine.legacyWorkerBlocked(instance)) throw new HttpError(409, 'turn-protocol-required');
          return json(res, 200, { job, ...cleanup });
        }
        const value = parseJson(await body(req, MAX_REPORT));
        const cleanup = cleanupReportSchema.safeParse(value);
        if (cleanup.success) {
          const { data } = cleanup;
          const status = data.kind === 'cleanup-claim'
            ? await engine.claimCleanup(instance, data.id, data.tree, negotiated)
            : engine.reportCleanup(instance, data.id, data.result);
          return json(res, 200, { status });
        }
        const report = reportSchema.safeParse(value);
        if (!report.success) throw new HttpError(400, 'invalid-report');
        const result = negotiated ? engine.reportTurn(instance, report.data) : engine.report(instance, report.data);
        return json(res, result === 'invalid' ? 409 : 200, { status: result });
      }
      throw new HttpError(404, 'not-found');
    })().catch((error: unknown) => {
      if (error instanceof HttpError) {
        if (error.status === 413) res.setHeader('connection', 'close');
        json(res, error.status, { error: error.code });
      } else {
        console.error('gateway request failed');
        json(res, 500, { error: 'internal-error' });
      }
    }).finally(() => { pending--; });
  });
  server.setTimeout(15_000, (socket) => socket.destroy());
  return server;
}
