'use strict';

(() => {
  const get = id => document.getElementById(`firm-files-${id}`);
  const source = window.orion;
  const picker = get('select');
  if (!picker || !source?.firmFilesState) return;

  const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const nameInput = get('name');
  let state;
  let busy = false;
  let message = '';
  let tone = 'info';

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function size(bytes) {
    if (bytes < 1024) return `${decimal.format(bytes)} B`;
    if (bytes < 1024 ** 2) return `${decimal.format(bytes / 1024)} KiB`;
    return `${decimal.format(bytes / 1024 ** 2)} MiB`;
  }

  function renderFile(firmId, file) {
    const row = element('li', 'record');
    const content = element('div', 'record-content');
    content.append(
      element('p', 'record-title', file.name),
      element('p', 'record-detail', `Imported ${dateTime.format(new Date(file.importedAt))} · ${size(file.bytes)}`),
    );
    const exportButton = element('button', 'button button-secondary', 'Export');
    exportButton.type = 'button';
    exportButton.dataset.firmFileId = file.id;
    exportButton.disabled = busy;
    exportButton.setAttribute('aria-label', `Export ${file.name}`);
    exportButton.addEventListener('click', () => {
      const restoreFocus = document.activeElement === exportButton;
      void command(async () => {
        if (await source.firmFilesExport({ firmId, fileId: file.id })) message = `Exported ${file.name}.`;
      }, restoreFocus ? () => document.querySelector(`[data-firm-file-id="${CSS.escape(file.id)}"]`) : null);
    });
    row.append(content, exportButton);
    return row;
  }

  function render() {
    const firms = state?.firms ?? [];
    const active = firms.find(firm => firm.id === state.activeFirmId);
    const files = state?.files ?? [];
    const options = firms.map(firm => {
      const option = element('option', '', firm.name);
      option.value = firm.id;
      return option;
    });
    if (!options.length) {
      const placeholder = element('option', '', state ? 'No firms yet' : 'Library unavailable');
      placeholder.value = '';
      options.push(placeholder);
    }
    picker.replaceChildren(...options);
    picker.value = active?.id ?? '';
    picker.disabled = busy || !active;
    nameInput.disabled = busy || !state;
    get('submit').disabled = busy || !state;
    get('import').disabled = busy || !active;
    const notice = get('notice');
    notice.hidden = !message;
    notice.textContent = message;
    notice.dataset.tone = tone;

    const list = get('list');
    list.replaceChildren(...files.map(file => renderFile(active?.id, file)));
    list.hidden = files.length === 0;
    const empty = get('empty');
    empty.hidden = files.length > 0;
    if (!state) empty.textContent = busy ? 'Loading the file library…' : 'The file library is unavailable.';
    else if (active) empty.textContent = `Import a CSV to start the library for ${active.name}.`;
    else empty.textContent = 'Add a firm to start its library.';
  }

  async function command(action, focusTarget) {
    if (busy) return;
    busy = true;
    message = '';
    tone = 'info';
    render();
    try {
      await action();
    } catch (error) {
      message = error?.message || 'The firm file library could not complete this action.';
      tone = 'error';
    } finally {
      busy = false;
      render();
      if (focusTarget && !document.getElementById('view-firms').hidden) focusTarget()?.focus();
    }
  }

  picker.addEventListener('change', () => {
    const selected = picker.value;
    void command(async () => { state = await source.firmFilesSelect(selected); });
  });
  get('create').addEventListener('submit', event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name) {
      message = 'Enter a firm name.';
      tone = 'error';
      render();
      nameInput.focus();
      return;
    }
    void command(async () => {
      state = await source.firmFilesCreate(name);
      nameInput.value = '';
      message = `Created the ${name} library.`;
    });
  });
  get('import').addEventListener('click', () => {
    void command(async () => {
      const priorIds = new Set(state.files.map(file => file.id));
      state = await source.firmFilesAdd(state.activeFirmId);
      const file = state.files.find(item => !priorIds.has(item.id));
      if (file) message = `Imported ${file.name}.`;
    });
  });
  void command(async () => { state = await source.firmFilesState(); });
})();
