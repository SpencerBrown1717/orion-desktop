'use strict';

(() => {
  const directory = document.getElementById('view-directory');
  if (!directory) return;
  const search = document.getElementById('directory-search');
  const category = document.getElementById('directory-category');
  const results = document.getElementById('directory-results');
  const status = document.getElementById('directory-status');
  let entries = [];

  function create(tag, text, className) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function render() {
    const query = search.value.trim().toLowerCase();
    const matching = entries.filter(item => (
      (!category.value || item.category === category.value) &&
      (item.title + ' ' + item.description + ' ' + item.category + ' ' + (item.keywords ?? '')).toLowerCase().includes(query)
    ));
    status.textContent = matching.length
      ? matching.length + (matching.length === 1 ? ' tool' : ' tools')
      : 'No tools match your search.';
    results.replaceChildren(...matching.map(item => {
      const entry = create('article', null, 'panel directory-card');
      entry.append(create('h2', item.title), create('p', item.description, 'record-detail'));
      const launch = create('button', item.opensWeb ? 'Open in Orion ↗' : 'Open tool →', 'text-button');
      launch.type = 'button';
      launch.setAttribute('aria-label', 'Open ' + item.title + (item.opensWeb ? ' in Orion web' : ''));
      if (item.opensWeb) {
        launch.addEventListener('click', async () => {
          try {
            await window.orion.openDirectoryTool(item.id);
          } catch (error) {
            status.textContent = error.message;
          }
        });
      } else {
        launch.addEventListener('click', () => {
          for (const tab of document.querySelectorAll('nav [data-view]')) {
            if (tab.dataset.view === item.view) tab.click();
          }
        });
      }
      entry.append(launch);
      return entry;
    }));
  }

  search.addEventListener('input', render);
  category.addEventListener('change', render);
  window.orion.getDirectory().then(items => {
    entries = items;
    for (const name of new Set(items.map(item => item.category))) {
      const option = create('option', name);
      option.value = name;
      category.append(option);
    }
    render();
  }).catch(() => { status.textContent = 'The tool directory could not be loaded.'; });
})();
