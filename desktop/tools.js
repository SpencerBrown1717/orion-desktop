'use strict';

(() => {
  const get = (id) => document.getElementById(id);
  const kinds = { read: 'Read only', confirm: 'Confirmation', workspace: 'Open in Orion' };
  const order = new Intl.Collator(undefined, { sensitivity: 'base' });
  const inputLimit = 4_100_000;
  const outputLimit = 64 * 1024;
  let workspaceConnected = false;
  let loaded = false;
  let loading = false;
  let failure = '';
  let catalog = [];
  let selection;
  let getArguments;
  let activeCall;
  let generation = 0;

  function element(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function title(value) {
    return value.replace(/[_-]+/g, ' ').replace(/^./, (char) => char.toLocaleUpperCase());
  }

  function execution(tool) {
    return Object.hasOwn(kinds, tool.execution) ? tool.execution : 'workspace';
  }

  function category(tool) {
    return typeof tool.category === 'string' && tool.category.trim() ? tool.category.trim() : 'Other';
  }

  function labelFor(tool) {
    return tool.title || tool.annotations?.title || title(tool.name);
  }

  function describeError(error, fallback) {
    return typeof error?.message === 'string' && error.message.trim() ? error.message.slice(0, 220) : fallback;
  }

  function clearPrivateView() {
    generation += 1;
    catalog = [];
    selection = undefined;
    activeCall = undefined;
    getArguments = undefined;
    loaded = false;
    loading = false;
    failure = '';
    get('tools-search').value = '';
    get('tools-list').replaceChildren();
    get('tools-matches').textContent = '';
    get('tools-category').replaceChildren(new Option('All categories', 'all'));
    renderSelection();
  }

  function drawGate(state) {
    const connected = state?.mode === 'connected' && state.connection?.connected;
    get('tools-layout').hidden = !connected || !loaded;
    get('tools-gate').hidden = connected && loaded;
    get('tools-retry').hidden = !connected || !failure;
    get('tools-settings').hidden = connected && !failure;
    if (connected) {
      get('tools-gate-title').textContent = failure ? 'Tools unavailable' : 'Loading tools…';
      get('tools-gate-detail').textContent = failure || 'Checking which tools your workspace can use.';
    } else {
      const signIn = !state?.connection?.connected;
      get('tools-gate-title').textContent = signIn ? 'Connect Orion to browse tools' : 'Switch to your Orion workspace';
      get('tools-gate-detail').textContent = signIn ?
        'Connect your Orion workspace in Settings to see its tools.' :
        'Select Orion workspace in Settings to browse and run its tools.';
    }
  }

  async function discover() {
    const version = generation;
    loading = true;
    failure = '';
    drawGate({ mode: 'connected', connection: { connected: true } });
    try {
      const result = await window.orion.listTools();
      if (generation !== version) return;
      if (!Array.isArray(result)) throw new Error('Orion returned an unreadable tool catalog.');
      catalog = result.filter((tool) => typeof tool?.name === 'string' && /^[\w.-]+$/.test(tool.name));
      catalog.sort((left, right) => order.compare(labelFor(left), labelFor(right)));
      const present = [...new Set(catalog.map(category))].sort(order.compare);
      for (const name of present) {
        get('tools-category').add(new Option(name, name));
      }
      loaded = true;
      renderCatalog();
      renderSelection();
    } catch (error) {
      if (generation !== version) return;
      failure = describeError(error, 'Orion could not load this workspace’s tools. Try again.');
    } finally {
      if (generation === version) {
        loading = false;
        drawGate({ mode: 'connected', connection: { connected: true } });
      }
    }
  }

  function show(state) {
    const authorized = state?.mode === 'connected' && state.connection?.connected;
    if (!authorized) {
      if (workspaceConnected) clearPrivateView();
      workspaceConnected = false;
      drawGate(state);
      return;
    }
    workspaceConnected = true;
    if (!loaded && !loading && !failure && !get('view-tools').hidden) void discover();
    else drawGate(state);
  }

  function drawKind(node, tool) {
    const kind = execution(tool);
    node.dataset.kind = kind;
    node.textContent = kinds[kind];
  }

  function renderCatalog(focusSelection = false) {
    const keyword = get('tools-search').value.toLocaleLowerCase().trim();
    const chosenGroup = get('tools-category').value;
    const groups = new Map();
    for (const tool of catalog) {
      const group = category(tool);
      const searchText = `${labelFor(tool)} ${tool.name} ${tool.description || ''}`.toLocaleLowerCase();
      if ((chosenGroup === 'all' || group === chosenGroup) && searchText.includes(keyword)) {
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(tool);
      }
    }
    const rows = [];
    let activeButton;
    let total = 0;
    for (const [group, tools] of [...groups.entries()].sort(([left], [right]) => order.compare(left, right))) {
      total += tools.length;
      const section = element('section', 'tool-group');
      section.append(element('h3', '', group));
      for (const tool of tools) {
        const button = element('button', 'tool-choice');
        button.type = 'button';
        if (selection?.name === tool.name) {
          button.setAttribute('aria-current', 'true');
          activeButton = button;
        }
        const kind = element('span', 'tool-kind');
        drawKind(kind, tool);
        button.append(element('span', '', labelFor(tool)), kind);
        button.addEventListener('click', () => selectTool(tool));
        section.append(button);
      }
      rows.push(section);
    }
    get('tools-list').replaceChildren(...rows);
    get('tools-matches').textContent = total ? `${total} ${total === 1 ? 'tool' : 'tools'}` :
      catalog.length ? 'No tools match these filters.' : 'Orion returned no tools for this workspace.';
    if (focusSelection) activeButton?.focus();
  }

  function selectTool(tool) {
    if (selection?.name === tool.name) return;
    selection = tool;
    renderCatalog(true);
    renderSelection();
  }

  function controlFor(schema, required) {
    if (Array.isArray(schema.enum) || schema.type === 'boolean' || Object.hasOwn(schema, 'const')) {
      const values = schema.enum || (Object.hasOwn(schema, 'const') ? [schema.const] : [true, false]);
      const input = element('select', '');
      input.add(new Option(required ? 'Choose a value' : 'Use default', ''));
      values.forEach((value, index) => input.add(new Option(
        typeof value === 'boolean' ? value ? 'Yes' : 'No' : String(value), String(index))));
      return { input, value: () => input.value === '' ? undefined : values[Number(input.value)] };
    }
    if ((schema.type === 'number' || schema.type === 'integer') && !schema.anyOf && !schema.oneOf) {
      const input = element('input', '');
      input.type = 'number';
      input.step = schema.type === 'integer' ? '1' : 'any';
      if (Number.isFinite(schema.minimum)) input.min = schema.minimum;
      if (Number.isFinite(schema.maximum)) input.max = schema.maximum;
      return { input, value: () => input.value === '' ? undefined : input.valueAsNumber };
    }
    if (schema.type === 'string' && !schema.anyOf && !schema.oneOf) {
      const long = Number(schema.maxLength) >= 1000;
      const input = element(long ? 'textarea' : 'input', '');
      if (!long) input.type = schema.format === 'date' ? 'date' : 'text';
      if (Number.isSafeInteger(schema.minLength)) input.minLength = schema.minLength;
      if (Number.isSafeInteger(schema.maxLength)) input.maxLength = schema.maxLength;
      return { input, value: () => input.value === '' ? undefined : input.value };
    }
    return complexInput(schema.type === 'array' ? 'JSON array' : 'JSON value');
  }

  function complexInput(placeholder) {
    const input = element('textarea', 'tool-json');
    input.placeholder = placeholder;
    input.spellcheck = false;
    input.maxLength = inputLimit;
    return {
      input,
      value: () => {
        if (!input.value.trim()) return undefined;
        try { return JSON.parse(input.value); }
        catch { throw new Error('Enter valid JSON.'); }
      },
    };
  }

  function field(context, label, technicalName, detail, control, required, index) {
    const row = element('div', 'tool-field');
    const heading = element('label', '', label);
    const input = control.input;
    input.id = `tool-input-${index}`;
    input.name = technicalName;
    input.required = required;
    heading.htmlFor = input.id;
    row.append(heading, input);
    const hint = detail || technicalName;
    if (hint) {
      const note = element('p', 'hint', hint);
      note.id = `${input.id}-hint`;
      input.setAttribute('aria-describedby', note.id);
      row.append(note);
    }
    context.append(row);
    return () => {
      try { return control.value(); }
      catch (error) {
        input.focus();
        throw new Error(`${label}: ${error.message}`);
      }
    };
  }

  function assembleForm(tool) {
    const fields = get('tool-fields');
    fields.replaceChildren();
    const schema = tool.inputSchema || {};
    const simple = schema.type === 'object' && !schema.anyOf && !schema.oneOf && !schema.allOf && !schema.$ref;
    if (!simple || schema.additionalProperties && schema.additionalProperties !== false) {
      const getJSON = field(fields, 'Arguments', '', 'Enter the tool’s arguments as a JSON object.', complexInput('{}'), false, 0);
      return () => {
        const value = getJSON() ?? {};
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Arguments must be a JSON object.');
        return value;
      };
    }
    const properties = Object.entries(schema.properties || {});
    if (!properties.length) fields.append(element('p', 'hint', 'This tool takes no inputs.'));
    const required = new Set(schema.required || []);
    const inputs = properties.map(([name, property], index) => {
      const descriptor = property || {};
      return [name, field(fields, descriptor.title || title(name), name, descriptor.description,
        controlFor(descriptor, required.has(name)), required.has(name), index)];
    });
    return () => Object.fromEntries(inputs.map(([name, read]) => [name, read()]).filter(([, value]) => value !== undefined));
  }

  function clearResult() {
    get('tool-approvals').hidden = true;
    get('tool-result').hidden = true;
    get('tool-result-content').replaceChildren();
  }

  function setStatus(text, error = false) {
    const status = get('tool-status');
    status.hidden = !text;
    status.textContent = text;
    status.dataset.error = String(error);
  }

  function renderControls() {
    get('tool-run').disabled = !!activeCall || selection?.available === false;
    get('tool-open').disabled = !!activeCall;
  }

  function renderSelection() {
    setStatus('');
    clearResult();
    get('tool-name').textContent = selection ? labelFor(selection) : 'Select a tool';
    get('tool-id').hidden = !selection;
    get('tool-id').textContent = selection?.name || '';
    get('tool-execution').hidden = !selection;
    get('tool-description').textContent = selection?.description || (selection ? '' : 'Choose a tool from the catalog to see what it can do.');
    get('tool-open').hidden = true;
    get('tool-form').hidden = true;
    get('tool-note').textContent = '';
    get('tool-fields').replaceChildren();
    if (!selection) return;
    const kind = execution(selection);
    drawKind(get('tool-execution'), selection);
    if (kind === 'workspace') {
      get('tool-note').textContent = 'Use Orion web to complete this action with its provider settings and approval controls.';
      get('tool-open').hidden = false;
    } else {
      get('tool-note').textContent = selection.available === false ? 'This tool is unavailable to this connection.' :
        kind === 'confirm' ? 'Review the exact inputs before this action runs.' : '';
      get('tool-form').hidden = false;
      get('tool-run').textContent = kind === 'confirm' ? 'Review and run' : 'Run tool';
      getArguments = assembleForm(selection);
    }
    renderControls();
  }

  function showResult(result) {
    const output = get('tool-result-content');
    output.replaceChildren();
    const display = typeof result === 'string' ? result :
      result === undefined ? 'Orion returned no result.' : JSON.stringify(result, null, 2);
    const scalar = (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value);
    const excerpt = display.slice(0, outputLimit) + (display.length > outputLimit ? '\n[Display truncated]' : '');
    if (typeof result === 'string') {
      output.append(element('p', 'tool-output-text', excerpt));
    } else {
      const fields = result && typeof result === 'object' && !Array.isArray(result) ?
        Object.entries(result).filter(([, value]) => scalar(value)) : [];
      if (fields.length) {
        const summary = element('dl', '');
        for (const [key, value] of fields.slice(0, 9)) {
          summary.append(element('dt', '', title(key)), element('dd', '', value === null ? 'Unknown' : String(value).slice(0, 500)));
        }
        output.append(summary);
      }
      const raw = element('details', '');
      const data = element('pre', 'tool-json', excerpt);
      raw.open = !fields.length;
      raw.append(element('summary', '', 'Result data'), data);
      output.append(raw);
    }
    get('tool-result').hidden = false;
  }

  function showApprovalPending(result, tool) {
    const person = get('tool-form').elements.namedItem('person_id');
    if (tool.name === 'run_next_call' && typeof result.person_id === 'string' && person instanceof HTMLInputElement) {
      person.value = result.person_id;
      setStatus('The call is waiting for owner approval. Once approved, run it again for the person shown above.');
    } else {
      setStatus('This action is waiting for the workspace owner. Open Approvals to review it.');
    }
    get('tool-approvals').hidden = false;
  }

  async function run() {
    if (!workspaceConnected || activeCall || !selection || selection.available === false || execution(selection) === 'workspace') return;
    const tool = selection;
    try {
      const args = getArguments();
      if (new TextEncoder().encode(JSON.stringify(args)).byteLength > inputLimit) throw new Error('The inputs exceed the size limit for this tool.');
      const call = { version: generation, tool };
      activeCall = call;
      renderControls();
      clearResult();
      setStatus(execution(tool) === 'confirm' ? 'Waiting for confirmation…' : 'Running tool…');
      const reply = await window.orion.runTool(tool.name, args);
      if (activeCall !== call || selection !== tool) return;
      if (reply?.canceled) {
        setStatus('Cancelled.');
        return;
      }
      const result = reply?.result;
      const failed = reply?.isError === true || typeof result?.error === 'string';
      if (!failed && result?.status === 'waiting_for_owner') showApprovalPending(result, tool);
      else setStatus(failed ? 'Orion could not complete this tool.' : 'Tool finished.', failed);
      showResult(result);
    } catch (error) {
      if (workspaceConnected && selection === tool) setStatus(describeError(error, 'Orion could not run this tool.'), true);
    } finally {
      if (activeCall?.tool === tool && activeCall?.version === generation) {
        activeCall = undefined;
        renderControls();
      }
    }
  }

  get('tools-settings').addEventListener('click', () => document.querySelector('nav [data-view="settings"]').click());
  get('tools-retry').addEventListener('click', () => { if (workspaceConnected && !loading) void discover(); });
  get('tools-search').addEventListener('input', () => renderCatalog());
  get('tools-category').addEventListener('change', () => renderCatalog());
  get('tool-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void run();
  });
  get('tool-open').addEventListener('click', () => {
    if (!workspaceConnected || !selection || execution(selection) !== 'workspace') return;
    const tool = selection;
    void window.orion.openWorkspace(tool.workspaceTarget || 'today').catch((error) => {
      if (workspaceConnected && tool === selection) setStatus(describeError(error, 'Orion could not open this workspace view.'), true);
    });
  });
  get('tool-approvals').addEventListener('click', () => {
    if (!workspaceConnected) return;
    void window.orion.openWorkspace('approvals').catch((error) => {
      if (workspaceConnected) setStatus(describeError(error, 'Orion could not open Approvals.'), true);
    });
  });
  window.orionToolbox = { show };
})();
