import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { parseManifestJson } from '@openchamber/sdk/schemas';

const args = process.argv.slice(2);
const approvals = args.length === 1 && args[0] === '--github-approvals';
if (args.length && !approvals) throw new Error('Usage: node scripts/build-extension.mjs [--github-approvals]');
const output = approvals ? 'dist/extension-github-approvals' : 'dist/extension';
let manifest = await readFile('extension/package.json', 'utf8');
if (approvals) {
  // Same guest identity and data directory; this is a replacement artifact, not a second worker.
  const variant = JSON.parse(manifest);
  variant.openchamber.contributes.sessionControl.answers = true;
  variant.openchamber.contributes.sessionEvents.events.push('turn-finished');
  manifest = `${JSON.stringify(variant, null, 2)}\n`;
}
const parsed = parseManifestJson(manifest);
if (!parsed.ok) throw new Error(`Invalid OpenChamber manifest: ${parsed.code}: ${parsed.message}`);
if (parsed.manifest.contributes.service?.keepRunning !== true
  || parsed.manifest.contributes.panel?.entry !== 'panel/index.html'
  || parsed.manifest.contributes.sessionControl?.content !== true
  || parsed.manifest.contributes.sessionEvents?.content !== true
  || (parsed.manifest.contributes.sessionControl?.answers === true) !== approvals
  || (parsed.manifest.contributes.sessionEvents?.events.includes('turn-finished') === true) !== approvals) {
  throw new Error('OpenChamber parser did not retain required Devbot capabilities');
}
await mkdir(output, { recursive: true });
await Promise.all([
  build({
    entryPoints: ['src/worker/main.ts'], outfile: `${output}/service/main.js`,
    define: { __DEVBOT_APPROVAL_BUILD__: String(approvals) },
    platform: 'node', target: 'node22', format: 'esm', bundle: true, minify: true, logLevel: 'info',
  }),
  build({
    entryPoints: ['src/panel/main.ts'], outfile: `${output}/panel/main.js`,
    platform: 'browser', target: 'es2022', format: 'iife', bundle: true, minify: true, logLevel: 'info',
  }),
]);
await writeFile(`${output}/package.json`, manifest);
await copyFile('extension/panel/index.html', `${output}/panel/index.html`);
console.log(`OpenChamber 2.8.1 SDK accepted the manifest. Extension built in ${output}.`);
