'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFile, listPackage } = require('@electron/asar');

const output = 'dist';
const bundles = fs.readdirSync(output, { recursive: true })
  .filter(name => path.basename(name) === 'app.asar');
assert.equal(bundles.length, 1, 'Expected one packaged application');

const desktopFiles = fs.readdirSync('desktop', { recursive: true })
  .map(name => 'desktop/' + name.replaceAll('\\', '/'))
  .filter(name => fs.statSync(name).isFile());
const images = new Set(['desktop/assets/icon-512.png', 'desktop/assets/orion-mark.png']);
for (const file of desktopFiles) {
  assert.ok(/\.(cjs|js|css|html)$/.test(file) || images.has(file), 'Unexpected desktop source file: ' + file);
}

const archive = path.join(output, bundles[0]);
const payload = listPackage(archive).map(name => name.replaceAll('\\', '/').replace(/^\//, ''));
const expected = new Set([...desktopFiles, 'package.json']);
for (const file of payload) {
  assert.ok(expected.has(file) || desktopFiles.some(source => source.startsWith(file + '/')),
    'Unexpected packaged path: ' + file);
}
for (const file of desktopFiles) {
  assert.ok(extractFile(archive, file.split('/').join(path.sep)).equals(fs.readFileSync(file)), 'Packaged source differs: ' + file);
}
const metadata = JSON.parse(extractFile(archive, 'package.json'));
assert.equal(metadata.name, 'orion-ai-desktop');
assert.equal(metadata.version, require('../package.json').version);
console.log('Verified clean application bundle with ' + desktopFiles.length + ' source/asset files.');
