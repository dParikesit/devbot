import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { parseManifestJson } from '@openchamber/sdk/schemas';

const manifest = await readFile('extension/package.json', 'utf8');
const parsed = parseManifestJson(manifest);
if (!parsed.ok) throw new Error(`Invalid OpenChamber manifest: ${parsed.code}: ${parsed.message}`);
if (parsed.manifest.contributes.service?.keepRunning !== true
  || parsed.manifest.contributes.panel?.entry !== 'panel/index.html'
  || parsed.manifest.contributes.sessionControl?.content !== true
  || parsed.manifest.contributes.sessionEvents?.content !== true) {
  throw new Error('OpenChamber parser did not retain required Devbot capabilities');
}
await mkdir('dist/extension', { recursive: true });
await Promise.all([
  build({
    entryPoints: ['src/worker/main.ts'], outfile: 'dist/extension/service/main.js',
    platform: 'node', target: 'node22', format: 'esm', bundle: true, minify: true, logLevel: 'info',
  }),
  build({
    entryPoints: ['src/panel/main.ts'], outfile: 'dist/extension/panel/main.js',
    platform: 'browser', target: 'es2022', format: 'iife', bundle: true, minify: true, logLevel: 'info',
  }),
]);
await copyFile('extension/package.json', 'dist/extension/package.json');
await copyFile('extension/panel/index.html', 'dist/extension/panel/index.html');
console.log('OpenChamber 2.8.1 SDK accepted the manifest. Install dist/extension from Settings → Extensions.');
