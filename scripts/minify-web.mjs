import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: { 'web-dir': webDir } } = parseArgs({
  options: { 'web-dir': { type: 'string' } },
});
if (!webDir) {
  console.error('Usage: node scripts/minify-web.mjs --web-dir <disposable deployment web directory>');
  process.exit(1);
}

const { transform } = await import('esbuild');
const app = join(webDir, 'app.js');
const source = await readFile(app, 'utf8');
const { code } = await transform(source, {
  loader: 'js',
  sourcefile: 'app.js',
  minify: true,
  legalComments: 'inline',
  charset: 'utf8',
});
await writeFile(app, code);
