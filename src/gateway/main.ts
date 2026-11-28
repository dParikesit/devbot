import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gatewayConfigSchema } from './config.ts';
import { Engine } from './engine.ts';
import { GitHubApp } from './github.ts';
import { gatewayServer } from './http.ts';
import { Store } from './store.ts';

const env = process.env;
function secret(name: string): string {
  const file = env[`${name}_FILE`];
  const value = file ? readFileSync(file, 'utf8').trim() : env[name]?.trim();
  if (!value) throw new Error('missing configuration');
  return value;
}
try {
  if (!env.DEVBOT_GATEWAY_CONFIG || !env.DEVBOT_DB) throw new Error('missing config paths');
  const config = gatewayConfigSchema.parse(JSON.parse(readFileSync(env.DEVBOT_GATEWAY_CONFIG, 'utf8')));
  const workerSecret = secret('DEVBOT_WORKER_TOKEN');
  const webhookSecret = secret('DEVBOT_WEBHOOK_SECRET');
  const key = createPrivateKey(secret('DEVBOT_GITHUB_PRIVATE_KEY'));
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(workerSecret) || webhookSecret.length < 24
    || workerSecret === webhookSecret || key.asymmetricKeyType !== 'rsa') {
    throw new Error('invalid key configuration');
  }
  const port = Number(env.PORT ?? 8080);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error('bad port');
  process.umask(0o077);
  const store = new Store(env.DEVBOT_DB);
  const gh = new GitHubApp(config.appId, key, config.botLogin);
  const engine = new Engine(store, config, gh);
  const server = gatewayServer(engine, webhookSecret, workerSecret);
  server.listen(port, env.HOST ?? '127.0.0.1', () => console.info('gateway listening'));
  server.on('error', () => { console.error('gateway listener failed'); process.exitCode = 1; clearInterval(timer); });
  const timer = setInterval(() => { void engine.tick().catch(() => console.error('gateway tick failed')); }, 1_000);
  const stop = () => {
    clearInterval(timer);
    server.close(() => { process.exit(0); });
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch {
  console.error('gateway startup failed; check configuration, secret files and database permissions');
  process.exitCode = 1;
}
