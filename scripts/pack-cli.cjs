'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-cli-'));
const dest = path.join(stage, 'orion-ai');
const files = [
  'bin/orion',
  'cli/main.cjs',
  'cli/interns.cjs',
  'desktop/workflow.cjs',
  'desktop/orion.cjs',
  'scripts/install-cli.sh',
];

for (const rel of files) {
  const from = path.join(root, rel);
  const to = path.join(dest, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}
fs.copyFileSync(path.join(root, 'scripts/install-cli.sh'), path.join(dest, 'install.sh'));
fs.chmodSync(path.join(dest, 'bin/orion'), 0o755);
fs.chmodSync(path.join(dest, 'install.sh'), 0o755);
fs.chmodSync(path.join(dest, 'scripts/install-cli.sh'), 0o755);

const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, 'orion-cli.tar.gz');
const packed = spawnSync('tar', ['-czf', out, '-C', stage, 'orion-ai'], { stdio: 'inherit' });
fs.rmSync(stage, { recursive: true, force: true });
if (packed.status !== 0) process.exit(packed.status || 1);
process.stdout.write(`${out}\n`);
