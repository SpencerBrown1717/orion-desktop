'use strict';

(() => {
  const get = id => document.getElementById(`systems-${id}`);
  const source = window.orion;
  if (!get('sample') || !source?.getSystems) return;

  const time = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const katmaiLabels = {
    present: 'USB profile detected',
    ambiguous: 'Possible candidates',
    disconnected: 'No candidates',
    unknown: 'Inventory unavailable',
  };
  const diskSize = bytes => Number.isFinite(bytes) ? `${decimal.format(bytes / 1024 ** 3)} GiB` : 'Unavailable';
  let state;
  let busy = false;
  let error = '';
  let revision = 0;

  function formatTime(timestamp) {
    return Number.isFinite(Date.parse(timestamp)) ? time.format(new Date(timestamp)) : 'Unknown time';
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function row(title, detail) {
    const item = element('li', 'record');
    const content = element('div', 'record-content');
    content.append(element('p', 'record-title', title), element('p', 'record-detail', detail));
    item.append(content);
    return item;
  }

  function render() {
    get('sample').disabled = busy || !state;
    get('monitor').disabled = busy || !state;
    get('monitor').textContent = state?.monitoring ? 'Pause monitoring' : 'Enable monitoring';
    const samples = state?.samples ?? [];
    const latest = samples[0];
    const notice = get('notice');
    const storageWarning = latest?.alerts?.find(alert => alert.level === 'warning')?.message;
    notice.textContent = error || (state?.historyUnavailable ? 'Saved systems history could not be read.' : storageWarning || '');
    notice.dataset.tone = error || state?.historyUnavailable ? 'error' : 'info';
    notice.hidden = !notice.textContent;
    if (!state) return;
    get('monitor-status').textContent = state.monitoring ?
      `Runs every 15 minutes while Orion is open. Next snapshot ${formatTime(state.nextAt)}.` :
      'Monitoring is paused. You can take a snapshot at any time.';
    if (latest) {
      const { host, hardware: { katmai }, capturedAt } = latest;
      get('host').textContent = `Last sampled ${formatTime(capturedAt)} · ${host.hostname} · ${host.platform}/${host.arch}`;
      get('cpu').textContent = host.cpuCount;
      get('load').textContent = Number.isFinite(host.loadAverage?.[0]) ?
        `${decimal.format(host.loadAverage[0])} · 1-minute load` : 'Load average unavailable';
      get('memory').textContent = diskSize(host.memory.freeBytes);
      get('memory-total').textContent = `${diskSize(host.memory.totalBytes)} total`;
      get('disk').textContent = diskSize(host.disk?.availableBytes);
      get('disk-total').textContent = host.disk ? `${diskSize(host.disk.totalBytes)} volume total` : 'Workspace volume';
      get('katmai-status').textContent = katmaiLabels[katmai.status] ?? katmaiLabels.unknown;
      get('katmai-status').dataset.status = katmai.status === 'present' ? 'completed' :
        katmai.status === 'ambiguous' ? 'partial' : '';
      get('katmai-detail').textContent = katmai.detail;
      get('katmai-source').textContent = katmai.source ?? '';
      get('katmai-source').hidden = !katmai.source;
      get('devices').replaceChildren(...(katmai.devices ?? []).map(device => row(
        device.name, device.productId ? `USB ${device.vendorId}:${device.productId}` : `USB vendor ${device.vendorId}`,
      )));
      get('devices').hidden = !get('devices').childElementCount;
    }
    get('samples').replaceChildren(...samples.map(sample => row(formatTime(sample.capturedAt),
      `${diskSize(sample.host.disk?.availableBytes)} storage available · ${katmaiLabels[sample.hardware.katmai.status] ?? katmaiLabels.unknown}`)));
    get('samples').hidden = !samples.length;
    get('empty').hidden = Boolean(samples.length);
  }

  function update(next) {
    state = next;
    revision += 1;
    render();
  }

  async function command(action) {
    if (busy) return;
    busy = true;
    error = '';
    render();
    const startRevision = revision;
    try {
      const next = await action();
      if (startRevision === revision) update(next);
    } catch (failure) {
      error = failure?.message || 'Orion could not load systems information.';
    } finally {
      busy = false;
      render();
    }
  }

  get('sample').addEventListener('click', () => command(() => source.sampleSystems()));
  get('monitor').addEventListener('click', () => command(() => source.setSystemsMonitoring(!state.monitoring)));
  source.onSystemsUpdate(update);
  void command(() => source.getSystems());
})();
