'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function readOptional(filename) {
  try {
    return fs.readFileSync(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function replaceFile(filename, bytes) {
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function openStorage(directory, safeStorage) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const statePath = path.join(directory, 'workflow.json');
  const secretPath = path.join(directory, 'workspace.credential');

  async function requireEncryption() {
    if (process.platform === 'linux' || !await safeStorage.isAsyncEncryptionAvailable()) {
      const error = new Error('The OS credential store is unavailable.');
      error.publicMessage = 'Unlock your system credential store before connecting to Orion.';
      throw error;
    }
  }

  async function setSecret(secret) {
    await requireEncryption();
    const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(secret));
    replaceFile(secretPath, encrypted);
  }

  return {
    requireEncryption,
    load() {
      const bytes = readOptional(statePath);
      return bytes === null ? undefined : JSON.parse(bytes.toString('utf8'));
    },
    save(state) {
      replaceFile(statePath, JSON.stringify(state));
    },
    async getSecret() {
      const bytes = readOptional(secretPath);
      if (bytes === null) return null;
      await requireEncryption();
      const decoded = await safeStorage.decryptStringAsync(bytes);
      const secret = JSON.parse(decoded.result);
      if (decoded.shouldReEncrypt) {
        // The read may have overlapped with a refresh. Its saved credential takes precedence.
        const replacement = await safeStorage.encryptStringAsync(decoded.result);
        if (readOptional(secretPath)?.equals(bytes)) replaceFile(secretPath, replacement);
      }
      return secret;
    },
    setSecret,
    async deleteSecret() {
      fs.rmSync(secretPath, { force: true });
    },
  };
}

module.exports = { openStorage };
