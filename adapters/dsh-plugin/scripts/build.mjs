import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADO_GIT_SOURCE, buildDshPluginBundle, listDshSharedModules } from './build-release.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sharedDir = path.resolve(root, '..', 'shared');
const srcDir = path.join(root, 'src');
const libDir = path.join(root, 'lib');
const requiredSharedFiles = ['azureAuth.mjs', 'azureProcess.mjs', 'githubAuth.mjs', 'hostPreflight.mjs', 'toolchains.mjs'];

for (const file of requiredSharedFiles) {
  if (!fs.statSync(path.join(sharedDir, file)).isFile()) throw new Error(`Missing shared runtime: ${file}`);
}

fs.rmSync(libDir, { recursive: true, force: true });
fs.mkdirSync(libDir, { recursive: true });

const repoRoot = path.resolve(root, '..', '..');
fs.copyFileSync(path.join(repoRoot, ADO_GIT_SOURCE), path.join(libDir, 'adoGit.cjs'));
for (const file of listDshSharedModules(sharedDir)) {
  const dest = path.join(libDir, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (file === 'gitRepo.mjs') {
    const source = fs.readFileSync(path.join(sharedDir, file), 'utf8');
    fs.writeFileSync(dest, source.replace(`../../${ADO_GIT_SOURCE}`, './adoGit.cjs'));
  } else {
    fs.copyFileSync(path.join(sharedDir, file), dest);
  }
}

for (const file of fs.readdirSync(srcDir)) {
  if (!file.endsWith('.mjs')) continue;
  const srcPath = path.join(srcDir, file);
  const destName = file === 'index.mjs' ? 'index.js' : file;
  const content = fs.readFileSync(srcPath, 'utf8').replace(
    /(from\s+['"])\.\.\/\.\.\/shared\//g,
    '$1./',
  );
  fs.writeFileSync(path.join(libDir, destName), content, 'utf8');
}

const { sha256, uncompressedSha256 } = buildDshPluginBundle({ repoRoot });
fs.writeFileSync(path.join(libDir, 'baseline-bundle.json'), `${JSON.stringify({ sha256, uncompressedSha256 })}\n`);

console.log('[dsh-web-agent-hub] built lib/ cleanly.');
