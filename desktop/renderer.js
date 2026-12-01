'use strict';

const get = (id) => document.getElementById(id);
const source = window.orion;
const panes = ['overview', 'queue', 'history', 'directory', 'tools', 'interns', 'firms', 'pipeline', 'systems', 'training', 'settings'];
const categories = {
  sales: 'Sales',
  accounting: 'Accounting',
  people: 'People',
  marketing: 'Marketing',
  operations: 'Operations',
  approvals: 'Approvals',
};
const statuses = { completed: 'Completed', partial: 'Partial', failed: 'Failed' };
const busy = new Set();
const number = new Intl.NumberFormat();
const dateTime = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
let state;
let updateVersion = 0;
let scheduleDirty = false;

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function formatTime(value, fallback) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? dateTime.format(date) : fallback;
}

function displayNotice(message, tone = 'info') {
  const notice = get('notification');
  notice.hidden = !message;
  notice.textContent = message;
  notice.dataset.tone = tone;
}

function view(name, options = {}) {
  if (!panes.includes(name)) return;
  for (const pane of panes) get(`view-${pane}`).hidden = pane !== name;
  for (const tab of document.querySelectorAll('[data-view]')) {
    if (tab.dataset.view === name) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  if (options.category) {
    get('queue-category').value = options.category;
    get('queue-status').value = 'open';
    renderQueue();
  }
  const title = get(`${name}-title`);
  window.orionToolbox?.show(state);
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
  window.scrollTo({ top: 0 });
  if (options.section) {
    const section = get(options.section);
    section.scrollIntoView({ block: 'center' });
    section.focus({ preventScroll: true });
  }
}

function emptyState(container, title, detail) {
  const inner = element('div', 'empty');
  inner.append(element('strong', '', title));
  if (detail) inner.append(element('p', '', detail));
  container.replaceChildren(inner);
}

function textAction(label, action, ariaLabel) {
  const button = element('button', 'text-button', label);
  button.type = 'button';
  if (ariaLabel) button.setAttribute('aria-label', ariaLabel);
  button.addEventListener('click', action);
  return button;
}

function appendField(parent, label, value) {
  const line = element('span', '');
  line.append(document.createTextNode(`${label} `), element('strong', '', value));
  parent.append(line);
}

function itemList(container, items, expanded, empty) {
  if (!items.length) {
    emptyState(container, empty[0], empty[1]);
    return;
  }
  const list = element('ul', 'records');
  for (const item of items) {
    const row = element('li', 'record');
    const content = element('div', 'record-content');
    content.append(element('h3', 'record-title', item.title));
    if (item.detail) content.append(element('p', 'record-detail', item.detail));
    const meta = element('p', 'record-meta');
    meta.append(element('span', '', categories[item.category] || 'Review'));
    if (expanded) meta.append(element('span', '', formatTime(item.createdAt, '')));
    content.append(meta);
    row.append(content);

    if (expanded) {
      const actions = element('div', 'record-actions');
      if (state.connection.connected) {
        actions.append(textAction('Open in Orion ↗', () => command(`link-${item.id}`, () => source.openWorkspace(item.target)), `Open ${item.title} in Orion`));
      }
      if (item.status === 'open') {
        const review = textAction('Mark reviewed', () => command(`resolve-${item.id}`, () => source.resolveItem(item.id), 'Marked reviewed on this Mac.'), `Mark ${item.title} reviewed on this Mac`);
        review.disabled = busy.has(`resolve-${item.id}`);
        actions.append(review);
      } else {
        actions.append(element('span', 'reviewed', 'Reviewed here'));
      }
      row.append(actions);
    }
    list.append(row);
  }
  container.replaceChildren(list);
}

function receiptList(container, receipts, expanded) {
  if (!receipts.length) {
    emptyState(container, 'No runs yet', 'A receipt appears after the first review.');
    return;
  }
  const list = element('ul', 'records');
  for (const receipt of receipts) {
    const row = element('li', 'record');
    const content = element('div', 'record-content');
    const trigger = receipt.trigger === 'scheduled' ? 'Scheduled review' : 'Manual review';
    content.append(element('h3', 'record-title', trigger));
    content.append(element('p', 'record-detail', receipt.message));
    const timing = element('p', 'record-meta', formatTime(receipt.finishedAt || receipt.startedAt, 'Time unknown'));
    content.append(timing);
    if (expanded && receipt.counts) {
      const counts = element('div', 'receipt-counts');
      for (const [category, label] of Object.entries(categories)) {
        const count = receipt.counts[category];
        if (Number.isSafeInteger(count) && count >= 0) appendField(counts, label, number.format(count));
      }
      if (counts.childElementCount) content.append(counts);
    }
    const status = element('span', 'record-status', statuses[receipt.status] || 'Unknown');
    status.dataset.status = receipt.status;
    row.append(content, status);
    list.append(row);
  }
  container.replaceChildren(list);
}

function renderQueue() {
  const selected = get('queue-category').value;
  const filterStatus = get('queue-status').value;
  const allItems = state?.items ?? [];
  const items = allItems.filter((item) => (selected === 'all' || item.category === selected) &&
    (filterStatus === 'all' || item.status === filterStatus));
  const emptyHint = state?.connection.connected ? 'Run the daily review to populate the queue.' : 'Connect Orion to bring in review items.';
  const empty = !state ? ['Starting Orion AI', ''] : !allItems.length ?
    ['No items yet', emptyHint] : ['No matching items', 'Choose a different category or status.'];
  itemList(get('review-items'), items, true, empty);
}

function renderConnection(connection, running) {
  get('connection-name').textContent = connection.connected ? connection.label || 'Workspace connected' : 'Workspace disconnected';
  get('connection-detail').textContent = connection.connected ?
    'Scheduled reviews use your Orion workspace. Follow-up actions open in Orion.' :
    'Authorize this desktop through Orion in your browser.';
  get('connect').hidden = connection.connected;
  get('connect').disabled = !!connection.connecting || busy.has('connect') || running;
  get('connect').textContent = connection.connecting || busy.has('connect') ? 'Waiting for browser…' : 'Connect Orion';
  get('disconnect').hidden = !connection.connected;
  get('disconnect').disabled = busy.has('disconnect') || running;
}

function renderSchedule(schedule, connected) {
  if (!scheduleDirty) {
    get('schedule-enabled').checked = !!schedule.enabled;
    get('schedule-time').value = `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`;
  }
  const unavailable = busy.has('schedule') || !connected;
  get('schedule-enabled').disabled = unavailable;
  get('schedule-time').disabled = unavailable || !get('schedule-enabled').checked;
  get('save-schedule').disabled = unavailable || !scheduleDirty;
  if (!connected) {
    get('schedule-summary').textContent = 'Connect Orion to schedule reviews.';
  } else if (!schedule.enabled) {
    get('schedule-summary').textContent = 'Automatic reviews are paused.';
  } else {
    get('schedule-summary').textContent = `Next review ${formatTime(schedule.nextRunAt, 'at the scheduled time')}.`;
  }
}

function render() {
  if (!state) return;
  updateDate();
  const { connection, schedule } = state;
  const running = state.running || busy.has('run');
  const connected = !!connection.connected;
  const connecting = connection.connecting || busy.has('connect');
  const receipts = [...(state.receipts ?? [])].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const items = (state.items ?? []).filter((item) => item.status === 'open');
  const lastReceipt = receipts[0];

  get('run-now').disabled = running || connecting || busy.has('disconnect');
  get('run-label').textContent = running ? 'Review running…' : connected ? 'Run review' : connecting ? 'Waiting for browser…' : 'Connect Orion';
  get('configure-review').textContent = connected ? (schedule.enabled ? 'Edit schedule' : 'Set schedule') : 'Connection settings';
  const connectionStatus = connected ? 'Workspace connected' : connecting ? 'Connecting Orion' : 'Workspace disconnected';
  get('connection-label').textContent = connectionStatus;
  const tone = connected ? 'live' : 'waiting';
  get('connection-status').dataset.tone = tone;
  get('rail-status').parentElement.dataset.tone = tone;
  get('rail-status').textContent = connectionStatus;
  get('last-run').textContent = formatTime(state.lastRunAt || lastReceipt?.startedAt, 'No reviews yet');
  get('next-run').textContent = !connected ? 'Waiting for connection' :
    schedule.enabled ? formatTime(schedule.nextRunAt, 'Checking schedule') : 'Schedule off';
  get('run-description').textContent = connected ?
    'Collect follow-ups, accounting exceptions, and approvals in one queue.' :
    'Connect your Orion workspace to collect items that need attention.';

  get('queue-badge').hidden = items.length === 0;
  get('queue-badge').textContent = number.format(items.length);
  for (const display of document.querySelectorAll('[data-count]')) {
    const count = lastReceipt?.counts?.[display.dataset.count];
    display.textContent = Number.isSafeInteger(count) && count >= 0 ? number.format(count) : '—';
    display.setAttribute('aria-label', Number.isSafeInteger(count) && count >= 0 ? number.format(count) : 'Count unavailable');
  }

  const emptyItems = lastReceipt && lastReceipt.status !== 'failed' ?
    ['No open review items', 'New items appear here after a review.'] :
    ['Queue is empty', connected ? 'Run a review to check for items that need attention.' : 'Connect Orion to review your workspace.'];
  itemList(get('overview-items'), items.slice(0, 3), false, emptyItems);
  receiptList(get('overview-runs'), receipts.slice(0, 2), false);
  receiptList(get('history-runs'), receipts, true);
  renderQueue();
  renderConnection(connection, !!state.running);
  renderSchedule(schedule, connected);
  window.orionToolbox?.show(state);
}

function update(next) {
  if (!next?.connection || !next?.schedule) return;
  if (state && next.connection.connected !== state.connection.connected) scheduleDirty = false;
  state = next;
  updateVersion += 1;
  render();
}

async function refresh() {
  const startedVersion = updateVersion;
  const next = await source.getState();
  if (startedVersion === updateVersion) update(next);
}

function safeMessage(input, fallback) {
  if (typeof input !== 'string') return fallback;
  return input.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').slice(0, 220) || fallback;
}

async function command(key, work, success) {
  if (busy.has(key)) return;
  busy.add(key);
  displayNotice(key === 'connect' ? 'Finish connecting in your browser.' : '');
  render();
  try {
    const result = await work();
    if (result?.ok === false) throw new Error(safeMessage(result.error || result.message, 'Orion could not complete this action.'));
    if (key === 'schedule') scheduleDirty = false;
    if (result?.schedule && result.connection) update(result);
    await refresh();
    if (result?.revoked === false || (key === 'disconnect' && state?.connection.revoked === false)) {
      displayNotice('Disconnected on this Mac. You can revoke the Orion connection in your workspace settings.');
    } else if (success) {
      displayNotice(success);
    } else {
      displayNotice('');
    }
  } catch (error) {
    displayNotice(safeMessage(error?.message, 'Orion could not complete this action.'), 'error');
    if (key === 'run' || key === 'connect') {
      try { await refresh(); } catch {}
    }
  } finally {
    busy.delete(key);
    render();
    if (key.startsWith('resolve-') && !get('view-queue').hidden && document.activeElement === document.body) {
      (get('review-items').querySelector('button') || get('queue-title')).focus();
    }
  }
}

for (const tab of document.querySelectorAll('[data-view]')) tab.addEventListener('click', () => view(tab.dataset.view));
for (const card of document.querySelectorAll('[data-category]')) card.addEventListener('click', () => view('queue', { category: card.dataset.category }));
document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  get('main').focus();
});
get('connection-status').addEventListener('click', () => view('settings'));
get('configure-review').addEventListener('click', () => view('settings', {
  section: state?.connection.connected ? 'schedule-enabled' : 'connect',
}));
get('show-queue').addEventListener('click', () => view('queue', { category: 'all' }));
get('show-history').addEventListener('click', () => view('history'));
get('queue-category').addEventListener('change', renderQueue);
get('queue-status').addEventListener('change', renderQueue);

if (source) {
  get('web-workspace').addEventListener('click', () => command('workspace', () => source.openWorkspace('today')));
  const connect = () => command('connect', () => source.connect(), 'Orion workspace connected.');
  get('run-now').addEventListener('click', () => {
    return state.connection.connected ? command('run', () => source.runNow()) : connect();
  });
  get('connect').addEventListener('click', connect);
  get('disconnect').addEventListener('click', () => command('disconnect', () => source.disconnect(), 'Orion workspace disconnected.'));
  get('schedule-form').addEventListener('input', () => {
    scheduleDirty = true;
    if (state) renderSchedule(state.schedule, state.connection.connected);
  });
  get('schedule-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const [hour, minute] = get('schedule-time').value.split(':').map(Number);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) {
      displayNotice('Choose a daily start time.', 'error');
      return;
    }
    const enabled = get('schedule-enabled').checked;
    void command('schedule', () => source.setSchedule({ enabled, hour, minute }), 'Schedule saved.');
  });

  get('firm-import-orion').addEventListener('click', () =>
    void command('firm-import-orion', () => source.openDirectoryTool('import-people')));
  get('interns-open-web').addEventListener('click', () =>
    void command('interns-open-web', () => source.openDirectoryTool('interns-web')));
  source.onUpdate(update);
  void refresh().catch((error) => displayNotice(safeMessage(error?.message, 'Orion AI could not start.'), 'error'));
} else {
  displayNotice('Open this workspace in the Orion AI desktop app.', 'error');
  get('web-workspace').disabled = true;
}

const dateLabel = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
function updateDate() {
  const today = new Date();
  get('today').dateTime = today.toISOString();
  get('today').textContent = dateLabel.format(today);
}

updateDate();
window.addEventListener('focus', updateDate);
