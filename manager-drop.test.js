// Node-only interaction tests with stubbed Chrome APIs and a minimal DOM.
// Run: node tests/manager-drop.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const managerSource = fs.readFileSync(path.join(__dirname, '../src/manager/manager.js'), 'utf8');
const MANAGER_URL = 'chrome-extension://self/src/manager/manager.html';

function hook() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); }
  };
}

class Element {
  constructor(tagName = 'div') {
    this.tagName = tagName.toLowerCase();
    this.children = [];
    this.parentElement = null;
    this.className = '';
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    this.attributes = {};
    this.value = '';
    this._text = '';
    this.hidden = false;
    this.disabled = false;
    this.classList = {
      add: cls => {
        const items = new Set(this.className.split(/\s+/).filter(Boolean));
        items.add(cls);
        this.className = [...items].join(' ');
      },
      remove: cls => { this.className = this.className.split(/\s+/).filter(v => v !== cls).join(' '); },
      contains: cls => this.className.split(/\s+/).includes(cls)
    };
  }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent || '').join(''); }
  set innerHTML(value) { this._text = String(value); this.children = []; }
  append(...nodes) {
    for (const node of nodes) {
      this.children.push(node);
      node.parentElement = this;
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  setAttribute(key, value) { this.attributes[key] = value; }
  getAttribute(key) { return this.attributes[key]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, options = {}) {
    const event = {
      target: options.target || this,
      relatedTarget: options.relatedTarget || null,
      dataTransfer: options.dataTransfer,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; }
    };
    for (const fn of this.listeners[type] || []) fn(event);
    return event;
  }
  closest(selector) {
    for (let element = this; element; element = element.parentElement) {
      if (selector.startsWith('.') && element.classList.contains(selector.slice(1))) return element;
    }
    return null;
  }
  contains(element) {
    for (let node = element; node; node = node.parentElement) if (node === this) return true;
    return false;
  }
  querySelector(selector) {
    if (selector === '.stash-card.drop-target') {
      const visit = node => {
        if (node.classList.contains('stash-card') && node.classList.contains('drop-target')) return node;
        for (const child of node.children) {
          const found = visit(child);
          if (found) return found;
        }
        return null;
      };
      return visit(this);
    }
    return null;
  }
  matches(selector) { return selector === ':popover-open' ? !!this.popoverOpen : false; }
  showPopover() { this.popoverOpen = true; }
  hidePopover() { this.popoverOpen = false; }
  focus() {}
}

const ids = [
  'stash-container', 'open-tabs-list', 'open-tabs-count', 'collapseAllBtn',
  'collapseAllIcon', 'collapseAllLabel', 'notification', 'notification-message',
  'notification-undo', 'notification-dismiss', 'actions-menu', 'deleteAllBtn',
  'exportBtn', 'importBtn', 'importFile', 'import-modal', 'onetab-text',
  'searchInput', 'confirm-modal', 'settingsBtn', 'settings-modal',
  'settings-error', 'moreBtn', 'catBtn', 'openOnStartup', 'keepAfterRestore',
  'restoreInNewWindow', 'skipDuplicates', 'editOnDoubleClick'
];

function dragTransfer(entries = {}) {
  return {
    data: { ...entries },
    types: Object.keys(entries),
    setData(type, value) { this.data[type] = value; this.types = Object.keys(this.data); },
    getData(type) { return this.data[type] || ''; }
  };
}

function defaultStash(id = 'saved') {
  return { id, type: 'group', title: 'Work', color: 'blue', tabs: [{ title: 'Existing', url: 'https://old.test/' }] };
}
function tab(id, url, title = url, active = false) {
  return { id, windowId: 1, url, title, active, pinned: false };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function flush() { for (let i = 0; i < 5; i++) await tick(); }

async function makeEnvironment({ initialTabs, initialStashes = [defaultStash()], skipDuplicates = false, failSave = false, collapsedIds = [] }) {
  const byId = Object.fromEntries(ids.map(id => [id, new Element()]));
  byId.searchInput.value = '';
  const document = {
    body: new Element('body'),
    visibilityState: 'visible',
    getElementById(id) { return byId[id] || null; },
    createElement(tagName) { return new Element(tagName); },
    createTextNode(text) { const node = new Element('#text'); node.textContent = text; return node; },
    addEventListener() {},
    querySelector() { return null; }
  };
  let tabs = initialTabs.map(t => ({ ...t }));
  const removed = [];
  const created = [];
  let nextId = 1000;
  let lock = Promise.resolve();
  const db = { stashedItems: structuredClone(initialStashes), collapsedStashIds: collapsedIds, skipDuplicates };
  const changed = hook();
  const tabHooks = Object.fromEntries(
    ['onCreated', 'onUpdated', 'onRemoved', 'onMoved', 'onAttached', 'onDetached', 'onActivated']
      .map(key => [key, hook()])
  );
  const chrome = {
    runtime: { getURL: path => `chrome-extension://self/${path}`, onMessage: hook() },
    sidePanel: { close: async () => {} },
    windows: { getCurrent: async () => ({ id: 1 }) },
    storage: {
      onChanged: changed,
      local: {
        async get(defaults) {
          const keys = typeof defaults === 'string' ? [defaults] : Object.keys(defaults);
          return Object.fromEntries(keys.map(key => [key,
            structuredClone(Object.hasOwn(db, key) ? db[key] : defaults[key])
          ]));
        },
        async set(values) {
          if (failSave && Object.hasOwn(values, 'stashedItems')) throw new Error('Storage unavailable');
          for (const [key, value] of Object.entries(values)) db[key] = structuredClone(value);
          changed.emit(Object.fromEntries(Object.keys(values).map(key => [key, { newValue: db[key] }])), 'local');
        }
      }
    },
    tabs: {
      ...tabHooks,
      getCurrent: async () => null,
      async query(filter) {
        return structuredClone(tabs.filter(t =>
          (filter.windowId === undefined || t.windowId === filter.windowId) &&
          (filter.active === undefined || t.active === filter.active)
        ));
      },
      async get(id) {
        const found = tabs.find(t => t.id === id);
        if (!found) throw new Error('No such tab');
        return structuredClone(found);
      },
      async create(options) {
        const newTab = tab(nextId++, options.url || 'chrome://newtab/');
        tabs.push(newTab);
        created.push(newTab.id);
        tabHooks.onCreated.emit(newTab);
        return structuredClone(newTab);
      },
      async remove(id) {
        assert(tabs.some(t => t.id === id), 'must only remove an existing tab');
        removed.push(id);
        tabs = tabs.filter(t => t.id !== id);
        tabHooks.onRemoved.emit(id);
      }
    }
  };
  const context = vm.createContext({
    document, chrome, navigator: { locks: {
      request(name, fn) {
        const current = lock.then(() => fn());
        lock = current.catch(() => {});
        return current;
      }
    } },
    crypto: { randomUUID: () => `token-${Math.random()}` },
    URL, structuredClone, setTimeout, clearTimeout, console
  });
  vm.runInContext(managerSource, context, { filename: 'manager.js' });
  await flush();
  const list = byId['open-tabs-list'];
  const container = byId['stash-container'];
  return {
    db, removed, created, list, container, byId, context,
    get tabs() { return tabs; },
    get card() { return container.children.find(child => child.classList.contains('stash-card')); },
    async dragOpen(title = 'First') {
      const row = list.children.find(child => child.title === title);
      assert(row, `open tab ${title} should be displayed`);
      const transfer = dragTransfer();
      row.dispatch('dragstart', { dataTransfer: transfer });
      const dragover = container.dispatch('dragover', { target: this.card, dataTransfer: transfer });
      assert(dragover.defaultPrevented, 'drop target must accept the tab');
      assert(this.card.classList.contains('drop-target'), 'drop target should be highlighted');
      const drop = container.dispatch('drop', { target: this.card, dataTransfer: transfer });
      assert(drop.defaultPrevented);
      await flush();
    },
    async dropUrl(url) {
      const transfer = dragTransfer({ 'text/uri-list': url });
      const dragover = container.dispatch('dragover', { target: this.card, dataTransfer: transfer });
      assert(dragover.defaultPrevented);
      assert.equal(transfer.dropEffect, 'copy');
      container.dispatch('drop', { target: this.card, dataTransfer: transfer });
      await flush();
    },
    setTabUrl(id, url) { tabs.find(t => t.id === id).url = url; }
  };
}

async function run() {
  let env = await makeEnvironment({
    initialTabs: [tab(11, 'https://same.test/', 'First', true), tab(12, 'https://same.test/', 'Second'),
      tab(13, MANAGER_URL, 'Stasher'), tab(14, 'chrome://newtab/', 'New tab')]
  });
  assert.equal(env.list.children.length, 2, 'exclude manager and unsupported tabs');
  await env.dragOpen();
  assert.equal(env.db.stashedItems[0].tabs.at(-1).title, 'First');
  assert.deepEqual(env.removed, [11], 'only the dragged tab ID should close');
  assert(env.tabs.some(t => t.id === 12), 'same-URL tab should stay open');
  assert.equal(env.byId['open-tabs-count'].textContent, '(1)');

  env = await makeEnvironment({
    initialTabs: [tab(11, 'https://old.test/', 'First', true)],
    skipDuplicates: true
  });
  await env.dragOpen();
  assert.equal(env.db.stashedItems[0].tabs.length, 1);
  assert.deepEqual(env.removed, []);
  assert.match(env.byId['notification-message'].textContent, /Skip duplicate tabs/);

  env = await makeEnvironment({ initialTabs: [tab(11, 'https://new.test/', 'First', true)] });
  await env.dropUrl('https://new.test/');
  assert.equal(env.db.stashedItems[0].tabs.at(-1).title, 'First');
  assert.deepEqual(env.removed, [], 'external link drop should only save a copy');
  await env.dropUrl('javascript:alert(1)');
  assert.equal(env.db.stashedItems[0].tabs.length, 2, 'reject disallowed schemes');

  env = await makeEnvironment({ initialTabs: [tab(11, 'https://first.test/', 'First', true)] });
  const row = env.list.children[0];
  const transfer = dragTransfer();
  row.dispatch('dragstart', { dataTransfer: transfer });
  env.setTabUrl(11, 'https://other.test/');
  env.container.dispatch('drop', { target: env.card, dataTransfer: transfer });
  await flush();
  assert.equal(env.db.stashedItems[0].tabs.length, 1, 'do not save a page that navigated');
  assert.deepEqual(env.removed, [], 'do not close a tab that navigated');

  env = await makeEnvironment({ initialTabs: [tab(11, 'https://first.test/', 'First', true)] });
  await env.dragOpen();
  assert.deepEqual(env.removed, [11]);
  assert.equal(env.created.length, 1, 'keep the window alive before closing its last tab');
  assert.equal(env.tabs.length, 1);

  env = await makeEnvironment({ initialTabs: [tab(11, 'https://first.test/', 'First', true)], failSave: true });
  await env.dragOpen();
  assert.equal(env.db.stashedItems[0].tabs.length, 1);
  assert.deepEqual(env.removed, [], 'failed storage must never close the tab');

  env = await makeEnvironment({
    initialTabs: [tab(11, 'https://first.test/', 'First', true)],
    initialStashes: [{ ...defaultStash(), tabs: Array.from({ length: 500 }, (_, i) => ({ title: String(i), url: `https://old.test/${i}` })) }]
  });
  await env.dragOpen();
  assert.equal(env.db.stashedItems[0].tabs.length, 500);
  assert.deepEqual(env.removed, []);

  env = await makeEnvironment({ initialTabs: [tab(11, 'https://first.test/', 'First', true)] });
  const actions = env.card.children[0].children.find(child => child.classList.contains('card-actions'));
  const addButton = actions.children[0];
  assert.match(addButton.getAttribute('aria-label'), /Add active tab/);
  await addButton.onclick();
  assert.equal(env.db.stashedItems[0].tabs.at(-1).url, 'https://first.test/');
  assert.deepEqual(env.removed, [11], 'plus button should use the same safe stash behavior');

  env = await makeEnvironment({ initialTabs: [tab(11, 'https://first.test/', 'First', true), tab(12, 'https://second.test/', 'Second')] });
  await Promise.all([
    vm.runInContext('stashOpenTab("saved", {tabId:11, windowId:1, url:"https://first.test/"})', env.context),
    vm.runInContext('stashOpenTab("saved", {tabId:12, windowId:1, url:"https://second.test/"})', env.context)
  ]);
  assert.equal(env.db.stashedItems[0].tabs.length, 3, 'serial storage updates must preserve both drops');

  env = await makeEnvironment({
    initialTabs: [tab(11, 'https://first.test/', 'First', true)],
    initialStashes: [defaultStash(23)]
  });
  await env.dragOpen();
  assert.equal(env.db.stashedItems[0].tabs.length, 2, 'legacy numeric stash ID should remain addressable');

  env = await makeEnvironment({
    initialTabs: [tab(11, 'https://first.test/', 'First', true)],
    collapsedIds: ['saved']
  });
  assert(env.card.classList.contains('collapsed'));
  await env.dragOpen();
  assert.equal(env.db.stashedItems[0].tabs.length, 2, 'collapsed stash should still accept drops');

  env = await makeEnvironment({ initialTabs: [tab(11, 'https://first.test/', 'First', true)] });
  const forged = dragTransfer({
    'application/x-stasher-open-tab': 'not-a-local-drag',
    'text/uri-list': 'https://first.test/'
  });
  env.container.dispatch('drop', { target: env.card, dataTransfer: forged });
  await flush();
  assert.equal(env.db.stashedItems[0].tabs.length, 1, 'forged tab token cannot fall back to a URL drop');
  assert.deepEqual(env.removed, []);

  console.log('PASS: drag/drop, duplicate checks, URL validation, races, last tab, storage failure, capacity, plus button, concurrent saves, collapsed stashes, forged token, legacy IDs');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
