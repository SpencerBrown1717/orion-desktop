'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { trainWam } = require('./training.cjs');

try {
  parentPort.postMessage({ artifact: trainWam(workerData.text, { epochs: workerData.epochs }) });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
