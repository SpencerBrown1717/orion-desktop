'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openStorage } = require('../desktop/storage.cjs');

test('writes replacement state and encrypted credentials as separate private files', async (t) => {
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
  }, { platform: 'darwin' });

  assert.equal(store.load(), undefined);
  assert.equal(await store.getSecret(), null);
  store.save({ version: 1, mode: 'demo' });
  store.save({ version: 1, mode: 'connected' });
  await store.setSecret({ token: 'fixture' });
  assert.deepEqual(store.load(), { version: 1, mode: 'connected' });
  assert.deepEqual(await store.getSecret(), { token: 'fixture' });

  const files = fs.readdirSync(directory).sort();
  assert.deepEqual(files, ['workflow.json', 'workspace.credential']);
  if (process.platform !== 'win32') {
    for (const filename of files) assert.equal(fs.statSync(path.join(directory, filename)).mode & 0o077, 0);
  }
  assert.deepEqual(fs.readFileSync(path.join(directory, 'workspace.credential')), encrypted);

  await store.deleteSecret();
  assert.equal(await store.getSecret(), null);
  assert.deepEqual(fs.readdirSync(directory), ['workflow.json']);
});

test('Linux stores credentials only with an OS-backed provider', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-linux-storage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'workspace.credential');
  let provider = 'v11';
  let rotate = false;
  let fallbackAfterProbe = false;
  const store = openStorage(directory, {
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(text) {
      const key = fallbackAfterProbe && text.startsWith('{') ? 'v10' : provider;
      return Buffer.from(key + 'ciphertext');
    },
    async decryptStringAsync(bytes) {
      assert.match(bytes.toString(), /^v1[12]ciphertext$/);
      return { result: '{"accessToken":"fixture"}', shouldReEncrypt: rotate };
    },
  }, { platform: 'linux' });

  await store.setSecret({ accessToken: 'fixture' });
  assert.equal(fs.readFileSync(filename, 'utf8'), 'v11ciphertext');
  assert.deepEqual(await store.getSecret(), { accessToken: 'fixture' });

  provider = 'v12';
  rotate = true;
  assert.deepEqual(await store.getSecret(), { accessToken: 'fixture' });
  assert.equal(fs.readFileSync(filename, 'utf8'), 'v12ciphertext');

  fallbackAfterProbe = true;
  await assert.rejects(store.setSecret({ accessToken: 'new' }), /credential store/);
  await assert.rejects(store.getSecret(), /credential store/);
  assert.equal(fs.readFileSync(filename, 'utf8'), 'v12ciphertext');

  fs.writeFileSync(filename, 'v10fallback');
  await assert.rejects(store.getSecret(), /credential store/);
  assert.equal(fs.readFileSync(filename, 'utf8'), 'v10fallback');
});

test('Linux rejects the async fallback before initiating sign-in', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-fallback-storage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  for (const encryption of [async () => Buffer.from('v10fallback'), async () => Buffer.from('unknown')]) {
    const store = openStorage(directory, {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: encryption,
    }, { platform: 'linux' });
    await assert.rejects(store.requireEncryption(), { publicMessage: /Unlock your Linux keyring/ });
    await assert.rejects(store.setSecret({ accessToken: 'fixture' }), /credential store/);
    assert.deepEqual(fs.readdirSync(directory), []);
  }
});
