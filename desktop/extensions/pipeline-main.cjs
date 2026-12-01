'use strict';

const { constants } = require('node:fs');
const { open, writeFile, rename, unlink } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { createOperations } = require('./operations.cjs');

const MAX_CSV_BYTES = 512 * 1024;

function publicError(message) {
  const error = new Error(message);
  error.publicMessage = message;
  return error;
}

function reportValidation(action) {
  return (payload) => {
    try {
      return action(payload);
    } catch (error) {
      // The engine's validation errors contain no source data or private paths.
      if (error instanceof Error && !error.code) throw publicError(error.message);
      throw error;
    }
  };
}

async function readPipelineFile(filename) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CSV_BYTES) {
      throw publicError('Choose a regular CSV file up to 512 KiB.');
    }
    const data = Buffer.alloc(MAX_CSV_BYTES + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_CSV_BYTES) throw publicError('Choose a CSV file up to 512 KiB.');
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, offset));
    } catch {
      throw publicError('The pipeline CSV must use UTF-8 encoding.');
    }
  } finally {
    await handle.close();
  }
}

async function exportReceipt(filename, receipt) {
  const temporary = path.join(path.dirname(filename), '.orion-receipt-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function createPipelineExtension({ dataDir, getWindow, dialog }) {
  const operations = createOperations(dataDir, { allowSample: false });
  return {
    tick: operations.tick,
    handlers: {
      pipelineSnapshot: operations.snapshot,
      async pipelineImport() {
        const selection = await dialog.showOpenDialog(getWindow(), {
          title: 'Import pipeline CSV',
          properties: ['openFile'],
          filters: [{ name: 'Pipeline CSV', extensions: ['csv'] }],
        });
        if (selection.canceled) return null;
        const [filename] = selection.filePaths;
        const csv = await readPipelineFile(filename);
        return reportValidation(() => operations.importCsv(csv, { name: path.basename(filename) }))();
      },
      pipelineConfigure: reportValidation(operations.configure),
      pipelineRun: reportValidation(operations.requestRun),
      pipelineApprove: reportValidation(operations.approveRun),
      pipelineReject: reportValidation(operations.rejectRun),
      async pipelineExport(id) {
        const receipt = operations.snapshot().runs.find(run => run.id === id && run.status === 'completed');
        if (!receipt) throw publicError('Choose a completed pipeline review receipt.');
        const choice = await dialog.showSaveDialog(getWindow(), {
          title: 'Export pipeline review receipt',
          defaultPath: 'orion-pipeline-review.json',
          filters: [{ name: 'Review receipt', extensions: ['json'] }],
        });
        if (choice.canceled) return false;
        await exportReceipt(choice.filePath, receipt);
        return true;
      },
    },
    errors: {
      pipelineSnapshot: 'The local pipeline could not be read.',
      pipelineImport: 'The selected pipeline could not be imported.',
      pipelineConfigure: 'The local pipeline settings could not be saved.',
      pipelineRun: 'The pipeline review could not be run.',
      pipelineApprove: 'This pipeline review could not be approved.',
      pipelineReject: 'This pipeline review could not be dismissed.',
      pipelineExport: 'This pipeline review receipt could not be exported.',
    },
  };
}

module.exports = { createPipelineExtension };
