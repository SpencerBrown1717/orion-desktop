'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openStorage } = require('../desktop/storage.cjs');

test('writes replacement state and encrypted credentials as separate private files', {
  skip: process.platform === 'linux' ? 'This build only supports the macOS credential store.' : false,
}, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-storage-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const encrypted = Buffer.from('ciphertext');
  const store = openStorage(directory, {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => {
      assert.deepEqual(JSON.parse(text), { token: 'fixture' });
      return encrypted;
    },
    decryptStringAsync: async (bytes) => {
      assert.deepEqual(bytes, encrypted);
      return { result: '{"token":"fixture"}', shouldReEncrypt: false };
    },
  });

  assert.equal(store.load(), undefined);
  assert.equal(await store.getSecret(), null);
  store.save({ version: 1, mode: 'demo' });
  store.save({ version: 1, mode: 'connected' });
  await store.setSecret({ token: 'fixture' });
  assert.deepEqual(store.load(), { version: 1, mode: 'connected' });
  assert.deepEqual(await store.getSecret(), { token: 'fixture' });

  const files = fs.readdirSync(directory).sort();
  assert.deepEqual(files, ['workflow.json', 'workspace.credential']);
  for (const filename of files) assert.equal(fs.statSync(path.join(directory, filename)).mode & 0o077, 0);
  assert.deepEqual(fs.readFileSync(path.join(directory, 'workspace.credential')), encrypted);

  await store.deleteSecret();
  assert.equal(await store.getSecret(), null);
  assert.deepEqual(fs.readdirSync(directory), ['workflow.json']);
});
