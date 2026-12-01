'use strict';

(() => {
  const get = (name) => document.getElementById('wam-' + name);
  if (!document.getElementById('view-training')) return;

  const api = window.orion;
  const wholeNumber = new Intl.NumberFormat();
  const decimal = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
  const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let current;
  let checkpoint;
  let busy = false;
  let polling;

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function writeText(name, text) {
    if (get(name).textContent !== text) get(name).textContent = text;
  }

  function notice(message, isError = false) {
    const container = get('notice');
    container.dataset.tone = isError ? 'error' : 'info';
    container.hidden = !message;
    container.textContent = message || '';
  }

  function metrics(name, fields) {
    const rows = fields.map(([label, value]) => {
      const row = element('div');
      row.append(element('dt', label), element('dd', value));
      return row;
    });
    get(name).replaceChildren(...rows);
  }

  function updateControls() {
    const running = current?.status.state === 'running';
    get('import').disabled = !current || busy || running;
    get('epochs').disabled = !current?.dataset || busy || running;
    get('train').disabled = !current?.dataset || busy || running;
    get('cancel').hidden = !running;
    get('cancel').disabled = busy;
    get('export').disabled = !current?.artifact || busy;
    get('predict').disabled = !current?.artifact || busy || running;
  }

  function updateCheckpoint(artifact) {
    if (checkpoint?.savedAt === artifact?.savedAt) return;
    checkpoint = artifact;
    get('results').hidden = !artifact;
    if (!artifact) return;
    const { configuration, metrics: scores, datasetName, savedAt } = artifact;
    writeText('checkpoint', [datasetName, wholeNumber.format(configuration.epochs) + ' epochs', time.format(new Date(savedAt))].join(' · '));
    metrics('metrics', [
      ['Training rows', wholeNumber.format(scores.trainingRows)],
      ['Held-out rows', wholeNumber.format(scores.validationRows)],
      ['Held-out MAE', decimal.format(scores.validationMae)],
      ['Baseline MAE', decimal.format(scores.baselineMae)],
    ]);
    const rows = scores.byFeature.map((score) => {
      const row = element('tr');
      const title = element('th', score.feature);
      title.scope = 'row';
      row.append(title);
      for (const key of ['validationMae', 'baselineMae', 'validationRmse']) {
        row.append(element('td', decimal.format(score[key])));
      }
      return row;
    });
    get('feature-metrics').tBodies[0].replaceChildren(...rows);
    get('action').replaceChildren(...configuration.actions.map((action) => {
      const option = element('option', action);
      option.value = action;
      return option;
    }));
    get('features').replaceChildren(...configuration.featureNames.map((name, index) => {
      const label = element('label', name);
      label.className = 'wam-field';
      const field = element('input');
      field.id = 'wam-feature-' + index;
      label.htmlFor = field.id;
      field.type = 'number';
      field.step = 'any';
      field.min = '-1000000000';
      field.max = '1000000000';
      field.required = true;
      label.append(field);
      return label;
    }));
    get('prediction').hidden = true;
  }

  function display(snapshot) {
    current = snapshot;
    const { dataset, status, artifact } = snapshot;
    writeText('dataset-summary', dataset
      ? [dataset.name, wholeNumber.format(dataset.rows) + ' transitions', wholeNumber.format(dataset.actions.length) + ' actions'].join(' · ')
      : 'Import a JSONL dataset of business transitions.');
    writeText('status', {
      idle: dataset ? 'Dataset ready to train.' : 'Choose a dataset to start training.',
      running: 'Training on this Mac…',
      completed: 'Training completed. The checkpoint was saved locally.',
      canceled: 'Training stopped.',
      failed: status.message || 'Training failed.',
    }[status.state]);
    updateCheckpoint(artifact);
    updateControls();
  }

  async function refresh() {
    display(await api.trainingState());
  }

  function schedulePoll() {
    clearTimeout(polling);
    if (busy || current?.status.state !== 'running') return;
    polling = setTimeout(async () => {
      // Do not repaint a stale snapshot over a newly requested action.
      const state = current;
      try {
        const next = await api.trainingState();
        if (!busy && current === state) display(next);
        schedulePoll();
      } catch (error) {
        notice(error.message, true);
      }
    }, 250);
  }

  async function perform(action) {
    if (busy) return;
    busy = true;
    clearTimeout(polling);
    notice();
    updateControls();
    try {
      await action();
    } catch (error) {
      notice(error.message, true);
    } finally {
      busy = false;
      updateControls();
      schedulePoll();
    }
  }

  get('import').addEventListener('click', () => perform(async () => display(await api.trainingImport())));
  get('cancel').addEventListener('click', () => perform(async () => display(await api.trainingCancel())));
  get('export').addEventListener('click', () => perform(async () => {
    if (await api.trainingExport()) notice('Checkpoint exported.');
  }));
  get('train-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const epochs = get('epochs').valueAsNumber;
    void perform(async () => display(await api.trainingStart(epochs)));
  });
  get('predict-form').addEventListener('input', () => { get('prediction').hidden = true; });
  get('predict-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const action = get('action').value;
    const { featureNames } = checkpoint.configuration;
    const state = Object.fromEntries(featureNames.map((feature, index) => [
      feature, get('feature-' + index).valueAsNumber,
    ]));
    void perform(async () => {
      const result = await api.trainingPredict({ state, action });
      metrics('prediction-values', featureNames.map((name) => [name, decimal.format(result[name])]));
      get('prediction').hidden = false;
    });
  });

  void perform(refresh);
})();
