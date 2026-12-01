'use strict';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 4_000;
const MAX_FEATURES = 16;
const MAX_ACTIONS = 16;
const MAX_VALUE = 1e9;
const VALIDATION_FRACTION = 0.2;
const MODEL_KIND = 'action-conditioned-linear-world-model';
const FEATURE_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stateVector(value, features, label) {
  if (!isRecord(value) || Object.keys(value).length !== features.length ||
      features.some((feature) => !Object.hasOwn(value, feature))) {
    throw new Error(`${label} must contain exactly these features: ${features.join(', ')}.`);
  }
  return features.map((feature) => {
    const entry = value[feature];
    if (!Number.isFinite(entry) || Math.abs(entry) > MAX_VALUE) {
      throw new Error(`${label}.${feature} must be a finite number between -${MAX_VALUE} and ${MAX_VALUE}.`);
    }
    return entry;
  });
}

function parseDataset(jsonl) {
  if (typeof jsonl !== 'string' || Buffer.byteLength(jsonl) > MAX_BYTES) {
    throw new Error('Provide a JSONL dataset of at most 2 MiB.');
  }
  const lines = jsonl.split(/\r?\n/);
  const byAction = new Map();
  let features;
  let rowCount = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const label = `Line ${index + 1}`;
    if (rowCount === MAX_ROWS) throw new Error(`Use at most ${MAX_ROWS.toLocaleString('en-US')} transitions.`);
    let row;
    try {
      row = JSON.parse(index === 0 ? line.replace(/^\uFEFF/, '') : line);
    } catch {
      throw new Error(`${label} is not valid JSON.`);
    }
    if (!isRecord(row) || !isRecord(row.state) || !isRecord(row.nextState)) {
      throw new Error(`${label} must contain state, action, and nextState.`);
    }
    if (!features) {
      features = Object.keys(row.state).sort();
      if (!features.length || features.length > MAX_FEATURES || features.some((key) => !FEATURE_NAME.test(key))) {
        throw new Error(`Use 1 to ${MAX_FEATURES} feature names that start with a letter and contain only letters, digits, hyphens, or underscores.`);
      }
    }
    const action = row.action;
    if (typeof action !== 'string' || !action.length || action.length > 64 ||
        action !== action.trim() || CONTROL_CHARACTERS.test(action)) {
      throw new Error(`${label}.action must be a trimmed string of 1 to 64 printable characters.`);
    }
    const state = stateVector(row.state, features, `${label}.state`);
    const nextState = stateVector(row.nextState, features, `${label}.nextState`);
    if (!byAction.has(action)) {
      if (byAction.size === MAX_ACTIONS) throw new Error(`Use at most ${MAX_ACTIONS} distinct actions.`);
      byAction.set(action, new Map());
    }
    const groups = byAction.get(action);
    const stateKey = JSON.stringify(state);
    if (!groups.has(stateKey)) groups.set(stateKey, []);
    groups.get(stateKey).push({ state, nextState });
    rowCount++;
  }
  if (!rowCount) throw new Error('Add JSONL transitions before starting pretraining.');
  for (const [action, groups] of byAction) {
    if (groups.size < 2) throw new Error(`Action "${action}" requires at least two distinct input states for training and validation.`);
  }
  return { features, rowCount, byAction };
}

function inspectDataset(jsonl) {
  const { features, rowCount, byAction } = parseDataset(jsonl);
  return { rows: rowCount, featureNames: features, actions: [...byAction.keys()].sort() };
}

function seededRandom(seed) {
  let value = seed;
  return () => {
    value = (Math.imul(1664525, value) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

function splitGroups(groups, random) {
  const keys = [...groups.keys()].sort();
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }
  // Keep duplicate observations with the same action and input state in one split.
  const holdout = Math.max(1, Math.round(keys.length * VALIDATION_FRACTION));
  return {
    training: keys.slice(holdout).flatMap((key) => groups.get(key)),
    validation: keys.slice(0, holdout).flatMap((key) => groups.get(key)),
  };
}

function modelOptions(options) {
  if (!isRecord(options)) throw new Error('Training options must be an object.');
  const { epochs = 180, learningRate = 0.075, seed = 42 } = options;
  if (!Number.isInteger(epochs) || epochs < 1 || epochs > 400) {
    throw new Error('Epochs must be an integer from 1 to 400.');
  }
  if (!Number.isFinite(learningRate) || learningRate <= 0 || learningRate > 0.1) {
    throw new Error('Learning rate must be greater than zero and at most 0.1.');
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('Seed must be an unsigned 32-bit integer.');
  }
  return { epochs, learningRate, seed };
}

function actionInputs(state, model) {
  return [1, ...state.map((value, index) => (value - model.mean[index]) / model.scale[index])];
}

function dot(weights, input) {
  let output = 0;
  for (let i = 0; i < input.length; i++) output += weights[i] * input[i];
  return output;
}

function fitAction(training, dimensions, { epochs, learningRate }) {
  const rowCount = training.length;
  const mean = Array(dimensions).fill(0);
  const scale = Array(dimensions).fill(0);
  const reference = training[0].state;
  for (const { state } of training) {
    for (let j = 0; j < dimensions; j++) mean[j] += state[j] - reference[j];
  }
  for (let j = 0; j < dimensions; j++) mean[j] = reference[j] + mean[j] / rowCount;
  for (const { state } of training) {
    for (let j = 0; j < dimensions; j++) scale[j] += (state[j] - mean[j]) ** 2 / rowCount;
  }
  // Scale constant and near-constant features to prevent unstable extrapolation.
  for (let j = 0; j < dimensions; j++) scale[j] = Math.max(1e-6, Math.sqrt(scale[j]));

  const model = { mean, scale, weights: [] };
  const inputs = training.map(({ state }) => actionInputs(state, model));
  for (let j = 0; j < dimensions; j++) {
    const deltas = training.map(({ state, nextState }) => nextState[j] - state[j]);
    const weights = Array(dimensions + 1).fill(0);
    const gradient = Array(weights.length);
    for (let epoch = 0; epoch < epochs; epoch++) {
      gradient.fill(0);
      for (let row = 0; row < rowCount; row++) {
        const input = inputs[row];
        const error = dot(weights, input) - deltas[row];
        for (let k = 0; k < weights.length; k++) gradient[k] += error * input[k];
      }
      for (let k = 0; k < weights.length; k++) weights[k] -= learningRate * gradient[k] / rowCount;
    }
    model.weights.push(weights);
  }
  return model;
}

function nextStateVector(model, state) {
  const input = actionInputs(state, model);
  return model.weights.map((weights, j) => state[j] + dot(weights, input));
}

function computeMetrics(splits, model, features) {
  const sums = features.map(() => ({ absolute: 0, squared: 0, baselineAbsolute: 0, baselineSquared: 0 }));
  let trainingRows = 0;
  let validationRows = 0;
  splits.forEach(({ training, validation }, actionIndex) => {
    trainingRows += training.length;
    validationRows += validation.length;
    for (const { state, nextState } of validation) {
      const prediction = nextStateVector(model[actionIndex], state);
      for (let j = 0; j < features.length; j++) {
        const error = prediction[j] - nextState[j];
        const baselineError = state[j] - nextState[j];
        sums[j].absolute += Math.abs(error);
        sums[j].squared += error ** 2;
        sums[j].baselineAbsolute += Math.abs(baselineError);
        sums[j].baselineSquared += baselineError ** 2;
      }
    }
  });
  const byFeature = features.map((feature, j) => ({
    feature,
    validationMae: sums[j].absolute / validationRows,
    validationRmse: Math.sqrt(sums[j].squared / validationRows),
    baselineMae: sums[j].baselineAbsolute / validationRows,
    baselineRmse: Math.sqrt(sums[j].baselineSquared / validationRows),
  }));
  const count = validationRows * features.length;
  return {
    trainingRows,
    validationRows,
    validationMae: sums.reduce((total, feature) => total + feature.absolute, 0) / count,
    validationRmse: Math.sqrt(sums.reduce((total, feature) => total + feature.squared, 0) / count),
    baselineMae: sums.reduce((total, feature) => total + feature.baselineAbsolute, 0) / count,
    baselineRmse: Math.sqrt(sums.reduce((total, feature) => total + feature.baselineSquared, 0) / count),
    byFeature,
  };
}

function trainWam(jsonl, options = {}) {
  const settings = modelOptions(options);
  const { features, byAction } = parseDataset(jsonl);
  const actions = [...byAction.keys()].sort();
  const random = seededRandom(settings.seed);
  const splits = actions.map((action) => splitGroups(byAction.get(action), random));
  const model = splits.map(({ training }) => fitAction(training, features.length, settings));
  return {
    version: 1,
    kind: MODEL_KIND,
    configuration: {
      ...settings,
      featureNames: features,
      actions,
      validationFraction: VALIDATION_FRACTION,
    },
    metrics: computeMetrics(splits, model, features),
    model,
  };
}

function predictWam(artifact, state, action) {
  const { version, kind, configuration, model } = artifact ?? {};
  if (version !== 1 || kind !== MODEL_KIND || !Array.isArray(configuration?.featureNames) ||
      !Array.isArray(configuration?.actions) || !Array.isArray(model)) {
    throw new Error('Select a compatible Orion WAM artifact.');
  }
  const actionIndex = configuration.actions.indexOf(action);
  if (actionIndex < 0) throw new Error('Choose an action present in the training dataset.');
  const features = configuration.featureNames;
  const input = stateVector(state, features, 'Prediction state');
  const actionModel = model[actionIndex];
  const hasDimensions = (vector, size) => Array.isArray(vector) &&
    vector.length === size && vector.every(Number.isFinite);
  if (!actionModel || !hasDimensions(actionModel.mean, features.length) ||
      !hasDimensions(actionModel.scale, features.length) || actionModel.scale.some((value) => value <= 0) ||
      !Array.isArray(actionModel.weights) || actionModel.weights.length !== features.length ||
      actionModel.weights.some((weights) => !hasDimensions(weights, features.length + 1))) {
    throw new Error('The Orion WAM artifact has invalid weights or scaling.');
  }
  const prediction = nextStateVector(actionModel, input);
  if (prediction.some((value) => !Number.isFinite(value))) {
    throw new Error('The model returned a non-finite prediction.');
  }
  return Object.fromEntries(features.map((feature, index) => [feature, prediction[index]]));
}

function demoDataset() {
  const rows = [];
  for (let i = 0; i < 45; i++) {
    const backlog = 25 + i;
    const capacity = 4 + (i * 7) % 13;
    rows.push(
      { state: { backlog, capacity }, action: 'prioritize', nextState: { backlog: backlog - capacity / 2, capacity } },
      { state: { backlog, capacity }, action: 'add-capacity', nextState: { backlog, capacity: capacity + 3 } },
      { state: { backlog, capacity }, action: 'defer', nextState: { backlog: backlog + 2, capacity } },
    );
  }
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

module.exports = { demoDataset, inspectDataset, trainWam, predictWam };
