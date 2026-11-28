import { createServer } from 'node:http';
import { z } from 'zod';
import { MAX_REPORT, MAX_WEBHOOK, HttpError, body, cleanupReport, json, nonce, parseJson, reportSchema, sameSecret } from '../common.ts';
import type { Engine } from './engine.ts';
import { takeEvent, verifyWebhook } from './webhook.ts';

const cleanupCheck = z.strictObject({ kind: z.literal('cleanup-check'), id: nonce });
const cleanupPoll = z.strictObject({ cleanup: z.literal(1) });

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
        const intake = takeEvent(event, parseJson(raw), engine.config, delivery);
        const result = engine.store.accept(delivery, intake, Date.now());
        if (result === 'full') throw new HttpError(503, 'inbox-full');
        return json(res, 202, { status: intake ? result : 'ignored' });
      }
      if (req.method === 'POST' && (path === '/worker/v1/config' || path === '/worker/v1/next' || path === '/worker/v1/report')) {
        const id = req.headers['x-devbot-instance'];
        const identity = typeof id === 'string' && engine.config.instances.get(id);
        if (!identity || !sameSecret(req.headers.authorization, `Bearer ${identity.token}`)) throw new HttpError(401, 'worker-unauthorized');
        if (path === '/worker/v1/config') {
          await body(req, 1024);
          return json(res, 200, identity.snapshot);
        }
        if (req.headers['x-devbot-config'] !== identity.snapshot.revision) throw new HttpError(409, 'stale-config');
        if (path === '/worker/v1/next') {
          const raw = await body(req, 1024);
          const capable = raw.length > 0 && cleanupPoll.safeParse(parseJson(raw)).success;
          const job = await engine.next(identity.snapshot.instance);
          const cleanup = capable && !job && await engine.nextCleanup(identity.snapshot.instance);
          return json(res, 200, { job, ...(cleanup ? { cleanup } : {}) });
        }
        const payload = parseJson(await body(req, MAX_REPORT));
        const check = cleanupCheck.safeParse(payload);
        if (check.success) return json(res, 200, { current: await engine.confirmCleanup(identity.snapshot.instance, check.data.id) });
        const ack = cleanupReport.safeParse(payload);
        if (ack.success) return json(res, 200, { status: engine.reportCleanup(identity.snapshot.instance, ack.data.id, ack.data.result) });
        const report = reportSchema.safeParse(payload);
        if (!report.success) throw new HttpError(400, 'invalid-report');
        const result = engine.report(identity.snapshot.instance, report.data);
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
