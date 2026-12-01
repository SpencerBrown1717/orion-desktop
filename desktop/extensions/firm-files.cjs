'use strict';

const fs = require('node:fs');
const { open } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { replaceFile } = require('../storage.cjs');

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FIRM_FILES = 64;
const MAX_FIRMS = 32;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const INVALID_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const decoder = new TextDecoder('utf-8', { fatal: true });

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function isDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isFirmName(name) {
  return typeof name === 'string' && name === name.trim() && name.length > 0 &&
    name.length <= 100 && !CONTROL.test(name);
}

function isCsvName(name) {
  return typeof name === 'string' && name.length <= 255 && !CONTROL.test(name) &&
    name === path.basename(name) && !name.includes('\\') && path.extname(name).toLowerCase() === '.csv';
}

function isId(value) {
  return typeof value === 'string' && UUID.test(value);
}

function readIndex(filename) {
  let contents;
  try {
    contents = fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, activeFirmId: null, firms: [] };
  }

  const index = JSON.parse(contents);
  if (index?.version !== 1 || !Array.isArray(index.firms) || index.firms.length > MAX_FIRMS) {
    throw new Error('Invalid firm index.');
  }
  const firmIds = new Set();
  const fileIds = new Set();
  for (const firm of index.firms) {
    if (!isId(firm?.id) || firmIds.has(firm.id) || !isFirmName(firm.name) || !isDate(firm.createdAt) ||
        !Array.isArray(firm.files) || firm.files.length > MAX_FIRM_FILES) {
      throw new Error('Invalid firm.');
    }
    firmIds.add(firm.id);
    for (const item of firm.files) {
      if (!isId(item?.id) || fileIds.has(item.id) || !isCsvName(item.name) || !isDate(item.importedAt) ||
          !Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > MAX_FILE_BYTES) {
        throw new Error('Invalid firm file.');
      }
      fileIds.add(item.id);
    }
  }
  if ((firmIds.size && !firmIds.has(index.activeFirmId)) || (!firmIds.size && index.activeFirmId !== null)) {
    throw new Error('Invalid active firm.');
  }
  return index;
}

async function readCsv(filename, managed = false) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK |
    (managed ? fs.constants.O_NOFOLLOW ?? 0 : 0);
  const handle = await open(filename, flags);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) {
      throw publicError('Choose a regular CSV file up to 2 MiB.');
    }
    const buffer = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_FILE_BYTES) throw publicError('Choose a CSV file up to 2 MiB.');
    const bytes = buffer.subarray(0, length);
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw publicError('The CSV must use UTF-8 encoding.');
    }
    if (!text.trim() || INVALID_TEXT.test(text)) throw publicError('Choose a nonempty CSV text file.');
    return bytes;
  } finally {
    await handle.close();
  }
}

function createFirmFiles({ directory, dialog, getWindow, smoke = false, now = () => new Date() }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(directory);
  const indexPath = path.join(root, 'firms.json');
  let state;
  try {
    state = readIndex(indexPath);
  } catch {
    // Keep corrupt data available for recovery without making desktop startup fail.
  }
  let selection = 0;
  let chooserOpen = false;

  function ensureReady() {
    if (!state) throw publicError('The saved firm file index could not be read.');
  }

  function commit(value) {
    replaceFile(indexPath, JSON.stringify(value));
    state = value;
  }

  function snapshot() {
    ensureReady();
    const { firms, activeFirmId } = state;
    const active = firms.find(({ id }) => id === activeFirmId);
    return {
      firms: firms.map(({ id, name, createdAt, files }) => ({ id, name, createdAt, fileCount: files.length })),
      activeFirmId,
      files: active?.files.map(({ id, name, bytes, importedAt }) => ({ id, name, bytes, importedAt })) ?? [],
    };
  }

  function getFirm(id) {
    ensureReady();
    const firm = isId(id) && state.firms.find((candidate) => id === candidate.id);
    if (!firm) throw publicError('Choose a firm in this library.');
    return firm;
  }

  function requireActive(id, expected = selection) {
    ensureReady();
    if (!isId(id) || state.activeFirmId !== id || selection !== expected) {
      throw publicError('The selected firm changed. Run this action again from the active firm.');
    }
    return getFirm(id);
  }

  function firmDirectory(id) {
    const folder = path.join(root, id);
    if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder) {
      throw publicError('The firm’s local storage folder is unavailable.');
    }
    return folder;
  }

  function externalPath(filename, message) {
    const resolved = fs.realpathSync(filename);
    const relative = path.relative(root, resolved);
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      throw publicError(message);
    }
    return resolved;
  }

  function create(name) {
    ensureReady();
    const value = typeof name === 'string' ? name.trim() : '';
    if (!isFirmName(value)) throw publicError('Enter a firm name of 1 to 100 printable characters.');
    if (state.firms.length >= MAX_FIRMS) throw publicError('The local library supports up to 32 firms.');
    if (state.firms.some((firm) => firm.name.toLowerCase() === value.toLowerCase())) {
      throw publicError('A firm with that name already exists.');
    }
    const firm = { id: randomUUID(), name: value, createdAt: now().toISOString(), files: [] };
    const folder = path.join(root, firm.id);
    fs.mkdirSync(folder, { mode: 0o700 });
    try {
      commit({ ...state, activeFirmId: firm.id, firms: [...state.firms, firm] });
    } catch (error) {
      try { fs.rmdirSync(folder); } catch {}
      throw error;
    }
    selection++;
    return snapshot();
  }

  function select(id) {
    getFirm(id);
    if (state.activeFirmId !== id) {
      commit({ ...state, activeFirmId: id });
      selection++;
    }
    return snapshot();
  }

  async function useChooser(action) {
    if (smoke) throw publicError('File selection is disabled in verification mode.');
    if (chooserOpen) throw publicError('Finish the current file selection first.');
    chooserOpen = true;
    try {
      return await action();
    } finally {
      chooserOpen = false;
    }
  }

  async function add(id) {
    const expected = selection;
    const firm = requireActive(id, expected);
    if (firm.files.length >= MAX_FIRM_FILES) throw publicError('This firm already has 64 CSV files.');
    return useChooser(async () => {
      const choice = await dialog.showOpenDialog(getWindow(), {
        title: 'Add CSV to ' + firm.name,
        properties: ['openFile'],
        filters: [{ name: 'CSV files', extensions: ['csv'] }],
      });
      const source = choice.filePaths?.[0];
      if (choice.canceled || !source) return snapshot();
      requireActive(id, expected);
      const name = path.basename(source);
      if (!isCsvName(name)) throw publicError('Choose a file with a .csv extension.');
      const filename = externalPath(source, 'Choose a CSV from outside the firm file library.');
      const bytes = await readCsv(filename);
      const active = requireActive(id, expected);
      const item = { id: randomUUID(), name, bytes: bytes.length, importedAt: now().toISOString() };
      const stored = path.join(firmDirectory(id), item.id + '.csv');
      replaceFile(stored, bytes);
      try {
        const firms = state.firms.map((candidate) => candidate.id === id
          ? { ...active, files: [item, ...active.files] } : candidate);
        commit({ ...state, firms });
      } catch (error) {
        try { fs.rmSync(stored, { force: true }); } catch {}
        throw error;
      }
      return snapshot();
    });
  }

  async function exportCsv(input) {
    const id = input?.firmId;
    const expected = selection;
    const firm = requireActive(id, expected);
    const item = isId(input?.fileId) && firm.files.find((candidate) => candidate.id === input.fileId);
    if (!item) throw publicError('Choose a CSV belonging to the active firm.');
    return useChooser(async () => {
      const choice = await dialog.showSaveDialog(getWindow(), {
        title: 'Export CSV from ' + firm.name,
        defaultPath: item.name,
        filters: [{ name: 'CSV files', extensions: ['csv'] }],
      });
      if (choice.canceled || !choice.filePath) return false;
      requireActive(id, expected);
      const folder = externalPath(path.dirname(choice.filePath), 'Choose an export destination outside the firm file library.');
      const target = path.basename(choice.filePath);
      if (!isCsvName(target)) throw publicError('Save the export with a .csv extension.');
      const bytes = await readCsv(path.join(firmDirectory(id), item.id + '.csv'), true);
      requireActive(id, expected);
      replaceFile(path.join(folder, target), bytes);
      return true;
    });
  }

  return {
    handlers: {
      firmFilesState: snapshot,
      firmFilesCreate: create,
      firmFilesSelect: select,
      firmFilesAdd: add,
      firmFilesExport: exportCsv,
    },
    errors: {
      firmFilesState: 'The firm file library could not be loaded.',
      firmFilesCreate: 'The firm could not be created.',
      firmFilesSelect: 'The active firm could not be changed.',
      firmFilesAdd: 'The selected CSV could not be added.',
      firmFilesExport: 'The selected CSV could not be exported.',
    },
  };
}

module.exports = { createFirmFiles };
