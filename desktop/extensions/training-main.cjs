'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { demoDataset, inspectDataset, predictWam } = require('./training.cjs');

const MAX_BYTES = 2 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function readText(filename, limit) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw publicError('Choose a regular file.');
    if (stat.size > limit) throw publicError('Choose a file no larger than 2 MiB.');
    const bytes = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw publicError('Choose a file no larger than 2 MiB.');
    try {
      return decoder.decode(bytes.subarray(0, length));
    } catch {
      throw publicError('Choose a file encoded as UTF-8.');
    }
  } finally {
    fs.closeSync(fd);
  }
}

function saveJson(filename, value) {
  const temporary = path.join(path.dirname(filename), '.' + randomUUID() + '.tmp');
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readCheckpoint(filename) {
  const model = JSON.parse(readText(filename, MAX_BYTES));
  const { configuration, metrics, savedAt, datasetName } = model ?? {};
  const { featureNames, actions, epochs } = configuration ?? {};
  if (!Array.isArray(featureNames) || !featureNames.length || featureNames.length > 16 ||
      !Array.isArray(actions) || !actions.length || actions.length > 16 ||
      !Number.isInteger(epochs) || epochs < 1 || epochs > 400 ||
      !Number.isFinite(Date.parse(savedAt)) || typeof datasetName !== 'string' || datasetName.length > 512 ||
      !Array.isArray(metrics?.byFeature) || metrics.byFeature.length !== featureNames.length ||
      !['trainingRows', 'validationRows', 'validationMae', 'validationRmse', 'baselineMae', 'baselineRmse']
        .every((key) => Number.isFinite(metrics[key]))) {
    throw new Error('Invalid checkpoint metadata.');
  }
  const state = Object.fromEntries(featureNames.map((name) => [name, 0]));
  for (const action of actions) predictWam(model, state, action);
  return model;
}

function createTraining({ directory, dialog, getWindow, smoke = false, allowSample = true }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, 'latest-model.json');
  let dataset;
  let checkpoint;
  let trainer;
  let selecting = false;
  let exporting = false;
  let status = { state: 'idle' };
  try {
    checkpoint = readCheckpoint(filename);
    if (!allowSample && checkpoint.datasetName === 'Sample business transitions') checkpoint = undefined;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      status = { state: 'failed', message: 'The saved checkpoint could not be loaded. Train a new model to replace it.' };
    }
  }

  function snapshot() {
    return {
      dataset: dataset?.summary ?? null,
      status,
      artifact: checkpoint ? {
        kind: checkpoint.kind,
        configuration: checkpoint.configuration,
        metrics: checkpoint.metrics,
        savedAt: checkpoint.savedAt,
        datasetName: checkpoint.datasetName,
      } : null,
    };
  }

  function loadDataset(text, name) {
    let summary;
    try {
      summary = inspectDataset(text);
    } catch (error) {
      throw publicError(error.message);
    }
    dataset = { text, summary: { ...summary, name } };
    status = { state: 'idle' };
    return snapshot();
  }

  function canSelect() {
    if (trainer) throw publicError('Stop the current job before choosing a dataset.');
    if (selecting) throw publicError('A dataset chooser is already open.');
  }

  async function importDataset() {
    if (smoke) throw publicError('File selection is disabled in verification mode.');
    canSelect();
    selecting = true;
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(getWindow(), {
        title: 'Import WAM dataset',
        properties: ['openFile'],
        filters: [{ name: 'JSON Lines', extensions: ['jsonl', 'ndjson'] }],
      });
      if (canceled || !filePaths[0]) return snapshot();
      const selected = filePaths[0];
      return loadDataset(readText(selected, MAX_BYTES), path.basename(selected));
    } finally {
      selecting = false;
    }
  }

  function start(epochs) {
    if (trainer) throw publicError('A training job is already running.');
    if (selecting) throw publicError('Close the dataset chooser before starting training.');
    if (!dataset) throw publicError('Choose a dataset first.');
    if (!Number.isInteger(epochs) || epochs < 1 || epochs > 400) throw publicError('Choose 1 to 400 epochs.');
    const worker = new Worker(path.join(__dirname, 'training-worker.cjs'), {
      workerData: { text: dataset.text, epochs },
      resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    const job = { worker, datasetName: dataset.summary.name };
    trainer = job;
    status = { state: 'running' };
    function fail(message) {
      if (trainer !== job || job.cancelling) return;
      trainer = undefined;
      status = { state: 'failed', message };
    }
    worker.once('message', (result) => {
      if (trainer !== job || job.cancelling) return;
      if (!result?.artifact) {
        fail(result?.error || 'Training did not return a checkpoint.');
        return;
      }
      try {
        const next = { ...result.artifact, savedAt: new Date().toISOString(), datasetName: job.datasetName };
        saveJson(filename, next);
        checkpoint = next;
        status = { state: 'completed' };
        trainer = undefined;
      } catch {
        fail('Training finished, but the checkpoint could not be saved.');
      }
    });
    worker.once('error', () => fail('The training worker stopped unexpectedly.'));
    worker.once('exit', () => fail('The training worker stopped before saving a checkpoint.'));
    return snapshot();
  }

  async function cancel() {
    if (!trainer || trainer.cancelling) return snapshot();
    const job = trainer;
    job.cancelling = true;
    try {
      await job.worker.terminate();
      status = { state: 'canceled' };
    } catch {
      status = { state: 'failed', message: 'The training worker could not be stopped.' };
    } finally {
      if (trainer === job) trainer = undefined;
    }
    return snapshot();
  }

  async function exportCheckpoint() {
    if (smoke) throw publicError('File selection is disabled in verification mode.');
    if (!checkpoint) throw publicError('Train a model before exporting a checkpoint.');
    if (exporting) throw publicError('An export chooser is already open.');
    const selectedCheckpoint = checkpoint;
    exporting = true;
    try {
      const { canceled, filePath } = await dialog.showSaveDialog(getWindow(), {
        title: 'Export WAM checkpoint',
        defaultPath: 'orion-wam-model.json',
        filters: [{ name: 'JSON checkpoint', extensions: ['json'] }],
      });
      if (canceled || !filePath) return false;
      saveJson(filePath, selectedCheckpoint);
      return true;
    } finally {
      exporting = false;
    }
  }

  return {
    handlers: {
      trainingState: snapshot,
      trainingDemo() {
        canSelect();
        return loadDataset(demoDataset(), 'Sample business transitions');
      },
      trainingImport: importDataset,
      trainingStart: start,
      trainingCancel: cancel,
      trainingPredict(payload) {
        if (!checkpoint) throw publicError('Train a model before running a prediction.');
        try {
          return predictWam(checkpoint, payload?.state, payload?.action);
        } catch (error) {
          throw publicError(error.message);
        }
      },
      trainingExport: exportCheckpoint,
    },
    errors: {
      trainingState: 'The WAM Studio state is unavailable.',
      trainingDemo: 'The sample transitions could not be loaded.',
      trainingImport: 'The dataset could not be read.',
      trainingStart: 'The training worker could not start.',
      trainingCancel: 'The training job could not be stopped.',
      trainingPredict: 'The model could not make a prediction.',
      trainingExport: 'The checkpoint could not be exported.',
    },
    dispose() {
      if (!trainer) return;
      const job = trainer;
      trainer = undefined;
      void job.worker.terminate().catch(() => {});
    },
  };
}

module.exports = { createTraining };
