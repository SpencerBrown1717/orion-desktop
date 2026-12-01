'use strict';

(() => {
  const view = document.getElementById('view-interns');
  const source = window.orion;
  if (!view || !source?.internsState) return;

  const get = id => document.getElementById(`interns-${id}`);
  const text = (id, value) => { get(id).textContent = value; };
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const pushLabels = {
    awaiting_evidence: 'Waiting for a verified push',
    not_started: 'Program starts later',
    program_over: 'Program ended',
    on_track: 'On track',
    due: 'Push due',
    reminder_due: 'Reminder due',
    escalation_due: 'Escalation due',
    unavailable: 'GitHub activity unavailable',
  };
  const checkLabels = {
    observed: 'Verified a matching push.',
    not_observed: 'No matching push was observed.',
    unreadable: 'Could not read GitHub activity.',
  };
  const checkDetails = {
    incomplete_coverage: 'Available GitHub events cover only part of the interval.',
    github_unavailable: 'Check GitHub CLI sign-in and repository access.',
    invalid_response: 'GitHub returned incomplete event evidence.',
    program_not_started: 'GitHub checks begin on the program start date.',
    program_over: 'This intern program has ended.',
  };
  let firms = [];
  let firmId;
  let internId;
  let snapshot;
  let monitoring;
  let loaded = false;
  let busy = false;
  let notice = '';
  let error = false;
  let refreshPending = false;

  function node(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = value;
    return element;
  }

  function selectOptions(select, options, value, fallback) {
    const rows = options.map(option => {
      const element = node('option', '', option.name);
      element.value = option.id;
      return element;
    });
    if (!rows.length) rows.push(node('option', '', fallback));
    select.replaceChildren(...rows);
    if (value) select.value = value;
  }

  function today() {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  }

  function clearInterview() {
    get('interview-date').value = today();
    get('interview-outcome').value = '';
    get('interview-notes').value = '';
  }

  function selectedFirmName() {
    return firms.find(firm => firm.id === firmId)?.name;
  }

  function setSnapshot(next, selectId = internId) {
    snapshot = next;
    const active = next?.interns.find(intern => intern.id === selectId) || next?.interns[0];
    if (internId !== active?.id) clearInterview();
    internId = active?.id;
  }

  function record(title, detail, notes) {
    const row = node('li', 'record');
    const body = node('div', 'record-content');
    body.append(node('p', 'record-title', title), node('p', 'record-detail', detail));
    if (notes) body.append(node('p', 'record-detail interns-entry-notes', notes));
    row.append(body);
    return row;
  }

  function renderReminder(reminder) {
    const acknowledged = reminder.handledAt && `Acknowledged ${dateTime.format(new Date(reminder.handledAt))}`;
    const superseded = reminder.supersededAt && `Closed ${dateTime.format(new Date(reminder.supersededAt))}`;
    const row = record(
      reminder.kind === 'escalation' ? 'Seven-day escalation' : '72-hour push reminder',
      acknowledged || superseded || (reminder.actionable ? 'Due ' : 'Recorded for ') + dateTime.format(new Date(reminder.dueAt)),
    );
    if (reminder.actionable) {
      const button = node('button', 'button button-secondary', 'Acknowledge');
      button.type = 'button';
      button.disabled = busy;
      button.addEventListener('click', () => {
        void command(async () => {
          setSnapshot(await source.internsHandle({ firmName: selectedFirmName(), reminderId: reminder.id }));
          notice = 'Reminder acknowledged.';
        });
      });
      row.append(button);
    }
    return row;
  }

  function showRecords(kind, rows) {
    get(kind).replaceChildren(...rows);
    get(kind).hidden = !rows.length;
    get(`${kind}-empty`).hidden = Boolean(rows.length);
  }

  function renderProgram(intern) {
    const standards = snapshot.standards;
    text('profile-title', intern.name);
    const start = date.format(new Date(`${intern.startsAt}T00:00:00`));
    const readout = intern.readoutAt ? ` · Readout ${date.format(new Date(`${intern.readoutAt}T00:00:00`))}` : '';
    text('profile-start', `Program start ${start}${readout}`);
    text('count-total', `${intern.progress.inProgram} / ${standards.interviewsGoal}`);
    for (const { week, count, target } of intern.progress.weeks) text(`count-week-${week}`, `${count} / ${target}`);
    text('github-assignment', `${intern.repository} · @${intern.actor}`);
    text('github-push', intern.lastPush
      ? `Last verified push ${dateTime.format(new Date(intern.lastPush.observedAt))} · ${pushLabels[intern.pushStatus]}`
      : pushLabels[intern.pushStatus] || 'Waiting for a verified push');
    const check = intern.lastCheck;
    const checkDetail = check ? checkDetails[check.reason] || '' : '';
    text('github-detail', check
      ? [`Checked ${dateTime.format(new Date(check.checkedAt))}.`, checkLabels[check.status], checkDetail].filter(Boolean).join(' ')
      : 'Check push events for the assigned repository and username using your GitHub CLI sign-in.');
    showRecords('interviews', intern.interviews.map(interview => record(
      interview.outcome || 'Customer interview', date.format(new Date(`${interview.occurredAt}T00:00:00`)), interview.notes,
    )));
    showRecords('reminders', snapshot.reminders.filter(reminder => reminder.internId === intern.id).map(renderReminder));
  }

  function render() {
    const roster = snapshot?.interns ?? [];
    const intern = roster.find(person => person.id === internId);
    const firmName = selectedFirmName();
    selectOptions(get('firm'), firms, firmId, loaded ? 'No local firms' : 'Loading firms…');
    selectOptions(get('person'), roster, internId, 'No interns yet');
    get('firm').disabled = busy || !firms.length;
    get('person').disabled = busy || !roster.length;
    get('person-field').hidden = !roster.length;
    get('no-firms').hidden = !loaded || Boolean(firms.length);
    get('add').hidden = !firmName;
    get('empty').hidden = Boolean(intern);
    text('empty-copy', firmName ? `Add an intern to start the ${firmName} roster.` : 'Choose a local firm to view its program.');
    for (const id of ['profile', 'discovery', 'reminders-panel']) get(id).hidden = !intern;
    for (const control of view.querySelectorAll('.interns-form input, .interns-form textarea, .interns-form button')) {
      control.disabled = busy;
    }
    get('github-check').disabled = busy;
    get('monitor-panel').hidden = !firmName || !monitoring;
    get('monitor').disabled = busy;
    if (monitoring) {
      text('monitor', monitoring.enabled ? 'Pause checks' : 'Enable checks');
      text('monitor-status', monitoring.enabled && monitoring.nextAt
        ? `Next check ${dateTime.format(new Date(monitoring.nextAt))}. Reminders are recorded on this computer.`
        : 'Scheduled GitHub checks run while Orion is open. Reminders are recorded on this computer.');
    }
    get('notice').hidden = !notice;
    get('notice').dataset.tone = error ? 'error' : 'info';
    text('notice', notice);
    if (intern) renderProgram(intern);
  }

  async function command(action, quiet = false) {
    if (busy) return;
    busy = true;
    if (!quiet) {
      notice = '';
      error = false;
    }
    render();
    try {
      await action();
    } catch (failure) {
      notice = failure?.message || 'Orion could not load the intern program.';
      error = true;
    } finally {
      busy = false;
      render();
      if (refreshPending) {
        refreshPending = false;
        requestRefresh();
      }
    }
  }

  async function refresh() {
    const library = await source.internsFirms();
    firms = library.firms.map(firm => ({ ...firm, id: firm.name.toLowerCase() }));
    firmId = firms.some(firm => firm.id === firmId) ? firmId : library.activeFirmName?.toLowerCase() ?? firms[0]?.id;
    const firmName = selectedFirmName();
    setSnapshot(firmName ? await source.internsState(firmName) : null);
    if (source.internsMonitoring) monitoring = await source.internsMonitoring();
    loaded = true;
  }

  function requestRefresh() {
    if (view.hidden) return;
    if (busy) refreshPending = true;
    else void command(refresh, true);
  }

  get('firm').addEventListener('change', event => {
    const nextId = event.target.value;
    void command(async () => {
      const firm = firms.find(option => option.id === nextId);
      if (!firm) return;
      const next = await source.internsState(firm.name);
      firmId = nextId;
      setSnapshot(next);
    });
  });
  get('person').addEventListener('change', event => {
    setSnapshot(snapshot, event.target.value);
    render();
  });
  get('add').addEventListener('submit', event => {
    event.preventDefault();
    const values = {
      firmName: selectedFirmName(),
      name: get('add-name').value.trim(),
      startsAt: get('add-start').value,
      repository: get('add-repo').value.trim(),
      actor: get('add-login').value.trim(),
    };
    void command(async () => {
      const previousIds = new Set(snapshot?.interns.map(intern => intern.id));
      const next = await source.internsAdd(values);
      setSnapshot(next, next.interns.find(intern => !previousIds.has(intern.id))?.id);
      get('add').reset();
      get('add-start').value = today();
      notice = 'Intern added to the roster.';
    });
  });
  get('interview').addEventListener('submit', event => {
    event.preventDefault();
    const values = {
      firmName: selectedFirmName(), internId,
      occurredAt: get('interview-date').value,
      outcome: get('interview-outcome').value.trim(),
      notes: get('interview-notes').value.trim(),
    };
    void command(async () => {
      setSnapshot(await source.internsLogInterview(values));
      clearInterview();
      notice = 'Interview logged.';
    });
  });
  get('github-check').addEventListener('click', () => {
    void command(async () => {
      const result = await source.internsCheck({ firmName: selectedFirmName(), internId });
      setSnapshot(result.snapshot);
      notice = checkDetails[result.reason] || checkLabels[result.status] || 'GitHub check finished.';
    });
  });
  get('monitor').addEventListener('click', () => {
    void command(async () => { monitoring = await source.internsSetMonitoring(!monitoring.enabled); });
  });

  get('add-start').value = today();
  clearInterview();
  new MutationObserver(() => { if (!view.hidden) void command(refresh); }).observe(view, {
    attributes: true, attributeFilter: ['hidden'],
  });
  if (source.onInternsUpdate) source.onInternsUpdate(requestRefresh);
  else setInterval(() => { if (monitoring?.enabled) requestRefresh(); }, 30_000);
  if (!view.hidden) void command(refresh);
})();
