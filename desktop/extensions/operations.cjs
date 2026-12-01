'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const DAY_MS = 86_400_000;
const MAX_CSV_BYTES = 512 * 1024;
const MAX_ROWS = 250;
const MAX_RUNS = 30;
const MAX_AUDIT_EVENTS = 150;
const COLUMNS = ['company', 'contact', 'stage', 'last_contacted_at'];
const OPEN_STAGES = new Map([
  ['proposal', { waitDays: 2, priority: 0, nextAction: 'Confirm the decision date and ask what remains open.' }],
  ['qualified', { waitDays: 5, priority: 1, nextAction: 'Confirm the use case, owner, and timeline for a proposal.' }],
  ['lead', { waitDays: 7, priority: 2, nextAction: 'Review the account and draft an introductory follow-up.' }],
]);
const STAGES = new Set([...OPEN_STAGES.keys(), 'won', 'lost']);

function readCsvRecords(csv) {
  const records = [];
  let fields = [];
  let field = '';
  let state = 'start';

  function endField() {
    fields.push(field);
    if (fields.length > COLUMNS.length) throw new Error('Too many columns in a CSV record.');
    field = '';
    state = 'start';
  }

  function endRecord() {
    endField();
    if (fields.length > 1 || fields[0].trim()) records.push(fields);
    if (records.length > MAX_ROWS + 1) throw new Error(`Import up to ${MAX_ROWS} records per CSV.`);
    fields = [];
  }

  for (let index = 0; index < csv.length; index += 1) {
    const char = csv[index];
    if (state === 'quoted') {
      if (char !== '"') {
        field += char;
      } else if (csv[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        state = 'closed';
      }
      continue;
    }
    if (char === ',') {
      endField();
    } else if (char === '\r' || char === '\n') {
      endRecord();
      if (char === '\r' && csv[index + 1] === '\n') index += 1;
    } else if (char === '"' && state === 'start') {
      state = 'quoted';
    } else {
      if (char === '"' || state === 'closed') throw new Error('Malformed CSV quotes.');
      field += char;
      state = 'unquoted';
    }
  }
  if (state === 'quoted') throw new Error('A quoted CSV field is unclosed.');
  if (fields.length || state !== 'start') endRecord();
  return records;
}

function parseDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

function parsePipelineCsv(csv) {
  if (typeof csv !== 'string' || Buffer.byteLength(csv) > MAX_CSV_BYTES) {
    throw new Error('Choose a UTF-8 CSV no larger than 512 KiB.');
  }
  const [header, ...rows] = readCsvRecords(csv.replace(/^\uFEFF/, ''));
  if (header?.length !== COLUMNS.length || COLUMNS.some((column) => !header.includes(column))) {
    throw new Error(`Expected CSV columns ${COLUMNS.join(', ')}.`);
  }
  if (!rows.length) throw new Error('The CSV needs at least one pipeline record.');

  const seen = new Set();
  const columns = COLUMNS.map((column) => header.indexOf(column));
  return rows.map((row, index) => {
    const record = index + 1;
    if (row.length !== COLUMNS.length) throw new Error(`Record ${record} needs four fields.`);
    const [company, contact, rawStage, lastContactedAt] = columns.map((column) => row[column].trim());
    if ([company, contact].some((label) => !label || label.length > 160 || /[\x00-\x1f\x7f]/.test(label))) {
      throw new Error(`Record ${record} needs a company and contact of 1–160 printable characters each.`);
    }
    const stage = rawStage.toLowerCase();
    if (!STAGES.has(stage)) {
      throw new Error(`Record ${record} has an unsupported stage. Use lead, qualified, proposal, won, or lost.`);
    }
    if (lastContactedAt && !parseDate(lastContactedAt)) {
      throw new Error(`Record ${record} needs a valid last_contacted_at date (YYYY-MM-DD) or a blank field.`);
    }
    const key = JSON.stringify([company.toLowerCase(), contact.toLowerCase()]);
    if (seen.has(key)) throw new Error(`Record ${record} repeats a company and contact from the CSV.`);
    seen.add(key);
    return { company, contact, stage, lastContactedAt: lastContactedAt || null };
  });
}

function demoCsv(now = new Date()) {
  const dateAgo = (days) => new Date(now.valueOf() - days * DAY_MS).toISOString().slice(0, 10);
  return [
    COLUMNS.join(','),
    `Northstar Fabrication,Alex Rivera,proposal,${dateAgo(6)}`,
    `Cedar Robotics,Jordan Ellis,qualified,${dateAgo(11)}`,
    'Harbor Research,Morgan Lee,lead,',
    `Yarrow Systems,Casey Park,lead,${dateAgo(1)}`,
    `Juniper Works,Sam Moore,won,${dateAgo(2)}`,
  ].join('\n');
}

function buildReport(rows, time) {
  const date = time.slice(0, 10);
  const asOf = parseDate(date).valueOf();
  const openRows = rows.filter(({ stage }) => OPEN_STAGES.has(stage));
  const followUps = [];
  for (const row of openRows) {
    const { company, contact, stage, lastContactedAt } = row;
    const { waitDays, nextAction } = OPEN_STAGES.get(stage);
    const daysSinceContact = lastContactedAt
      ? (asOf - parseDate(lastContactedAt).valueOf()) / DAY_MS
      : null;
    if (daysSinceContact !== null && daysSinceContact < waitDays) continue;
    followUps.push({
      company,
      contact,
      stage,
      lastContactedAt,
      daysSinceContact,
      daysPastThreshold: daysSinceContact === null ? null : daysSinceContact - waitDays,
      nextAction,
    });
  }
  followUps.sort((left, right) => (
    OPEN_STAGES.get(left.stage).priority - OPEN_STAGES.get(right.stage).priority ||
    (right.daysPastThreshold ?? Number.MAX_SAFE_INTEGER) - (left.daysPastThreshold ?? Number.MAX_SAFE_INTEGER) ||
    left.company.localeCompare(right.company) ||
    left.contact.localeCompare(right.contact)
  ));
  return { asOf: date, total: rows.length, open: openRows.length, followUps };
}

function writeState(filename, state) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, JSON.stringify(state));
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readState(filename) {
  try {
    const state = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (state.version !== 1 || !state.settings || !Array.isArray(state.runs) || !Array.isArray(state.audit)) {
      throw new Error('Unsupported Orion operations storage format.');
    }
    return state;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {
      version: 1,
      settings: { mode: 'supervised', paused: false, intervalMinutes: null, nextRunAt: null },
      dataset: null,
      runs: [],
      audit: [],
    };
  }
}

function addAudit(state, event, at, detail) {
  state.audit.unshift({ id: randomUUID(), event, at, detail });
  state.audit.length = Math.min(state.audit.length, MAX_AUDIT_EVENTS);
}

function nextRunAt(intervalMinutes, timestamp) {
  if (intervalMinutes === null) return null;
  return new Date(Date.parse(timestamp) + intervalMinutes * 60_000).toISOString();
}

function newRun(draft, trigger, timestamp) {
  const { count, importedAt, source, name, sha256 } = draft.dataset;
  const run = {
    id: randomUUID(),
    status: 'pending_approval',
    trigger,
    createdAt: timestamp,
    dataset: { count, importedAt, source, name, sha256 },
  };
  draft.runs.unshift(run);
  draft.runs.length = Math.min(draft.runs.length, MAX_RUNS);
  addAudit(draft, 'run_requested', timestamp, `Pipeline review requested (${trigger}).`);
  if (draft.settings.mode === 'automatic') completeRun(draft, run, timestamp);
}

function completeRun(draft, run, timestamp) {
  run.report = buildReport(draft.dataset.rows, timestamp);
  run.completedAt = timestamp;
  run.status = 'completed';
  addAudit(draft, 'run_completed', timestamp, `Pipeline review produced ${run.report.followUps.length} follow-up items.`);
}

function createOperations(dataDir, { now = () => new Date(), allowSample = true } = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filename = path.join(dataDir, 'operations.json');
  let state = readState(filename);
  if (!allowSample) {
    const synthetic = state.runs.filter(run => run.dataset?.source === 'demo');
    const syntheticTimes = new Set(synthetic.flatMap(run => [run.createdAt, run.completedAt]));
    state.runs = state.runs.filter(run => run.dataset?.source !== 'demo');
    state.audit = state.audit.filter(event => !syntheticTimes.has(event.at) && !event.detail.includes('sample pipeline records'));
    if (state.dataset?.source === 'demo') state.dataset = null;
  }

  function snapshot() {
    const { settings, runs, audit } = state;
    let dataset = null;
    if (state.dataset) {
      const { count, importedAt, source, name, sha256 } = state.dataset;
      dataset = { count, importedAt, source, name, sha256 };
    }
    return structuredClone({ settings, dataset, runs, audit });
  }

  function commit(update) {
    const draft = structuredClone(state);
    update(draft, now().toISOString());
    writeState(filename, draft);
    state = draft;
    return snapshot();
  }

  function changePending(runId, update) {
    return commit((draft, timestamp) => {
      const run = draft.runs.find(({ id }) => id === runId);
      if (!run || run.status !== 'pending_approval') throw new Error('This review is no longer awaiting approval.');
      update(draft, run, timestamp);
    });
  }

  return {
    snapshot,
    importCsv(csv, { source = 'import', name } = {}) {
      if (source !== 'import' && (source !== 'demo' || !allowSample)) throw new Error('Invalid pipeline source.');
      if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\x00-\x1f\x7f/\\]/.test(name))) {
        throw new Error('Invalid pipeline filename.');
      }
      const rows = parsePipelineCsv(csv);
      return commit((draft, timestamp) => {
        const today = timestamp.slice(0, 10);
        if (rows.some(({ lastContactedAt }) => lastContactedAt && lastContactedAt > today)) {
          throw new Error('The CSV contains a last_contacted_at date in the future.');
        }
        for (const run of draft.runs.filter(({ status }) => status === 'pending_approval')) {
          run.status = 'superseded';
          run.completedAt = timestamp;
          addAudit(draft, 'run_superseded', timestamp, 'A new pipeline import replaced the input for a pending review.');
        }
        draft.dataset = {
          count: rows.length,
          importedAt: timestamp,
          source,
          name: name ?? (source === 'demo' ? 'Sample pipeline' : 'Imported pipeline'),
          sha256: createHash('sha256').update(csv).digest('hex'),
          rows,
        };
        addAudit(draft, 'pipeline_imported', timestamp, `Loaded ${rows.length} ${source === 'demo' ? 'sample' : 'CSV'} pipeline records.`);
      });
    },
    configure(changes) {
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('Invalid workflow settings.');
      const { mode, paused, intervalMinutes } = { ...state.settings, ...changes };
      if (!['supervised', 'automatic'].includes(mode)) throw new Error('Choose supervised or automatic runs.');
      if (typeof paused !== 'boolean') throw new Error('Invalid pause setting.');
      if (intervalMinutes !== null && (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 43_200)) {
        throw new Error('Schedule interval must be between 1 and 43,200 minutes, or turned off.');
      }
      if (mode === state.settings.mode && paused === state.settings.paused && intervalMinutes === state.settings.intervalMinutes) return snapshot();
      return commit((draft, timestamp) => {
        const scheduleChanged = intervalMinutes !== draft.settings.intervalMinutes || paused !== draft.settings.paused;
        draft.settings = {
          mode,
          paused,
          intervalMinutes,
          nextRunAt: paused ? null : scheduleChanged ? nextRunAt(intervalMinutes, timestamp) : draft.settings.nextRunAt,
        };
        addAudit(draft, 'settings_changed', timestamp, `Workflow ${paused ? 'paused' : 'active'} in ${mode} mode.`);
      });
    },
    requestRun() {
      if (state.settings.paused) throw new Error('Resume the workflow before running a review.');
      if (!state.dataset) throw new Error('Import a pipeline CSV before running a review.');
      if (state.runs.some(({ status }) => status === 'pending_approval')) {
        throw new Error('An existing review is awaiting approval.');
      }
      return commit((draft, timestamp) => newRun(draft, 'manual', timestamp));
    },
    approveRun(runId) {
      if (state.settings.paused) throw new Error('Resume the workflow before approving a review.');
      return changePending(runId, (draft, run, timestamp) => {
        addAudit(draft, 'run_approved', timestamp, 'Pending pipeline review approved locally.');
        completeRun(draft, run, timestamp);
      });
    },
    rejectRun(runId) {
      return changePending(runId, (draft, run, timestamp) => {
        run.status = 'rejected';
        run.completedAt = timestamp;
        addAudit(draft, 'run_rejected', timestamp, 'Pending pipeline review rejected locally.');
      });
    },
    tick() {
      const { nextRunAt: dueAt, paused } = state.settings;
      if (paused || !dueAt || Date.parse(dueAt) > now().valueOf()) return snapshot();
      return commit((draft, timestamp) => {
        draft.settings.nextRunAt = nextRunAt(draft.settings.intervalMinutes, timestamp);
        if (!draft.dataset || draft.runs.some(({ status }) => status === 'pending_approval')) {
          const detail = draft.dataset
            ? 'Scheduled review skipped while an earlier review awaits approval.'
            : 'Scheduled review skipped because no pipeline has been imported.';
          addAudit(draft, 'schedule_skipped', timestamp, detail);
          return;
        }
        newRun(draft, 'schedule', timestamp);
      });
    },
  };
}

module.exports = { createOperations, demoCsv, parsePipelineCsv };
