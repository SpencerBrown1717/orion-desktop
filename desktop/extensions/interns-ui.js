'use strict';

(() => {
  const view = document.getElementById('view-interns');
  const source = window.orion;
  if (!view || !source?.internsState) return;

  const get = id => document.getElementById(`interns-${id}`);
  const text = (id, value) => { get(id).textContent = value; };
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const dateTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const pushLabels = {
    awaiting_evidence: 'Waiting for first push',
    not_started: 'Starts later',
    program_over: 'Program complete',
    ended: 'Ended early',
    on_track: 'On track',
    due: 'Push due',
    reminder_due: 'Nudge due',
    escalation_due: 'Needs a check-in',
    unavailable: 'GitHub unavailable',
  };
  const pushTones = {
    on_track: 'completed', due: 'partial', reminder_due: 'partial', escalation_due: 'failed', unavailable: 'partial',
  };
  const checkLabels = {
    observed: 'Verified a new push.',
    not_observed: 'No new push.',
    unreadable: 'Could not read GitHub activity.',
  };
  const checkDetails = {
    incomplete_coverage: 'GitHub’s activity feed covers only part of the interval.',
    github_unavailable: 'Check the GitHub CLI sign-in and repository access.',
    invalid_response: 'GitHub returned incomplete evidence.',
    program_not_started: 'Checks begin on the program start date.',
    program_over: 'This program has ended.',
  };
  const asks = {
    pilot: 'Paid pilot or purchase', trial: 'Paid first week or trial', account: 'Free account',
    meeting: 'Call with the founder', intros: 'Introductions', other: 'Other ask',
  };
  const results = { yes: 'Yes', no: 'No', pending: 'Pending' };
  const channelNames = { discord: 'Discord', slack: 'Slack' };
  const needTones = {
    escalation: 'urgent', reminder: 'attention', delivery: 'attention', github: 'attention', channel: 'attention',
    readout: 'info', recap: 'info', onboarding: 'neutral', contact: 'neutral',
  };
  const canceled = {
    superseded: 'Not posted: a new push arrived first.',
    expired: 'Not posted: Orion was closed when it was due.',
    no_channel: 'Not posted: no team channel was connected.',
    auto_post_off: 'Not posted: automatic posting is off.',
    intern_inactive: 'Not posted: the program ended.',
  };

  let firms = [];
  let firmId;
  let internId;
  let snapshot;
  let monitoring;
  let summary;
  let needs = { items: [], total: 0 };
  let channels;
  let setup = null;
  let setupRequested = false;
  let loginItem;
  let loaded = false;
  let badgesLoaded = false;
  let busy = false;
  let notice = '';
  let error = false;
  let refreshPending = false;
  let editing = false;
  let rosterFirm;
  let settingsDirty = false;
  let confirming = null;
  let confirmTimer;

  function node(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = value;
    return element;
  }

  function button(label, action, { kind = 'text', danger = false, confirmKey = null, confirmLabel = 'Confirm' } = {}) {
    const element = node('button', kind === 'text' ? 'text-button' : 'button button-secondary', label);
    element.type = 'button';
    element.disabled = busy;
    if (danger) element.classList.add('interns-danger');
    if (confirmKey && confirming === confirmKey) {
      element.textContent = confirmLabel;
      element.dataset.confirm = 'true';
    }
    element.addEventListener('click', () => {
      if (confirmKey && confirming !== confirmKey) {
        askConfirm(confirmKey);
        return;
      }
      confirming = null;
      void command(action);
    });
    return element;
  }

  function askConfirm(key) {
    confirming = key;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      confirming = null;
      render();
    }, 6000);
    render();
  }

  function today() {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  }

  function formatDay(value) {
    return value ? day.format(new Date(`${value}T12:00:00`)) : '';
  }

  function ago(value) {
    const days = Math.round((Date.now() - Date.parse(value)) / 86_400_000);
    if (Math.abs(days) < 1) {
      const hours = Math.round((Date.now() - Date.parse(value)) / 3_600_000);
      return hours < 1 ? 'just now' : relative.format(-hours, 'hour');
    }
    return relative.format(-days, 'day');
  }

  function plural(count, word) {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
  }

  function selectedFirmName() {
    return firms.find(firm => firm.id === firmId)?.name;
  }

  function selectedIntern() {
    return snapshot?.interns.find(intern => intern.id === internId);
  }

  function clearInterview() {
    get('interview-date').value = today();
    get('interview-outcome').value = '';
    get('interview-ask').value = '';
    get('interview-result').value = 'pending';
    get('interview-notes').value = '';
  }

  function setSnapshot(next, selectId = internId) {
    snapshot = next;
    const active = next?.interns.find(intern => intern.id === selectId) || next?.interns[0];
    if (internId !== active?.id) {
      clearInterview();
      editing = false;
    }
    internId = active?.id;
  }

  function showRecords(list, empty, rows) {
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    empty.hidden = Boolean(rows.length);
  }

  function record(title, detail, { notes, tone, actions = [] } = {}) {
    const row = node('li', 'record');
    if (tone) row.dataset.tone = tone;
    const body = node('div', 'record-content');
    body.append(node('p', 'record-title', title));
    if (detail) body.append(node('p', 'record-detail', detail));
    if (notes) body.append(node('p', 'record-detail interns-entry-notes', notes));
    row.append(body);
    if (actions.length) {
      const holder = node('div', 'record-actions');
      holder.append(...actions);
      row.append(holder);
    }
    return row;
  }

  // Program status: running or paused, and whether GitHub is readable.
  function renderStatus() {
    const panel = get('status');
    const running = Boolean(monitoring?.enabled);
    const people = (summary?.active ?? 0) + (summary?.upcoming ?? 0);
    get('monitor').disabled = busy || !monitoring;
    if (!monitoring) return;
    if (!running && monitoring.pausedByUser) {
      panel.dataset.tone = 'paused';
      text('status-title', 'Paused');
      text('monitor-status', 'Orion isn’t checking GitHub or posting to team chat. Reminders wait until you resume.');
    } else if (running && people) {
      panel.dataset.tone = 'live';
      text('status-title', 'Orion is running the program');
      text('monitor-status', [
        monitoring.nextAt ? `Next GitHub check ${clock.format(new Date(monitoring.nextAt))}.` : 'Checking GitHub now.',
        `${plural(summary.active, 'active intern')}${summary.upcoming ? `, ${summary.upcoming} starting soon` : ''} across ${plural(summary.firms, 'firm')}.`,
      ].join(' '));
    } else if (!people) {
      panel.dataset.tone = 'waiting';
      text('status-title', 'Ready for your first intern');
      text('monitor-status', 'Checks, nudges and Friday wraps start as soon as an intern is on the roster.');
    } else {
      panel.dataset.tone = 'paused';
      text('status-title', 'Not running');
      text('monitor-status', 'Start the program so Orion checks GitHub and posts to team chat.');
    }
    text('monitor', running ? 'Pause' : monitoring.pausedByUser ? 'Resume' : 'Start');
    text('github-setup', setupText());
    get('github-refresh').disabled = busy;
    get('login-field').hidden = !loginItem?.supported;
    get('login').checked = Boolean(loginItem?.enabled);
    get('login').disabled = busy;
  }

  function setupText() {
    if (!setup) return 'GitHub setup not checked yet.';
    const login = setup.login ? `@${setup.login}` : 'your account';
    if (setup.cli === 'missing') return 'The GitHub CLI isn’t installed. Install it (brew install gh), then run gh auth login.';
    if (setup.cli === 'signed_out') return 'The GitHub CLI is signed out. Run gh auth login in Terminal so Orion can read pushes and interview issues.';
    if (setup.cli !== 'ready') return 'Orion couldn’t run the GitHub CLI. Check that gh works in Terminal.';
    const blocked = setup.repositories.filter(repo => repo.access === 'no_access').map(repo => repo.repository);
    const unknown = setup.repositories.filter(repo => repo.access === 'unknown').map(repo => repo.repository);
    if (blocked.length) return `GitHub CLI signed in as ${login}, but that account can’t see ${blocked.join(', ')}. Add it to the repository or sign in with an account that can.`;
    if (unknown.length) return `GitHub CLI signed in as ${login}. Couldn’t confirm access to ${unknown.join(', ')}.`;
    if (!setup.repositories.length) return `GitHub CLI signed in as ${login}.`;
    const count = setup.repositories.length;
    return `GitHub CLI signed in as ${login}, with access to ${count === 1 ? 'the assigned repository' : `all ${count} assigned repositories`}.`;
  }

  function needActions(item) {
    const firm = { firmName: item.firmName };
    const dismiss = () => button('Dismiss', async () => {
      await source.internsDismiss({ ...firm, needId: item.id });
      notice = 'Dismissed.';
    });
    const openIntern = (label, then) => button(label, async () => {
      await selectFirm(item.firmName.toLowerCase(), item.internId);
      then?.();
    });
    switch (item.kind) {
      case 'escalation':
      case 'reminder':
        return [
          ...(item.email ? [button('Draft email', async () => {
            await source.internsOpenEmail({ ...firm, internId: item.internId, reminderId: item.reminderId });
            notice = 'Email draft opened in your mail app.';
          })] : [openIntern('Add email', () => { editing = true; })]),
          button('Mark handled', async () => {
            await source.internsHandle({ ...firm, reminderId: item.reminderId });
            notice = 'Marked handled.';
          }),
        ];
      case 'channel':
      case 'delivery':
        return [openIntern('Team channel', () => focusSettings()), dismiss()];
      case 'github':
        return [button('Check again', async () => {
          const result = await source.internsCheck({ ...firm, internId: item.internId });
          notice = checkDetails[result.reason] || checkLabels[result.status] || 'GitHub check finished.';
        }), dismiss()];
      case 'recap':
        return [button('Save recap', async () => {
          const saved = await source.internsSaveRecap({ ...firm, internId: item.internId });
          if (saved.saved) notice = `Saved ${saved.fileName}.`;
        }), dismiss()];
      case 'contact':
        return [openIntern('Edit intern', () => { editing = true; }), dismiss()];
      default:
        return [openIntern('Open'), dismiss()];
    }
  }

  function renderNeeds() {
    const rows = needs.items.map(item => record(item.title, item.detail, {
      tone: needTones[item.kind], notes: item.firmName, actions: needActions(item),
    }));
    showRecords(get('needs'), get('needs-empty'), rows);
    text('needs-empty', monitoring?.enabled === false
      ? 'Nothing needs you. The program is paused.'
      : 'Nothing needs you right now. Orion is running the program.');
    const count = get('needs-count');
    count.hidden = !needs.total;
    count.textContent = plural(needs.total, 'item');
    count.dataset.tone = needs.items.some(item => item.kind === 'escalation') ? 'urgent' : 'calm';
  }

  function renderBadges() {
    const badge = document.getElementById('interns-badge');
    if (badge) {
      badge.hidden = !needs.total;
      badge.textContent = String(needs.total);
    }
    const overview = document.getElementById('overview-interns-count');
    if (overview) overview.textContent = loaded || badgesLoaded ? String(needs.total) : '—';
  }

  function renderFirms() {
    const select = get('firm');
    const options = firms.map(firm => {
      const option = node('option', '', firm.name);
      option.value = firm.id;
      return option;
    });
    if (!options.length) options.push(node('option', '', loaded ? 'No firms yet' : 'Loading firms…'));
    select.replaceChildren(...options);
    if (firmId) select.value = firmId;
    select.disabled = busy || !firms.length;
    get('no-firms').hidden = !loaded || Boolean(firms.length);
    if (loaded && !firms.length) get('new-firm-details').open = true;
  }

  function internMeta(intern) {
    if (intern.phase === 'not_started') return `Starts ${formatDay(intern.startsAt)}`;
    if (intern.phase === 'ended') return `Ended ${day.format(new Date(intern.endedAt))} · ${intern.progress.inProgram}/12 interviews`;
    if (intern.phase === 'program_over') return `Readout ${formatDay(intern.readoutAt)} · ${intern.progress.inProgram}/12 interviews`;
    return `Week ${intern.week} of 3 · ${intern.progress.inProgram}/12 interviews`;
  }

  function pushLine(intern) {
    return intern.lastPush ? `Last push ${ago(intern.lastPush.observedAt)}` : 'No verified push yet';
  }

  function renderRoster() {
    const roster = snapshot?.interns ?? [];
    const firmName = selectedFirmName();
    const rows = roster.map(intern => {
      const item = node('li');
      const row = node('button', 'intern-row');
      row.type = 'button';
      row.setAttribute('aria-current', String(intern.id === internId));
      const chip = node('span', 'record-status', pushLabels[intern.pushStatus] ?? 'Unknown');
      chip.dataset.status = pushTones[intern.pushStatus] ?? 'waiting';
      row.append(node('strong', '', intern.name), chip, node('span', 'record-detail', `${internMeta(intern)} · ${pushLine(intern)}`));
      row.addEventListener('click', () => {
        setSnapshot(snapshot, intern.id);
        render();
      });
      item.append(row);
      return item;
    });
    get('roster').replaceChildren(...rows);
    get('roster').hidden = !rows.length;
    get('roster-empty').hidden = !firmName || Boolean(rows.length);
    get('add-details').hidden = !firmName;
    // Open the add form for an empty roster when a firm is shown, then leave it to the manager.
    const shown = snapshot?.firmName.toLowerCase();
    if (loaded && shown && shown === firmId && shown !== rosterFirm) {
      rosterFirm = shown;
      get('add-details').open = !rows.length;
    }
    for (const control of get('add').querySelectorAll('input, button')) control.disabled = busy;
  }

  function renderProfile(intern) {
    text('profile-title', intern.name);
    const when = intern.phase === 'not_started' ? `Starts ${formatDay(intern.startsAt)}`
      : intern.phase ? `Ran ${formatDay(intern.startsAt)} to ${formatDay(intern.readoutAt)}`
        : `Week ${intern.week} of 3 · started ${formatDay(intern.startsAt)}`;
    text('profile-meta', `${snapshot.firmName} · ${when} · Readout ${formatDay(intern.readoutAt)}`);
    const status = node('span', 'record-status', pushLabels[intern.pushStatus] ?? 'Unknown');
    status.dataset.status = pushTones[intern.pushStatus] ?? 'waiting';
    const identity = node('span', 'record-status', intern.identity === 'confirmed' ? 'GitHub user confirmed' : 'GitHub user not confirmed yet');
    identity.dataset.status = intern.identity === 'confirmed' ? 'completed' : 'waiting';
    get('profile-chips').replaceChildren(status, identity);
    text('count-total', `${intern.progress.inProgram} / 12`);
    for (const { week, count, target } of intern.progress.weeks) text(`count-week-${week}`, `${count} / ${target}`);
    text('count-asks', intern.asks.made ? `${intern.asks.made} · ${intern.asks.yes} yes` : '0');
    text('github-assignment', `${intern.repository} · @${intern.actor}`);
    text('github-push', intern.lastPush
      ? `Last verified push ${dateTime.format(new Date(intern.lastPush.observedAt))}. ${pushLabels[intern.pushStatus]}.`
      : `${pushLabels[intern.pushStatus] ?? 'Waiting for first push'}.`);
    const check = intern.lastCheck;
    const pushes = intern.pushStats.pushes;
    const stats = pushes ? `${pushes} verified ${pushes === 1 ? 'push' : 'pushes'} on ${plural(intern.pushStats.pushDays, 'day')}.` : '';
    text('github-detail', check
      ? [`Checked ${dateTime.format(new Date(check.checkedAt))}.`, checkLabels[check.status], checkDetails[check.reason] || '', stats].filter(Boolean).join(' ')
      : 'Orion checks pushes and interview issues every 15 minutes while it’s open.');
    get('github-check').disabled = busy || Boolean(intern.phase);
    const ended = intern.phase === 'ended' || intern.phase === 'program_over';
    get('end').hidden = ended;
    for (const [id, key, label] of [['end', 'end', 'End program'], ['remove', 'remove', 'Remove']]) {
      const control = get(id);
      control.disabled = busy;
      control.textContent = confirming === `${key}:${intern.id}` ? (key === 'end' ? 'Confirm end' : 'Confirm remove') : label;
      control.dataset.confirm = String(confirming === `${key}:${intern.id}`);
    }
    get('edit-toggle').textContent = editing ? 'Close edit' : 'Edit';
    get('edit-toggle').disabled = busy;
    const form = get('edit');
    if (editing && form.hidden) {
      get('edit-name').value = intern.name;
      get('edit-start').value = intern.startsAt;
      get('edit-repo').value = intern.repository;
      get('edit-login').value = intern.actor;
      get('edit-email').value = intern.email ?? '';
      get('edit-discord').value = intern.discordId ?? '';
      get('edit-slack').value = intern.slackId ?? '';
    }
    form.hidden = !editing;
    for (const control of form.querySelectorAll('input, button')) control.disabled = busy;
  }

  function renderOnboarding(intern) {
    const rows = intern.onboarding.map(step => {
      const item = node('li');
      item.dataset.done = String(step.done);
      const when = step.at ? node('span', 'step-when', day.format(new Date(step.at))) : null;
      if (!step.manual || step.auto) {
        item.append(node('span', 'check'), node('span', '', step.label));
        if (when) item.append(when);
        if (step.manual) item.title = step.step === 'github' ? 'Confirmed by the first verified push.' : 'Orion posted the welcome.';
        return item;
      }
      const label = node('label');
      const box = node('input');
      box.type = 'checkbox';
      box.checked = step.done;
      box.disabled = busy;
      box.addEventListener('change', () => {
        void command(async () => {
          setSnapshot(await source.internsOnboard({ firmName: selectedFirmName(), internId: intern.id, step: step.step, done: box.checked }));
        });
      });
      label.append(box, node('span', '', step.label));
      item.append(label);
      if (when) item.append(when);
      return item;
    });
    get('onboarding').replaceChildren(...rows);
  }

  function messageTitle(kind, week, reminder) {
    if (kind === 'welcome') return 'Welcome';
    if (kind === 'reminder') return reminder?.firstPush ? 'First-push nudge' : '72-hour nudge';
    if (kind === 'escalation') return '7-day check-in';
    if (kind === 'week_wrap') return `Week ${week} wrap`;
    if (kind === 'readout_soon') return 'Readout reminder';
    return 'Message';
  }

  function deliveryText(message) {
    const sent = Object.entries(message.channels).filter(([, entry]) => entry.status === 'sent').map(([kind]) => channelNames[kind]);
    const failed = Object.entries(message.channels).filter(([, entry]) => entry.status === 'failed')
      .map(([kind, entry]) => `${channelNames[kind]} (${entry.error})`);
    if (message.status === 'queued') {
      const at = new Date(message.nextAttemptAt);
      const verb = message.attempts ? 'Retrying' : 'Posting';
      return at.getTime() > Date.now() ? `${verb} ${dateTime.format(at)}.` : `${verb} now.`;
    }
    if (message.status === 'sent') return `Posted to ${sent.join(' and ')} ${dateTime.format(new Date(message.sentAt))}.`;
    if (message.status === 'partial') return `Posted to ${sent.join(' and ')}. Couldn’t post to ${failed.join(', ')}.`;
    if (message.status === 'failed') return `Couldn’t post to ${failed.join(', ') || 'the team channel'}.`;
    return canceled[message.reason] ?? 'Not posted.';
  }

  function reminderActions(reminder, intern) {
    if (!reminder?.actionable) return [];
    const firm = { firmName: selectedFirmName() };
    return [
      ...(intern.email ? [button('Draft email', async () => {
        await source.internsOpenEmail({ ...firm, internId: intern.id, reminderId: reminder.id });
        notice = 'Email draft opened in your mail app.';
      })] : []),
      button('Mark handled', async () => {
        setSnapshot(await source.internsHandle({ ...firm, reminderId: reminder.id }));
        notice = 'Marked handled.';
      }),
    ];
  }

  function renderMessages(intern) {
    const reminders = snapshot.reminders.filter(reminder => reminder.internId === intern.id);
    const messages = snapshot.messages.filter(message => message.internId === intern.id);
    const entries = messages.map(message => {
      const reminder = reminders.find(item => item.id === message.reminderId);
      return { at: message.createdAt, row: () => record(messageTitle(message.kind, message.week, reminder), deliveryText(message), {
        notes: message.status === 'sent' || message.status === 'partial' ? message.sentText : null,
        actions: reminderActions(reminder, intern),
      }) };
    });
    for (const reminder of reminders) {
      if (messages.some(message => message.reminderId === reminder.id)) continue;
      const state = reminder.supersededAt ? 'Closed by a new push.'
        : reminder.handledAt ? `Handled ${dateTime.format(new Date(reminder.handledAt))}.`
          : 'Not posted: no team channel was connected.';
      entries.push({ at: reminder.createdAt, row: () => record(messageTitle(reminder.kind, null, reminder), state, {
        actions: reminderActions(reminder, intern),
      }) });
    }
    entries.sort((left, right) => right.at.localeCompare(left.at));
    showRecords(get('messages'), get('messages-empty'), entries.slice(0, 12).map(entry => entry.row()));
  }

  function interviewRow(intern, interview) {
    const parts = [formatDay(interview.occurredAt)];
    if (interview.source === 'github') parts.push(`GitHub issue #${interview.issueNumber}`);
    if (interview.ask) parts.push(`${asks[interview.ask] ?? 'Ask'}: ${results[interview.askResult] ?? 'Pending'}`);
    const firm = { firmName: selectedFirmName(), internId: intern.id, interviewId: interview.id };
    const actions = [];
    if (interview.ask) {
      const select = node('select');
      select.setAttribute('aria-label', 'Ask result');
      for (const [value, label] of Object.entries(results)) {
        const option = node('option', '', label);
        option.value = value;
        select.append(option);
      }
      select.value = interview.askResult ?? 'pending';
      select.disabled = busy;
      select.addEventListener('change', () => {
        void command(async () => {
          setSnapshot(await source.internsUpdateInterview({ ...firm, askResult: select.value }));
          notice = 'Ask result saved.';
        });
      });
      actions.push(select);
    }
    if (interview.url) {
      actions.push(button('Open issue ↗', () => source.internsOpenIssue(firm)));
    }
    actions.push(button('Remove', async () => {
      setSnapshot(await source.internsRemoveInterview(firm));
      notice = 'Interview removed.';
    }, { danger: true, confirmKey: `interview:${interview.id}`, confirmLabel: 'Confirm remove' }));
    return record(interview.outcome || 'Customer interview', parts.join(' · '), { notes: interview.notes, actions });
  }

  function renderDiscovery(intern) {
    text('discovery-hint', `Interns can log each interview as a GitHub issue labeled “${snapshot.settings.interviewLabel}” in ${intern.repository}. Orion counts those automatically; you can also log one here.`);
    const sorted = [...intern.interviews].sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
    showRecords(get('interviews'), get('interviews-empty'), sorted.map(interview => interviewRow(intern, interview)));
    get('interview-result').disabled = busy || !get('interview-ask').value;
    for (const control of get('interview').querySelectorAll('input, textarea, button, select:not(#interns-interview-result)')) {
      control.disabled = busy;
    }
  }

  function renderSettings() {
    const firmName = selectedFirmName();
    get('settings-panel').hidden = !firmName || !snapshot;
    if (!firmName || !snapshot) return;
    text('settings-title', `Team channel for ${snapshot.firmName}`);
    for (const kind of ['discord', 'slack']) {
      const status = channels?.[kind];
      const row = view.querySelector(`.interns-channel[data-kind="${kind}"]`);
      row.dataset.connected = String(Boolean(status?.connected));
      text(`${kind}-status`, status?.connected ? `Connected (${status.hint.split(' · ').pop()})` : 'Not connected');
      text(`${kind}-save`, status?.connected ? 'Replace' : 'Connect');
      get(`${kind}-remove`).hidden = !status?.connected;
      for (const control of [get(`${kind}-save`), get(`${kind}-remove`), get(`${kind}-url`)]) control.disabled = busy;
    }
    get('channel-test').disabled = busy || !(channels?.discord?.connected || channels?.slack?.connected);
    if (!settingsDirty) {
      const settings = snapshot.settings;
      get('auto-post').checked = settings.autoPost;
      get('manager-name').value = settings.managerName ?? '';
      get('manager-email').value = settings.managerEmail ?? '';
      get('manager-discord').value = settings.managerDiscordId ?? '';
      get('manager-slack').value = settings.managerSlackId ?? '';
      get('cc').value = settings.ccEmails.join(', ');
      get('label').value = settings.interviewLabel;
    }
    for (const control of get('settings').querySelectorAll('input, button')) control.disabled = busy;
  }

  function render() {
    const intern = selectedIntern();
    const firmName = selectedFirmName();
    renderStatus();
    renderNeeds();
    renderBadges();
    renderFirms();
    renderRoster();
    get('empty').hidden = Boolean(intern);
    text('empty-copy', firmName ? `Add an intern to start the ${firmName} program.` : 'Add a firm to start its intern program.');
    for (const id of ['profile', 'onboarding-panel', 'messages-panel', 'discovery', 'recap-panel']) get(id).hidden = !intern;
    for (const id of ['recap-copy', 'recap-save']) get(id).disabled = busy;
    if (intern) {
      renderProfile(intern);
      renderOnboarding(intern);
      renderMessages(intern);
      renderDiscovery(intern);
    }
    renderSettings();
    get('notice').hidden = !notice;
    get('notice').dataset.tone = error ? 'error' : 'info';
    text('notice', notice);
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
      if (!quiet) await refresh();
    } catch (failure) {
      notice = failure?.message || 'Orion could not update the intern program.';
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

  async function loadFirm() {
    const requested = firmId;
    const firmName = selectedFirmName();
    const [state, links] = firmName
      ? await Promise.all([source.internsState(firmName), source.internsChannels(firmName)])
      : [null, null];
    // The manager picked another firm while this one loaded; load that one next.
    if (requested !== firmId) {
      refreshPending = true;
      return;
    }
    setSnapshot(state);
    channels = links;
  }

  async function refresh() {
    const library = await source.internsFirms();
    firms = library.firms.map(firm => ({ ...firm, id: firm.name.toLowerCase() }));
    firmId = firms.some(firm => firm.id === firmId) ? firmId : library.activeFirmName?.toLowerCase() ?? firms[0]?.id;
    if (!firms.some(firm => firm.id === firmId)) firmId = firms[0]?.id;
    await loadFirm();
    [monitoring, summary, needs, setup, loginItem] = await Promise.all([
      source.internsMonitoring(), source.internsSummary(), source.internsNeeds(), source.internsGithubStatus(),
      source.internsLoginItem(),
    ]);
    loaded = true;
    if (!setup && !setupRequested && summary.interns) {
      setupRequested = true;
      void source.internsGithubSetup().then(status => {
        setup = status;
        render();
      }).catch(() => {});
    }
  }

  async function selectFirm(nextId, selectId) {
    const firm = firms.find(option => option.id === nextId);
    if (!firm) return;
    firmId = nextId;
    settingsDirty = false;
    await loadFirm();
    if (selectId) setSnapshot(snapshot, selectId);
  }

  function focusSettings() {
    requestAnimationFrame(() => {
      get('settings-panel').scrollIntoView({ block: 'start' });
      get('settings-title').focus({ preventScroll: true });
    });
  }

  function requestRefresh() {
    if (view.hidden) {
      void refreshBadges();
      return;
    }
    if (busy) refreshPending = true;
    else void command(refresh, true);
  }

  async function refreshBadges() {
    try {
      needs = await source.internsNeeds();
      badgesLoaded = true;
      renderBadges();
    } catch {
      // The badge waits for the next update.
    }
  }

  get('firm').addEventListener('change', event => {
    const nextId = event.target.value;
    if (!firms.some(firm => firm.id === nextId)) return;
    firmId = nextId;
    settingsDirty = false;
    editing = false;
    if (busy) refreshPending = true;
    else void command(() => selectFirm(nextId), true);
  });
  get('new-firm').addEventListener('submit', event => {
    event.preventDefault();
    const firmName = get('new-firm-name').value.trim();
    void command(async () => {
      const state = await source.internsCreateFirm({ firmName });
      firmId = state.firmName.toLowerCase();
      get('new-firm').reset();
      get('new-firm-details').open = false;
      notice = `${state.firmName} added.`;
    });
  });
  get('add').addEventListener('submit', event => {
    event.preventDefault();
    const values = {
      firmName: selectedFirmName(),
      name: get('add-name').value.trim(),
      startsAt: get('add-start').value,
      repository: get('add-repo').value.trim(),
      actor: get('add-login').value.trim(),
      email: get('add-email').value.trim(),
      discordId: get('add-discord').value.trim(),
      slackId: get('add-slack').value.trim(),
    };
    void command(async () => {
      const previousIds = new Set(snapshot?.interns.map(intern => intern.id));
      const next = await source.internsAdd(values);
      setSnapshot(next, next.interns.find(intern => !previousIds.has(intern.id))?.id);
      get('add').reset();
      get('add-start').value = today();
      get('add-details').open = false;
      notice = `${values.name} is on the roster. Orion will welcome them on ${formatDay(values.startsAt)} and start checking GitHub.`;
    });
  });
  get('edit-toggle').addEventListener('click', () => {
    editing = !editing;
    render();
  });
  get('edit-cancel').addEventListener('click', () => {
    editing = false;
    render();
  });
  get('edit').addEventListener('submit', event => {
    event.preventDefault();
    const values = {
      firmName: selectedFirmName(), internId,
      name: get('edit-name').value.trim(),
      startsAt: get('edit-start').value,
      repository: get('edit-repo').value.trim(),
      actor: get('edit-login').value.trim(),
      email: get('edit-email').value.trim(),
      discordId: get('edit-discord').value.trim(),
      slackId: get('edit-slack').value.trim(),
    };
    void command(async () => {
      setSnapshot(await source.internsEdit(values));
      editing = false;
      notice = 'Intern saved.';
    });
  });
  for (const [id, key] of [['end', 'end'], ['remove', 'remove']]) {
    get(id).addEventListener('click', () => {
      const intern = selectedIntern();
      if (!intern) return;
      const confirmKey = `${key}:${intern.id}`;
      if (confirming !== confirmKey) {
        askConfirm(confirmKey);
        return;
      }
      confirming = null;
      void command(async () => {
        const input = { firmName: selectedFirmName(), internId: intern.id };
        setSnapshot(key === 'end' ? await source.internsEnd(input) : await source.internsRemove(input));
        notice = key === 'end' ? `${intern.name}'s program has ended. The recap is ready.` : `${intern.name} was removed from the roster.`;
      });
    });
  }
  get('github-check').addEventListener('click', () => {
    void command(async () => {
      const result = await source.internsCheck({ firmName: selectedFirmName(), internId });
      setSnapshot(result.snapshot);
      const imported = result.imported ? ` Counted ${plural(result.imported, 'new interview')} from GitHub.` : '';
      notice = (checkDetails[result.reason] || checkLabels[result.status] || 'GitHub check finished.') + imported;
    });
  });
  get('interview-ask').addEventListener('change', () => {
    get('interview-result').disabled = busy || !get('interview-ask').value;
  });
  get('interview').addEventListener('submit', event => {
    event.preventDefault();
    const ask = get('interview-ask').value;
    const values = {
      firmName: selectedFirmName(), internId,
      occurredAt: get('interview-date').value,
      outcome: get('interview-outcome').value.trim(),
      notes: get('interview-notes').value.trim(),
      ask,
      ...(ask ? { askResult: get('interview-result').value } : {}),
    };
    void command(async () => {
      setSnapshot(await source.internsLogInterview(values));
      clearInterview();
      notice = 'Interview logged.';
    });
  });
  get('recap-copy').addEventListener('click', () => {
    void command(async () => {
      await source.internsCopyRecap({ firmName: selectedFirmName(), internId });
      notice = 'Recap copied as Markdown.';
    });
  });
  get('recap-save').addEventListener('click', () => {
    void command(async () => {
      const saved = await source.internsSaveRecap({ firmName: selectedFirmName(), internId });
      if (saved.saved) notice = `Saved ${saved.fileName}.`;
    });
  });
  get('monitor').addEventListener('click', () => {
    void command(async () => {
      monitoring = await source.internsSetMonitoring(!monitoring.enabled);
      notice = monitoring.enabled ? 'The program is running again.' : 'The program is paused.';
    });
  });
  get('github-refresh').addEventListener('click', () => {
    void command(async () => {
      setup = await source.internsGithubSetup();
    });
  });
  get('login').addEventListener('change', () => {
    const enabled = get('login').checked;
    void command(async () => {
      loginItem = await source.internsSetLoginItem(enabled);
      notice = enabled ? 'Orion will open at login.' : 'Orion won’t open at login.';
    });
  });
  for (const kind of ['discord', 'slack']) {
    get(`${kind}-form`).addEventListener('submit', event => {
      event.preventDefault();
      const url = get(`${kind}-url`).value.trim();
      void command(async () => {
        channels = await source.internsSetChannel({ firmName: selectedFirmName(), kind, url });
        get(`${kind}-url`).value = '';
        notice = `${channelNames[kind]} connected. Send a test message to check it.`;
      });
    });
    get(`${kind}-remove`).addEventListener('click', () => {
      void command(async () => {
        channels = await source.internsSetChannel({ firmName: selectedFirmName(), kind, url: null });
        notice = `${channelNames[kind]} disconnected.`;
      });
    });
  }
  get('channel-test').addEventListener('click', () => {
    void command(async () => {
      const outcome = await source.internsTestChannel({ firmName: selectedFirmName() });
      const sent = Object.entries(outcome).filter(([, result]) => result.status === 'sent').map(([kind]) => channelNames[kind]);
      const failed = Object.entries(outcome).filter(([, result]) => result.status !== 'sent')
        .map(([kind, result]) => `${channelNames[kind]} (${result.error ?? 'not delivered'})`);
      if (failed.length) {
        error = true;
        notice = `Couldn’t post to ${failed.join(', ')}.${sent.length ? ` Posted to ${sent.join(' and ')}.` : ''}`;
      } else {
        notice = `Test message posted to ${sent.join(' and ')}.`;
      }
    });
  });
  get('settings').addEventListener('input', () => { settingsDirty = true; });
  get('settings').addEventListener('submit', event => {
    event.preventDefault();
    const values = {
      firmName: selectedFirmName(),
      autoPost: get('auto-post').checked,
      managerName: get('manager-name').value.trim(),
      managerEmail: get('manager-email').value.trim(),
      managerDiscordId: get('manager-discord').value.trim(),
      managerSlackId: get('manager-slack').value.trim(),
      ccEmails: get('cc').value,
      interviewLabel: get('label').value.trim(),
    };
    void command(async () => {
      setSnapshot(await source.internsSaveSettings(values));
      settingsDirty = false;
      notice = 'Program settings saved.';
    });
  });
  document.getElementById('overview-interns')?.addEventListener('click', () => {
    document.querySelector('nav [data-view="interns"]')?.click();
  });

  get('add-start').value = today();
  clearInterview();
  new MutationObserver(() => { if (!view.hidden) void command(refresh); }).observe(view, {
    attributes: true, attributeFilter: ['hidden'],
  });
  if (source.onInternsUpdate) source.onInternsUpdate(requestRefresh);
  setInterval(() => { if (!view.hidden && !busy) render(); }, 60_000);
  if (!view.hidden) void command(refresh);
  else void refreshBadges();
})();
