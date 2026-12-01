const { createHash, randomUUID } = require('node:crypto');

const MODES = ['demo', 'connected'];
const RECEIPT_LIMIT = 30;
const CATEGORIES = {
  sales: ['Sales follow-up', 'Check the due follow-ups and next steps in Orion.', 'sales'],
  accounting: ['Accounting item', 'Open Accounting in Orion to see the items that need attention.', 'accounting'],
  people: ['People item', 'Open People in Orion to see the items that need attention.', 'people'],
  marketing: ['Marketing item', 'Open Marketing in Orion to see the items that need attention.', 'marketing'],
  operations: ['Operations item', 'Open Operations in Orion to see the items that need attention.', 'operations'],
  approvals: ['Approval request', 'Open Orion to inspect the requests and make any decisions.', 'approvals'],
};
const LIVE_KINDS = {
  accounting: {
    'Review overdue invoices': ['overdue-invoices', 'Open Accounting to review the overdue invoice queue.'],
    'Prepare invoices in Orion': ['prepare-invoices', 'Open Accounting to review agreements ready for invoicing.'],
  },
  operations: {
    'Review assistant controls': ['assistant-paused', 'Assistant work is paused. Open Orion to check the controls.'],
  },
};
const DEMO_ITEMS = [
  ['sales', 'Follow up on the sample pilot', 'The sample deal has a due follow-up. Review the next step in Sales.'],
  ['accounting', 'Check the sample overdue invoice', 'The sample invoice is outstanding. Review its status in Accounting.'],
  ['people', 'Review the sample onboarding task', 'Confirm the owner for a sample team member’s first-week checklist.'],
  ['marketing', 'Review the sample launch post', 'A draft post is ready for review by its owner.'],
  ['operations', 'Review the sample customer handoff', 'Check the implementation owner and next milestone.'],
  ['approvals', 'Decide on the sample proposal', 'Review the sample proposal before resolving this item.'],
];

function blankWorkspace() {
  return {
    schedule: { enabled: false, hour: 9, minute: 0, activatedAt: null, lastSlot: null },
    receipts: [],
    items: [],
    evidence: {},
    lastRunAt: null,
    inFlight: null,
  };
}

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function localDay(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function localSlot(date, schedule, dayOffset = 0) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + dayOffset, schedule.hour, schedule.minute);
}

function dueSlot(schedule, time) {
  if (!schedule.enabled) return null;
  const today = localSlot(time, schedule);
  const latest = today <= time ? today : localSlot(time, schedule, -1);
  const slot = localDay(latest);
  if (latest < new Date(schedule.activatedAt)) return null;
  return !schedule.lastSlot || slot > schedule.lastSlot ? slot : null;
}

function nextSlot(schedule, time) {
  if (!schedule.enabled) return null;
  let next = localSlot(time, schedule);
  if (next <= time) next = localSlot(next, schedule, 1);
  if (schedule.lastSlot && localDay(next) <= schedule.lastSlot) {
    const [year, month, day] = schedule.lastSlot.split('-').map(Number);
    next = localSlot(new Date(year, month - 1, day), schedule, 1);
  }
  return next.toISOString();
}

function normalizeConnection(status) {
  return {
    connected: status?.connected === true,
    ...(status?.connected && typeof status.label === 'string' ? { label: status.label } : {}),
    ...(status?.revoked === false ? { revoked: false } : {}),
  };
}

function validCount(count) {
  return Number.isSafeInteger(count) && count >= 0;
}

function reviewGroups(category, count, rows = []) {
  const [label, detail, target] = CATEGORIES[category];
  const kinds = LIVE_KINDS[category] ?? {};
  const groups = new Map();
  const genericRows = [];
  for (const row of rows) {
    if (!Object.hasOwn(kinds, row?.title)) {
      genericRows.push(row);
      continue;
    }
    const [suffix, details] = kinds[row.title];
    const group = groups.get(suffix) ?? { title: row.title, detail: details, rows: [], count: 0 };
    group.rows.push(row);
    group.count++;
    groups.set(suffix, group);
  }
  const classifiedCount = rows.length - genericRows.length;
  const genericCount = count - classifiedCount;
  if (genericCount > 0) {
    const title = genericCount === 1 ? `1 ${label.toLowerCase()}` : `${genericCount} ${label.toLowerCase()}s`;
    groups.set(category, { title, detail, rows: genericRows, count: genericCount });
  }
  return [...groups].map(([suffix, group]) => ({
    ...group,
    id: `connected-${suffix}`,
    category,
    target,
  }));
}

function reportData(report) {
  const sources = {
    sales: { count: report?.sales?.due, items: report?.sales?.items },
  };
  for (const category of ['accounting', 'people', 'marketing', 'operations', 'approvals']) {
    const source = report?.[category];
    if (!source?.unavailable && Array.isArray(source?.items)) {
      sources[category] = { count: source.items.length, items: source.items };
    }
  }

  const available = Object.keys(CATEGORIES).filter((category) => validCount(sources[category]?.count));
  const counts = {};
  const items = [];
  const evidence = {};
  for (const category of available) {
    const { count, items: rows } = sources[category];
    counts[category] = count;
    if (count === 0) continue;
    for (const group of reviewGroups(category, count, rows)) {
      const { id, title, detail, target } = group;
      items.push({ id, category, target, title, detail });
      const keys = group.rows.flatMap((row) => typeof row?.key === 'string' && row.key
        ? [createHash('sha256').update(row.key).digest('hex')]
        : []);
      evidence[id] = { count: group.count, keys: [...new Set(keys)].sort() };
    }
  }
  return { available, counts, items, evidence };
}

function demoData() {
  return {
    available: Object.keys(CATEGORIES),
    counts: Object.fromEntries(DEMO_ITEMS.map(([category]) => [category, 1])),
    items: DEMO_ITEMS.map(([category, title, detail]) => ({
      id: `demo-${category}`, category, title, detail, target: CATEGORIES[category][2],
    })),
    evidence: {},
  };
}

function reconcile(workspace, data, createdAt) {
  const available = new Set(data.available);
  const previous = new Map(workspace.items.map((item) => [item.id, item]));
  const updated = data.items.map((item) => {
    const existing = previous.get(item.id);
    const oldEvidence = workspace.evidence[item.id];
    const currentEvidence = data.evidence[item.id];
    const hasNewIssue = oldEvidence && currentEvidence
      && (currentEvidence.count > oldEvidence.count || currentEvidence.keys.some((key) => !oldEvidence.keys.includes(key)));
    if (!existing || (existing.status === 'resolved' && hasNewIssue)) {
      return { ...item, status: 'open', createdAt };
    }
    return { ...item, status: existing.status, createdAt: existing.createdAt };
  });
  const retained = workspace.items.filter((item) => !available.has(item.category));
  const evidence = { ...data.evidence };
  for (const item of retained) {
    if (workspace.evidence[item.id]) evidence[item.id] = workspace.evidence[item.id];
  }
  return { items: [...updated, ...retained], evidence };
}

function finished(workspace, attempt, time, result) {
  const receipt = { ...attempt, finishedAt: time.toISOString(), ...result };
  return {
    ...workspace,
    inFlight: null,
    lastRunAt: attempt.startedAt,
    receipts: [receipt, ...workspace.receipts].slice(0, RECEIPT_LIMIT),
  };
}

function createWorkflow({ load, save, orion, now = () => new Date(), onUpdate = () => {} }) {
  const saved = load();
  let state = saved?.version === 1 ? saved : {
    version: 1, mode: 'demo', workspaces: { demo: blankWorkspace(), connected: blankWorkspace() },
  };
  let connection = { connected: false };
  let operation = null;
  let startup;

  function commit(next) {
    save(next);
    state = next;
  }

  function writeWorkspace(mode, workspace, selectedMode = state.mode) {
    commit({ ...state, mode: selectedMode, workspaces: { ...state.workspaces, [mode]: workspace } });
  }

  function snapshot() {
    const { schedule, receipts, items, lastRunAt } = state.workspaces[state.mode];
    const { enabled, hour, minute } = schedule;
    return structuredClone({
      mode: state.mode,
      connection: { ...connection, ...(operation === 'connecting' ? { connecting: true } : {}) },
      schedule: { enabled, hour, minute, nextRunAt: nextSlot(schedule, now()) },
      running: operation === 'running',
      receipts,
      items,
      lastRunAt,
    });
  }

  function publish() {
    const view = snapshot();
    // A closing window should not interrupt a durable review.
    try { onUpdate(view); } catch {}
    return view;
  }

  function ready() {
    startup ??= (async () => {
      const observed = await orion.status().catch(() => null);
      connection = normalizeConnection(observed);
      const recovered = { ...state.workspaces };
      const live = recovered.connected;
      if (observed?.connected === false && (live.schedule.enabled || live.lastRunAt || live.inFlight)) {
        recovered.connected = blankWorkspace();
      }
      for (const mode of MODES) {
        const workspace = recovered[mode];
        if (workspace.inFlight) {
          recovered[mode] = finished(workspace, workspace.inFlight, now(), {
            status: 'failed', message: 'Orion Desktop closed before the review finished.', counts: {},
          });
        }
      }
      if (MODES.some((mode) => recovered[mode] !== state.workspaces[mode])) commit({ ...state, workspaces: recovered });
    })();
    return startup;
  }

  function requireIdle() {
    if (operation) throw publicError('Wait for the current Orion Desktop operation to finish.');
  }

  async function run(trigger) {
    await ready();
    if (operation) return snapshot();
    const mode = state.mode;
    const workspace = state.workspaces[mode];
    const started = now();
    const slot = trigger === 'scheduled' ? dueSlot(workspace.schedule, started) : null;
    if (trigger === 'scheduled' && (!slot || (mode === 'connected' && !connection.connected))) return snapshot();
    if (mode === 'connected' && !connection.connected) throw publicError('Connect Orion before running a workspace review.');
    const attempt = { id: randomUUID(), mode, trigger, startedAt: started.toISOString() };
    const schedule = slot ? { ...workspace.schedule, lastSlot: slot } : workspace.schedule;
    operation = 'running';
    try {
      writeWorkspace(mode, { ...workspace, schedule, inFlight: attempt });
      publish();
      let data;
      let connectionLost = false;
      try {
        data = mode === 'demo' ? demoData() : reportData(await orion.read());
      } catch {
        data = { available: [] };
        if (mode === 'connected') {
          const observed = await orion.status().catch(() => null);
          connectionLost = observed?.connected === false;
          if (observed) connection = normalizeConnection(observed);
        }
      }
      const current = state.workspaces[mode];
      if (connectionLost) {
        writeWorkspace(mode, finished(blankWorkspace(), attempt, now(), {
          status: 'failed', counts: {}, message: 'The Orion connection ended. Connect the workspace again to continue reviews.',
        }));
      } else if (data.available.length === 0) {
        writeWorkspace(mode, finished(current, attempt, now(), {
          status: 'failed', counts: {}, message: 'Orion could not read the workspace. Review items from the last successful read are still available.',
        }));
      } else {
        const partial = data.available.length < Object.keys(CATEGORIES).length;
        const reviewed = reconcile(current, data, attempt.startedAt);
        let message = mode === 'demo' ? 'Sample workspace review completed.' : 'Orion workspace review completed.';
        if (partial) message = 'Some areas were unavailable. Their existing review items were kept.';
        writeWorkspace(mode, finished({ ...current, ...reviewed }, attempt, now(), {
          status: partial ? 'partial' : 'completed', counts: data.counts, message,
        }));
      }
    } finally {
      operation = null;
      publish();
    }
    return snapshot();
  }

  return {
    async getState() {
      await ready();
      return snapshot();
    },
    runNow: () => run('manual'),
    tick: () => run('scheduled'),
    async setSchedule(input) {
      await ready();
      const { enabled, hour, minute } = input ?? {};
      if (typeof enabled !== 'boolean' || !Number.isInteger(hour) || hour < 0 || hour > 23
        || !Number.isInteger(minute) || minute < 0 || minute > 59) {
        throw publicError('Choose a valid daily review time.');
      }
      if (operation && operation !== 'running') requireIdle();
      if (state.mode === 'connected' && enabled && !connection.connected) {
        throw publicError('Connect Orion before enabling scheduled reviews.');
      }
      const workspace = state.workspaces[state.mode];
      const schedule = workspace.schedule;
      if (schedule.enabled !== enabled || schedule.hour !== hour || schedule.minute !== minute) {
        writeWorkspace(state.mode, {
          ...workspace,
          schedule: { ...schedule, enabled, hour, minute, activatedAt: enabled ? now().toISOString() : null },
        });
      }
      return publish();
    },
    async setMode(mode) {
      await ready();
      if (!MODES.includes(mode)) throw publicError('Choose Demo or Connected mode.');
      requireIdle();
      if (state.mode !== mode) commit({ ...state, mode });
      return publish();
    },
    async resolveItem(id) {
      await ready();
      if (operation && operation !== 'running') requireIdle();
      const workspace = state.workspaces[state.mode];
      const item = workspace.items.find((entry) => entry.id === id);
      if (!item) throw publicError('This review item is no longer available.');
      if (item.status === 'resolved') return snapshot();
      const items = workspace.items.map((item) => item.id === id ? { ...item, status: 'resolved' } : item);
      writeWorkspace(state.mode, { ...workspace, items });
      return publish();
    },
    async connect() {
      await ready();
      requireIdle();
      if (connection.connected) {
        if (state.mode !== 'connected') commit({ ...state, mode: 'connected' });
        return publish();
      }
      operation = 'connecting';
      try {
        writeWorkspace('connected', blankWorkspace());
        publish();
        connection = normalizeConnection(await orion.connect());
        if (connection.connected && state.mode !== 'connected') commit({ ...state, mode: 'connected' });
      } finally {
        operation = null;
        publish();
      }
      return snapshot();
    },
    async disconnect() {
      await ready();
      requireIdle();
      operation = 'disconnecting';
      try {
        writeWorkspace('connected', blankWorkspace());
        connection = normalizeConnection(await orion.disconnect());
      } finally {
        operation = null;
        publish();
      }
      return snapshot();
    },
  };
}

module.exports = { createWorkflow };
