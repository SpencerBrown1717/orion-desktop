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

function openStorage(directory, safeStorage, { platform = process.platform } = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const statePath = path.join(directory, 'workflow.json');
  const secretPath = path.join(directory, 'workspace.credential');

  function unavailable() {
    const error = new Error('The OS credential store is unavailable.');
    error.publicMessage = platform === 'linux'
      ? 'Unlock your Linux keyring or secret service before connecting to Orion.'
      : 'Unlock your system credential store before connecting to Orion.';
    return error;
  }

  function requireNativeCiphertext(bytes) {
    if (platform !== 'linux') return;
    // Chromium in Electron 45 prefixes Secret Service/KWallet and Portal
    // records with v11 and v12. Its known-key POSIX fallback uses v10.
    const provider = Buffer.isBuffer(bytes) && bytes.length > 3 && bytes.toString('ascii', 0, 3);
    if (provider !== 'v11' && provider !== 'v12') throw unavailable();
  }

  async function encryptSecret(text) {
    const encrypted = await safeStorage.encryptStringAsync(text);
    requireNativeCiphertext(encrypted);
    return encrypted;
  }

  async function requireEncryption() {
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw unavailable();
    if (platform === 'linux') {
      // The async availability API can report true with only the POSIX
      // fallback. Check the actual provider before opening OAuth consent.
      try {
        await encryptSecret('Orion credential storage check');
      } catch {
        throw unavailable();
      }
    }
  }

  async function setSecret(secret) {
    await requireEncryption();
    const encrypted = await encryptSecret(JSON.stringify(secret));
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
      requireNativeCiphertext(bytes);
      await requireEncryption();
      const decoded = await safeStorage.decryptStringAsync(bytes);
      const secret = JSON.parse(decoded.result);
      if (decoded.shouldReEncrypt) {
        // The read may have overlapped with a refresh. Its saved credential takes precedence.
        const replacement = await encryptSecret(decoded.result);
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

module.exports = { openStorage, replaceFile };
