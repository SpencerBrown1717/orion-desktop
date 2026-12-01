'use strict';

(() => {
  const get = (id) => document.getElementById(id);
  const bridge = window.orion?.pipeline;
  const pane = get('view-pipeline');
  if (!bridge || !pane) return;

  const mode = get('pipeline-mode');
  const interval = get('pipeline-interval');
  const paused = get('pipeline-paused');
  const timestamp = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const number = new Intl.NumberFormat();
  const statusNames = {
    pending_approval: 'Awaiting approval',
    completed: 'Completed',
    rejected: 'Dismissed',
    superseded: 'Input replaced',
  };
  const stageNames = { proposal: 'Proposal', qualified: 'Qualified', lead: 'Lead' };
  let state;
  let selectedRun;
  let dirty = false;
  let busy = false;
  let version = 0;

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function notice(message, tone = 'info') {
    const node = get('pipeline-notice');
    node.textContent = message;
    node.hidden = !message;
    node.dataset.tone = tone;
  }

  function formatTime(value) {
    return timestamp.format(new Date(value));
  }

  function empty(container, title, detail) {
    const node = element('div', 'empty');
    node.append(element('strong', '', title));
    if (detail) node.append(element('p', '', detail));
    container.replaceChildren(node);
  }

  function showList(target, entries, renderEntry) {
    const list = element('ul', 'records');
    for (const entry of entries) list.append(renderEntry(entry));
    target.replaceChildren(list);
  }

  function currentReport() {
    return state.runs.find((run) => run.id === selectedRun && run.report) ??
      state.runs.find((run) => run.report);
  }

  function renderReport() {
    const container = get('pipeline-report');
    const output = get('pipeline-export');
    const run = currentReport();
    output.hidden = !run;
    output.disabled = busy;
    if (!run) {
      empty(container, 'No completed review', 'Run a review to build a follow-up report.');
      return;
    }
    const report = run.report;
    const metadata = element('p', 'record-detail',
      `${run.dataset.name} · ${number.format(report.open)} of ${number.format(report.total)} records open · ${formatTime(run.completedAt)}`);
    if (!report.followUps.length) {
      empty(container, 'No follow-ups due');
      container.prepend(metadata);
      return;
    }
    showList(container, report.followUps, (item) => {
      const row = element('li', 'record');
      const content = element('div', 'record-content');
      const recency = item.daysSinceContact === null
        ? 'No prior contact'
        : `${number.format(item.daysSinceContact)} ${item.daysSinceContact === 1 ? 'day' : 'days'} since contact`;
      content.append(
        element('h3', 'record-title', `${item.company} · ${item.contact}`),
        element('p', 'record-detail', item.nextAction),
        element('p', 'record-meta', `${stageNames[item.stage]} · ${recency}`),
      );
      row.append(content);
      return row;
    });
    container.prepend(metadata);
  }

  function renderHistory() {
    const target = get('pipeline-runs');
    if (!state.runs.length) {
      empty(target, 'No pipeline runs yet');
      return;
    }
    const reportId = currentReport()?.id;
    showList(target, state.runs, (run) => {
      const row = element('li', 'record');
      const content = element('div', 'record-content');
      const trigger = run.trigger === 'schedule' ? 'Scheduled review' : 'Manual review';
      const badge = element('span', 'record-status', statusNames[run.status]);
      badge.dataset.status = run.status === 'pending_approval' ? 'partial' : run.status;
      content.append(
        element('h3', 'record-title', trigger),
        element('p', 'record-meta', `${run.dataset.name} · ${formatTime(run.createdAt)}`),
      );
      const actions = element('div', 'record-actions');
      actions.append(badge);
      if (run.report && run.id !== reportId) {
        const open = element('button', 'text-button', 'View report');
        open.type = 'button';
        open.disabled = busy;
        open.setAttribute('aria-label', `View report from ${formatTime(run.createdAt)}`);
        open.addEventListener('click', () => {
          selectedRun = run.id;
          renderReport();
          renderHistory();
          get('pipeline-report-title').focus();
        });
        actions.append(open);
      }
      row.append(content, actions);
      return row;
    });
  }

  function renderAudit() {
    const target = get('pipeline-audit');
    if (!state.audit.length) {
      empty(target, 'No pipeline activity yet');
      return;
    }
    showList(target, state.audit.slice(0, 15), (event) => {
      const row = element('li', 'record');
      const content = element('div', 'record-content');
      content.append(
        element('p', 'record-detail', event.detail),
        element('p', 'record-meta', formatTime(event.at)),
      );
      row.append(content);
      return row;
    });
  }

  function pendingReview() {
    return state.runs.find((run) => run.status === 'pending_approval');
  }

  function render() {
    if (!state) return;
    const { dataset, settings } = state;
    const pending = pendingReview();
    if (!dirty) {
      mode.value = settings.mode;
      const savedInterval = settings.intervalMinutes === null ? '' : String(settings.intervalMinutes);
      if (![...interval.options].some((option) => option.value === savedInterval)) {
        interval.add(new Option(`Every ${savedInterval} minutes`, savedInterval));
      }
      interval.value = savedInterval;
      paused.checked = settings.paused;
    }
    for (const id of ['pipeline-import', 'pipeline-mode', 'pipeline-interval', 'pipeline-paused']) {
      get(id).disabled = busy;
    }
    get('pipeline-save').disabled = busy || !dirty;
    get('pipeline-run').disabled = busy || settings.paused || !dataset || !!pending;
    get('pipeline-run').textContent = settings.mode === 'automatic' ? 'Run review' : 'Request review';
    get('pipeline-dataset').textContent = dataset
      ? `${dataset.name} · ${number.format(dataset.count)} ${dataset.count === 1 ? 'record' : 'records'}`
      : 'Import a pipeline CSV to start your first review.';
    get('pipeline-next').textContent = settings.paused
      ? 'Reviews are paused.'
      : settings.nextRunAt
        ? `Next scheduled review ${formatTime(settings.nextRunAt)} while Orion is running.`
        : 'Schedule is off.';
    get('pipeline-approval').hidden = !pending;
    get('pipeline-approve').disabled = busy || settings.paused;
    get('pipeline-reject').disabled = busy;
    get('pipeline-approval-detail').textContent = pending
      ? `${pending.dataset.name} · requested ${formatTime(pending.createdAt)}`
      : '';
    renderReport();
    renderHistory();
    renderAudit();
  }

  async function refresh() {
    if (pane.hidden || busy) return;
    const requestedVersion = version;
    try {
      const next = await bridge.snapshot();
      if (requestedVersion !== version || busy) return;
      if (state && next.audit[0]?.id === state.audit[0]?.id) return;
      state = next;
      render();
    } catch (error) {
      if (requestedVersion === version) notice(error.message, 'error');
    }
  }

  async function perform(action, { message, focus, clean = false } = {}) {
    if (busy) return;
    busy = true;
    version += 1;
    notice('');
    render();
    try {
      const result = await action();
      if (result && typeof result === 'object') state = result;
      if (clean && result) dirty = false;
      if (result && message) notice(message);
      return result;
    } catch (error) {
      notice(error.message, 'error');
    } finally {
      busy = false;
      render();
      const node = focus ? get(focus) : null;
      if (!pane.hidden && node && !node.disabled && !node.closest('[hidden]')) node.focus();
    }
  }

  get('pipeline-settings').addEventListener('input', () => {
    dirty = true;
    if (state) get('pipeline-save').disabled = busy;
  });
  get('pipeline-settings').addEventListener('submit', (event) => {
    event.preventDefault();
    void perform(() => bridge.configure({
      mode: mode.value,
      paused: paused.checked,
      intervalMinutes: interval.value ? Number(interval.value) : null,
    }), { message: 'Pipeline settings saved.', clean: true });
  });
  get('pipeline-import').addEventListener('click', () => {
    void perform(() => bridge.importCsv(), { message: 'Pipeline imported.', focus: 'pipeline-import' });
  });
  get('pipeline-run').addEventListener('click', async () => {
    const result = await perform(async () => {
      const next = await bridge.run();
      if (next.runs[0]?.report) selectedRun = next.runs[0].id;
      return next;
    });
    if (!result || pane.hidden) return;
    if (pendingReview()) get('pipeline-approve').focus();
    else get('pipeline-report-title').focus();
  });
  get('pipeline-approve').addEventListener('click', () => {
    const run = pendingReview();
    if (run) void perform(async () => {
      const next = await bridge.approve(run.id);
      selectedRun = run.id;
      return next;
    }, { focus: 'pipeline-report-title' });
  });
  get('pipeline-reject').addEventListener('click', () => {
    const run = pendingReview();
    if (run) void perform(() => bridge.reject(run.id), { message: 'Review dismissed.', focus: 'pipeline-run' });
  });
  get('pipeline-export').addEventListener('click', () => {
    const run = currentReport();
    if (run) void perform(() => bridge.exportRun(run.id), { message: 'Review receipt exported.', focus: 'pipeline-export' });
  });
  document.querySelector('[data-view="pipeline"]')?.addEventListener('click', () => { void refresh(); });
  window.setInterval(() => { void refresh(); }, 4_000);
})();
