'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFirmFiles } = require('../desktop/extensions/firm-files.cjs');

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-firm-files-'));
  t.after(() => fs.rmSync(parent, { force: true, recursive: true }));
  const directory = path.join(parent, 'library');
  const source = path.join(parent, 'Operations.csv');
  const destination = path.join(parent, 'export.csv');
  const csv = Buffer.from('\ufeffcustomer,note\r\nKatmai,"Résumé, revised"\r\n');
  fs.writeFileSync(source, csv);
  let openChoice = async () => ({ canceled: false, filePaths: [source] });
  let saveChoice = async () => ({ canceled: false, filePath: destination });
  const dialog = {
    showOpenDialog: (...args) => openChoice(...args),
    showSaveDialog: (...args) => saveChoice(...args),
  };
  function start(options) {
    return createFirmFiles({ directory, dialog, getWindow: () => null, ...options }).handlers;
  }
  return {
    parent, directory, source, destination, csv, start,
    chooseOpen(value) { openChoice = value; },
    chooseSave(value) { saveChoice = value; },
  };
}

test('creates private firm folders, imports exact CSV bytes and restores active selection', async (t) => {
  const { start, directory, destination, csv } = fixture(t);
  const service = start();
  assert.deepEqual(service.firmFilesState(), { firms: [], activeFirmId: null, files: [] });
  const katmai = service.firmFilesCreate(' Katmai ').activeFirmId;
  const { files: [imported] } = await service.firmFilesAdd(katmai);
  assert.equal(imported.name, 'Operations.csv');
  assert.equal(imported.bytes, csv.length);
  assert.ok(Number.isFinite(Date.parse(imported.importedAt)));
  const folder = path.join(directory, katmai);
  assert.deepEqual(fs.readFileSync(path.join(folder, imported.id + '.csv')), csv);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(folder, imported.id + '.csv')).mode & 0o777, 0o600);
  }

  const boxbox = service.firmFilesCreate('BoxBox');
  assert.deepEqual(boxbox.files, []);
  assert.equal(boxbox.firms[0].fileCount, 1);
  assert.deepEqual(start().firmFilesState(), boxbox);
  const reopened = start();
  assert.deepEqual(reopened.firmFilesSelect(katmai).files, [imported]);
  assert.deepEqual(start().firmFilesState().files, [imported]);
  assert.equal(await reopened.firmFilesExport({ firmId: katmai, fileId: imported.id }), true);
  assert.deepEqual(fs.readFileSync(destination), csv);
});

test('rejects another firm’s file id and paths into the library before accessing it', async (t) => {
  const { start, directory, chooseOpen, chooseSave } = fixture(t);
  const service = start();
  const katmai = service.firmFilesCreate('Katmai').activeFirmId;
  const { files: [csv] } = await service.firmFilesAdd(katmai);
  const boxbox = service.firmFilesCreate('BoxBox').activeFirmId;

  await assert.rejects(service.firmFilesAdd(katmai), /selected firm changed/);
  await assert.rejects(service.firmFilesExport({ firmId: katmai, fileId: csv.id }), /selected firm changed/);
  await assert.rejects(service.firmFilesExport({ firmId: boxbox, fileId: csv.id }), /belonging to the active firm/);
  await assert.rejects(service.firmFilesExport({ firmId: boxbox, fileId: '../' + csv.id }), /belonging to the active firm/);
  assert.throws(() => service.firmFilesSelect('../' + katmai), /Choose a firm/);
  assert.deepEqual(service.firmFilesState().files, []);

  const managed = path.join(directory, katmai, csv.id + '.csv');
  chooseOpen(async () => ({ canceled: false, filePaths: [managed] }));
  await assert.rejects(service.firmFilesAdd(boxbox), /outside the firm file library/);
  service.firmFilesSelect(katmai);
  chooseSave(async () => ({ canceled: false, filePath: managed }));
  await assert.rejects(service.firmFilesExport({ firmId: katmai, fileId: csv.id }), /outside the firm file library/);
});

test('rechecks selection after native file dialogs, even when a firm is restored', async (t) => {
  const { start, source, destination, chooseOpen, chooseSave } = fixture(t);
  const service = start();
  const first = service.firmFilesCreate('First').activeFirmId;
  const { files: [csv] } = await service.firmFilesAdd(first);
  const second = service.firmFilesCreate('Second').activeFirmId;
  let choose;
  chooseOpen(() => new Promise((resolve) => { choose = resolve; }));
  const importing = service.firmFilesAdd(second);
  service.firmFilesSelect(first);
  service.firmFilesSelect(second);
  choose({ canceled: false, filePaths: [source] });
  await assert.rejects(importing, /selected firm changed/);
  assert.deepEqual(service.firmFilesState().files, []);

  service.firmFilesSelect(first);
  chooseSave(() => new Promise((resolve) => { choose = resolve; }));
  const exporting = service.firmFilesExport({ firmId: first, fileId: csv.id });
  service.firmFilesSelect(second);
  choose({ canceled: false, filePath: destination });
  await assert.rejects(exporting, /selected firm changed/);
  assert.equal(fs.existsSync(destination), false);
});

test('rejects malformed, non-CSV and oversized files without recording them', async (t) => {
  const { start, parent, source, chooseOpen } = fixture(t);
  const service = start();
  const firm = service.firmFilesCreate('Katmai').activeFirmId;
  assert.throws(() => service.firmFilesCreate('\0Bad'), /printable/);
  assert.throws(() => service.firmFilesCreate('katmai'), /already exists/);
  for (const example of [
    { data: Buffer.from([0xc0, 0xff]), error: /UTF-8/ },
    { data: 'a,b,\0c', error: /nonempty CSV text file/ },
    { data: '    \n', error: /nonempty CSV text file/ },
    { data: Buffer.alloc(2 * 1024 * 1024 + 1), error: /up to 2 MiB/ },
  ]) {
    fs.writeFileSync(source, example.data);
    await assert.rejects(service.firmFilesAdd(firm), example.error);
  }
  const malformed = path.join(parent, 'records.txt');
  fs.writeFileSync(malformed, 'a,b');
  chooseOpen(async () => ({ canceled: false, filePaths: [malformed] }));
  await assert.rejects(service.firmFilesAdd(firm), /with a .csv extension/);
  chooseOpen(async () => ({ canceled: true, filePaths: [] }));
  assert.deepEqual((await service.firmFilesAdd(firm)).files, []);
  assert.deepEqual(start().firmFilesState().files, []);
});

test('preserves a corrupt index and keeps verification dialogs disabled', async (t) => {
  const { start, directory } = fixture(t);
  const service = start({ smoke: true });
  const active = service.firmFilesCreate('Test').activeFirmId;
  await assert.rejects(service.firmFilesAdd(active), /disabled in verification mode/);
  const indexPath = path.join(directory, 'firms.json');
  fs.writeFileSync(indexPath, '{"version":1,"firms":[],"activeFirmId":"../"}');
  const broken = start();
  assert.throws(broken.firmFilesState, /index could not be read/);
  assert.throws(() => broken.firmFilesCreate('Other'), /index could not be read/);
  assert.match(fs.readFileSync(indexPath, 'utf8'), /\.\.\//);
});
