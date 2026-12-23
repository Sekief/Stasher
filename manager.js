// Manager-page controller. Storage is the source of truth; this page redraws from
// it after every mutation so other extension contexts stay in sync.

// Keep one manager visible per window; only panels answer visibility checks.
Promise.all([chrome.tabs.getCurrent(), chrome.windows.getCurrent()]).then(async ([tab, window]) => {
  const hideSidePanel = () => chrome.sidePanel.close?.({ windowId: window.id }).catch(() => {});
  if (tab) {
    const hidePanelWhenVisible = () => {
      if (document.visibilityState === 'visible') hideSidePanel();
    };
    document.addEventListener('visibilitychange', hidePanelWhenVisible);
    hidePanelWhenVisible();
    return;
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'is-side-panel-visible' && message.windowId === window.id) {
      sendResponse(document.visibilityState === 'visible');
    }
  });
  // Opening a panel beside an already selected manager should keep the manager.
  const [activeTab] = await chrome.tabs.query({ windowId: window.id, active: true });
  if (activeTab?.url === chrome.runtime.getURL('src/manager/manager.html')) hideSidePanel();
}).catch(error => console.error('Error identifying Stasher side panel:', error));

// Constants and Configuration
const CONFIG = {
  STORAGE_KEY: 'stashedItems',
  CHROME_COLORS: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'],
  UNDO_TIMEOUT_MS: 5000,
  NOTIFICATION_TIMEOUT_MS: 3000,
  MAX_TITLE_LENGTH: 200,
  MAX_IMPORT_BYTES: 1024 * 1024,
  MAX_IMPORT_ITEMS: 1000,
  MAX_TABS_PER_STASH: 500,
  ALLOWED_SCHEMES: ['http:', 'https:', 'chrome-extension:'],
  OPEN_TAB_DRAG_TYPE: 'application/x-stasher-open-tab'
};
const MANAGER_URL = chrome.runtime.getURL('src/manager/manager.html');

const PREFERENCE_DEFAULTS = {
  openOnStartup: false,
  keepAfterRestore: false,
  restoreInNewWindow: false,
  skipDuplicates: false,
  editOnDoubleClick: false
};

// State Management
const state = {
  items: null,
  collapsedIds: new Set(),
  loadRevision: 0,
  undoStack: [],
  notificationTimeout: null,
  preferences: null,
  preferencesRevision: 0,
  savingPreferences: new Set(),
  draggedOpenTab: null,
  savingOpenTabIds: new Set(),
  openTabsRevision: 0
};

// Storage Helpers
const getStashItems = async () => {
  const result = await chrome.storage.local.get({ [CONFIG.STORAGE_KEY]: [] });
  if (!Array.isArray(result[CONFIG.STORAGE_KEY])) throw new Error('Invalid stash storage');
  return result[CONFIG.STORAGE_KEY];
};

const getPreferences = async () => {
  const values = await chrome.storage.local.get(PREFERENCE_DEFAULTS);
  return Object.fromEntries(Object.keys(PREFERENCE_DEFAULTS).map(key => [key, values[key] === true]));
};

// The same lock used by the service worker prevents concurrent read-modify-write updates.
const updateStashItems = (updater) => navigator.locks.request('stasher-storage', async () => {
  const items = await getStashItems();
  const updated = await updater(items);
  if (Array.isArray(updated)) {
    await chrome.storage.local.set({ [CONFIG.STORAGE_KEY]: updated });
  }
  return updated;
});

function isAllowedTabUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    return CONFIG.ALLOWED_SCHEMES.includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function safeColor(color) {
  return CONFIG.CHROME_COLORS.includes(color) ? color : 'grey';
}

function getSplitPairs(tabs) {
  const splitViews = new Map();
  tabs.forEach((tab, index) => {
    if (!isAllowedTabUrl(tab?.url) || !Number.isSafeInteger(tab.splitViewId) || tab.splitViewId < 0) return;
    if (!splitViews.has(tab.splitViewId)) splitViews.set(tab.splitViewId, []);
    splitViews.get(tab.splitViewId).push(index);
  });
  return [...splitViews.values()].filter(indices => indices.length === 2 && indices[1] === indices[0] + 1);
}

// DOM Elements
const elements = {
  container: document.getElementById('stash-container'),
  openTabsList: document.getElementById('open-tabs-list'),
  openTabsCount: document.getElementById('open-tabs-count'),
  collapseAllBtn: document.getElementById('collapseAllBtn'),
  collapseAllIcon: document.getElementById('collapseAllIcon'),
  collapseAllLabel: document.getElementById('collapseAllLabel'),
  notification: document.getElementById('notification'),
  notificationMessage: document.getElementById('notification-message'),
  undoBtn: document.getElementById('notification-undo'),
  dismissNotificationBtn: document.getElementById('notification-dismiss'),
  actionsMenu: document.getElementById('actions-menu'),
  deleteAllBtn: document.getElementById('deleteAllBtn'),
  exportBtn: document.getElementById('exportBtn'),
  importBtn: document.getElementById('importBtn'),
  importFile: document.getElementById('importFile'),
  importModal: document.getElementById('import-modal'),
  oneTabText: document.getElementById('onetab-text'),
  searchInput: document.getElementById('searchInput'),
  confirmModal: document.getElementById('confirm-modal'),
  settingsBtn: document.getElementById('settingsBtn'),
  settingsModal: document.getElementById('settings-modal'),
  settingsError: document.getElementById('settings-error'),
  moreBtn: document.getElementById('moreBtn')
};
const preferenceInputs = Object.fromEntries(Object.keys(PREFERENCE_DEFAULTS)
  .map(key => [key, document.getElementById(key)]));

const iconMarkup = (name) =>
  `<svg class="ui-icon" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;

// Initial Load
loadStashes();
refreshOpenTabs();

// Listen for local storage changes to update UI
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace !== 'local') return;
  if (changes[CONFIG.STORAGE_KEY] || changes.collapsedStashIds) loadStashes();
  for (const [key, input] of Object.entries(preferenceInputs)) {
    if (!changes[key]) continue;
    state.preferencesRevision++;
    if (state.preferences) {
      state.preferences[key] = changes[key].newValue === true;
      input.checked = state.preferences[key];
    }
  }
});

// Setup Event Listeners
setupEventListeners();

async function loadStashes(items) {
  const revision = items ? state.loadRevision : ++state.loadRevision;
  try {
    // Rebuild instead of patching individual cards so storage changes from any
    // extension context produce one consistent view.
    if (!items) {
      const values = await chrome.storage.local.get({ [CONFIG.STORAGE_KEY]: [], collapsedStashIds: [] });
      if (revision !== state.loadRevision) return;
      items = Array.isArray(values[CONFIG.STORAGE_KEY]) ? values[CONFIG.STORAGE_KEY] : [];
      state.collapsedIds = new Set(Array.isArray(values.collapsedStashIds) ? values.collapsedStashIds : []);
      state.items = items;
      elements.collapseAllBtn.disabled = items.length === 0;
      const collapse = items.some(item => !state.collapsedIds.has(item.id));
      elements.collapseAllIcon.setAttribute('href', collapse ? '#icon-collapse-all' : '#icon-expand-all');
      elements.collapseAllLabel.textContent = collapse ? 'Collapse all stashes' : 'Expand all stashes';
    }
    const focusedHeader = document.activeElement?.closest('.card-header')?.id;
    elements.container.innerHTML = '';

    const visibleItems = rankStashesByQuery(items, elements.searchInput.value);
    if (visibleItems.length === 0) {
      const p = document.createElement('p');
      p.className = 'empty-state';
      p.textContent = items.length ? 'No stashes match your search.' : 'No tabs stashed yet.';
      elements.container.appendChild(p);
      return;
    }

    elements.container.append(...visibleItems.map(createStashCard));
    if (focusedHeader) document.getElementById(focusedHeader)?.firstElementChild?.focus();

  } catch (error) {
    if (revision !== state.loadRevision) return;
    console.error("Error loading stashes:", error);
    const p = document.createElement('p');
    p.className = 'error-state';
    p.textContent = 'Error loading content.';
    elements.container.appendChild(p);
  }
}

function rankStashesByQuery(items, query) {
  const normalizedQuery = String(query || '').trim().toLocaleLowerCase();
  if (!normalizedQuery) return items;

  const matches = value =>
    typeof value === 'string' && value.toLocaleLowerCase().includes(normalizedQuery);
  const ranked = [[], [], []];

  for (const item of items) {
    const tabs = Array.isArray(item?.tabs) ? item.tabs : [];
    if (matches(item?.title)) ranked[0].push(item);
    else if (tabs.some(tab => matches(tab?.title))) ranked[1].push(item);
    else if (tabs.some(tab => matches(tab?.url))) ranked[2].push(item);
  }

  return ranked.flat();
}

// Create elements instead of inserting page titles or imported text as HTML.
function highlightText(element, value) {
  const text = String(value || '');
  const query = elements.searchInput.value.trim();
  element.textContent = text;
  if (!query) return;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  if (parts.length === 1) return;
  element.replaceChildren(...parts.map((part, index) => index % 2
    ? Object.assign(document.createElement('mark'), { textContent: part })
    : document.createTextNode(part)));
}

/**
 * Creates the DOM element for a stash card.
 */
function createStashCard(item) {
  const card = document.createElement('article');
  card.className = 'stash-card';
  card.dataset.stashId = item.id;
  if (state.collapsedIds.has(item.id)) card.classList.add('collapsed');

  const header = document.createElement('div');
  header.className = 'card-header';
  header.id = `header-${item.id}`; // Give ID for easier swapping

  // Start in View Mode
  renderViewMode(header, item);

  const ul = document.createElement('ul');
  ul.className = 'link-list';

  if (!state.collapsedIds.has(item.id)) {
    const tabs = Array.isArray(item.tabs) ? item.tabs : [];
    const splitStarts = new Set(getSplitPairs(tabs).map(pair => pair[0]));
    for (let idx = 0; idx < tabs.length; idx++) {
      if (!isAllowedTabUrl(tabs[idx]?.url)) continue;
      const row = createTabListItem(tabs[idx], item.id, idx);
      if (splitStarts.has(idx)) {
        const split = document.createElement('li');
        split.className = 'split-view-item';
        split.title = 'Split view: these tabs restore together';
        const pair = document.createElement('ul');
        pair.className = 'split-view-tabs';
        pair.setAttribute('aria-label', 'Split view: left pane first, right pane second');
        pair.append(row, createTabListItem(tabs[idx + 1], item.id, idx + 1));
        split.appendChild(pair);
        ul.appendChild(split);
        idx++;
      } else {
        ul.appendChild(row);
      }
    }
  }

  card.append(header, ul);
  return card;
}

// Browser tab-strip drags do not always provide a tab ID to extension pages.
// The panel's own open-tab list carries a one-time token, so we can safely
// identify and close exactly the tab the user dragged after saving it.
async function refreshOpenTabs() {
  const revision = ++state.openTabsRevision;
  try {
    const window = await chrome.windows.getCurrent();
    const tabs = await chrome.tabs.query({ windowId: window.id });
    if (revision !== state.openTabsRevision || state.draggedOpenTab) return;
    const available = tabs.filter(tab =>
      Number.isInteger(tab.id) && tab.windowId === window.id && !tab.pendingUrl &&
      isAllowedTabUrl(tab.url) && tab.url !== MANAGER_URL
    );
    elements.openTabsCount.textContent = `(${available.length})`;
    elements.openTabsList.replaceChildren(...available.map(createOpenTabItem));
    if (!available.length) {
      const empty = document.createElement('li');
      empty.className = 'open-tab-empty';
      empty.textContent = 'No storable tabs in this window.';
      elements.openTabsList.appendChild(empty);
    }
  } catch (error) {
    if (revision !== state.openTabsRevision) return;
    console.error('Error loading open tabs:', error);
    elements.openTabsCount.textContent = '';
    elements.openTabsList.textContent = 'Could not load open tabs.';
  }
}

function createOpenTabItem(tab) {
  const row = document.createElement('li');
  row.className = 'open-tab';
  row.draggable = true;
  row.title = tab.title || tab.url;
  const icon = document.createElement('span');
  icon.className = 'link-icon';
  icon.setAttribute('aria-hidden', 'true');
  const favicon = document.createElement('img');
  favicon.className = 'link-favicon';
  favicon.alt = '';
  favicon.src = chrome.runtime.getURL(`_favicon/?pageUrl=${encodeURIComponent(tab.url)}&size=32`);
  favicon.onerror = () => {
    icon.replaceChildren();
    icon.classList.add('link-icon-fallback');
    icon.textContent = (tab.title?.trim() || tab.url).charAt(0).toLocaleUpperCase();
  };
  icon.append(favicon);
  const title = document.createElement('span');
  title.className = 'open-tab-title';
  title.textContent = tab.title || tab.url;
  row.append(icon, title);
  row.addEventListener('dragstart', event => {
    if (!event.dataTransfer) return;
    const token = crypto.randomUUID();
    state.draggedOpenTab = { token, tabId: tab.id, windowId: tab.windowId, url: tab.url };
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData(CONFIG.OPEN_TAB_DRAG_TYPE, token);
    event.dataTransfer.setData('text/uri-list', tab.url);
    event.dataTransfer.setData('text/plain', tab.url);
  });
  row.addEventListener('dragend', () => {
    state.draggedOpenTab = null;
    markDropTarget(null);
    refreshOpenTabs();
  });
  return row;
}

function isCurrentOpenTab(tab, source) {
  return tab?.id === source.tabId && tab.windowId === source.windowId &&
    tab.url === source.url && !tab.pendingUrl && isAllowedTabUrl(tab.url) &&
    tab.url !== MANAGER_URL;
}

// Use the same storage lock as other stash mutations. A skipped duplicate or
// missing destination must never close the original browser tab.
async function appendTabToStash(stashId, tab, stillCurrent = () => true) {
  let status = 'missing';
  await updateStashItems(async items => {
    const target = items.find(item => String(item.id) === String(stashId));
    if (!target || !Array.isArray(target.tabs)) return null;
    if (target.tabs.length >= CONFIG.MAX_TABS_PER_STASH) {
      status = 'full';
      return null;
    }
    const { skipDuplicates } = await chrome.storage.local.get({ skipDuplicates: false });
    if (skipDuplicates && items.some(item =>
      Array.isArray(item.tabs) && item.tabs.some(existing => existing.url === tab.url)
    )) {
      status = 'duplicate';
      return null;
    }
    if (!await stillCurrent()) {
      status = 'changed';
      return null;
    }
    target.tabs.push({ title: tab.title, url: tab.url });
    status = 'added';
    return items;
  });
  return status;
}

function showAddFailure(status) {
  const messages = {
    missing: 'That stash is no longer available. Nothing was closed.',
    full: 'That stash already contains the maximum number of tabs. Nothing was closed.',
    duplicate: 'This URL is already stashed (Skip duplicate tabs is enabled). Nothing was closed.',
    changed: 'The tab changed or closed while you were dragging it. Nothing was added.'
  };
  showNotification(messages[status] || 'Could not add the tab. Nothing was closed.');
}

async function stashOpenTab(stashId, source) {
  if (!Number.isInteger(source.tabId) || state.savingOpenTabIds.has(source.tabId)) return;
  state.savingOpenTabIds.add(source.tabId);
  let saved = false;
  try {
    const window = await chrome.windows.getCurrent();
    const tab = await chrome.tabs.get(source.tabId).catch(() => null);
    if (window.id !== source.windowId || !isCurrentOpenTab(tab, source)) {
      showAddFailure('changed');
      return;
    }
    const status = await appendTabToStash(stashId, {
      title: tab.title || tab.url,
      url: tab.url
    }, async () => isCurrentOpenTab(
      await chrome.tabs.get(source.tabId).catch(() => null), source
    ));
    if (status !== 'added') {
      showAddFailure(status);
      return;
    }
    saved = true;
    // Recheck before closing: navigation or a tab move must not close a different page.
    const current = await chrome.tabs.get(source.tabId).catch(() => null);
    if (!isCurrentOpenTab(current, source)) {
      showNotification('Tab saved, but its original changed or closed and was left alone.');
      return;
    }
    const windowTabs = await chrome.tabs.query({ windowId: source.windowId });
    if (windowTabs.length === 1) await chrome.tabs.create({ windowId: source.windowId });
    await chrome.tabs.remove(source.tabId);
    showNotification('Tab added to the stash and closed.');
  } catch (error) {
    console.error('Error adding open tab to stash:', error);
    showNotification(saved
      ? 'Tab saved, but its original could not be closed.'
      : 'Could not confirm saving the tab; its original was kept open.');
  } finally {
    state.savingOpenTabIds.delete(source.tabId);
    refreshOpenTabs();
  }
}

// External browser/page drags may expose a URL but not the source tab's ID.
// Save a copy only: never guess which of several identical open tabs to close.
async function stashDroppedLink(stashId, url) {
  try {
    const window = await chrome.windows.getCurrent();
    const matches = (await chrome.tabs.query({ windowId: window.id }))
      .filter(tab => tab.url === url && tab.url !== MANAGER_URL);
    const title = matches.length === 1 ? matches[0].title || url : url;
    const status = await appendTabToStash(stashId, { title, url });
    if (status === 'added') showNotification('Link added to the stash. The original tab stays open.');
    else showAddFailure(status);
  } catch (error) {
    console.error('Error adding dropped link to stash:', error);
    showNotification('Could not confirm saving the link; no tab was closed.');
  }
}

function droppedUrl(dataTransfer) {
  const uriLines = dataTransfer.getData('text/uri-list').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const lines = uriLines.length ? uriLines : dataTransfer.getData('text/plain').trim().split(/\r?\n/);
  if (lines.length !== 1) return null;
  const url = lines[0].trim();
  return isAllowedTabUrl(url) && url !== MANAGER_URL ? url : null;
}

function acceptsTabDrop(dataTransfer) {
  const types = Array.from(dataTransfer?.types || []);
  return types.includes(CONFIG.OPEN_TAB_DRAG_TYPE) ||
    types.includes('text/uri-list') || types.includes('text/plain');
}

function markDropTarget(card) {
  const previous = elements.container.querySelector('.stash-card.drop-target');
  if (previous !== card) previous?.classList.remove('drop-target');
  card?.classList.add('drop-target');
}

function setupStashDropHandlers() {
  elements.container.addEventListener('dragover', event => {
    const card = event.target.closest('.stash-card');
    if (!acceptsTabDrop(event.dataTransfer) || !card) {
      markDropTarget(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = state.draggedOpenTab ? 'move' : 'copy';
    markDropTarget(card);
  });
  elements.container.addEventListener('dragleave', event => {
    const card = event.target.closest('.stash-card');
    if (card && !card.contains(event.relatedTarget)) card.classList.remove('drop-target');
  });
  elements.container.addEventListener('drop', event => {
    const card = event.target.closest('.stash-card');
    if (!card || !acceptsTabDrop(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    markDropTarget(null);
    const types = Array.from(event.dataTransfer.types);
    if (types.includes(CONFIG.OPEN_TAB_DRAG_TYPE)) {
      const source = state.draggedOpenTab;
      const token = event.dataTransfer.getData(CONFIG.OPEN_TAB_DRAG_TYPE);
      state.draggedOpenTab = null;
      if (!source || source.token !== token) {
        showNotification('Could not identify the dragged tab. Drag it from the open-tabs list again.');
        return;
      }
      stashOpenTab(card.dataset.stashId, source);
    } else {
      const url = droppedUrl(event.dataTransfer);
      if (url) stashDroppedLink(card.dataset.stashId, url);
      else showNotification('Drop one supported page URL.');
    }
  });
  // Dropping a link outside a stash should not navigate away from the manager.
  document.addEventListener('dragover', event => {
    if (acceptsTabDrop(event.dataTransfer)) event.preventDefault();
  });
  document.addEventListener('drop', event => {
    if (!acceptsTabDrop(event.dataTransfer)) return;
    event.preventDefault();
    state.draggedOpenTab = null;
    markDropTarget(null);
    refreshOpenTabs();
  });
}

async function setCollapsed(stashIds, collapsed) {
  try {
    await navigator.locks.request('stasher-storage', async () => {
      const values = await chrome.storage.local.get({ [CONFIG.STORAGE_KEY]: [], collapsedStashIds: [] });
      const ids = new Set(Array.isArray(values.collapsedStashIds) ? values.collapsedStashIds : []);
      for (const id of stashIds) {
        if (collapsed) ids.add(id);
        else ids.delete(id);
      }
      // Discard collapse preferences for stashes that no longer exist.
      const items = Array.isArray(values[CONFIG.STORAGE_KEY]) ? values[CONFIG.STORAGE_KEY] : [];
      await chrome.storage.local.set({ collapsedStashIds: items.filter(item => ids.has(item.id)).map(item => item.id) });
    });
  } catch (error) {
    console.error('Error saving collapsed stashes:', error);
    showNotification('Could not save collapsed stashes. Please try again.');
  }
}

/**
 * Creates a list item for a single tab.
 */
function createTabListItem(tab, stashId, tabIndex) {
  const li = document.createElement('li');
  li.className = 'link-item';
  const url = tab.url;

  const icon = document.createElement('span');
  icon.className = 'link-icon';
  icon.setAttribute('aria-hidden', 'true');

  const favicon = document.createElement('img');
  favicon.className = 'link-favicon';
  favicon.alt = '';
  favicon.loading = 'lazy';
  favicon.src = chrome.runtime.getURL(`_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`);
  favicon.onerror = () => {
    icon.replaceChildren();
    icon.classList.add('link-icon-fallback');
    icon.textContent = (tab.title?.trim() || url).charAt(0).toLocaleUpperCase();
  };
  icon.append(favicon);

  const a = document.createElement('a');
  a.href = url;
  a.title = url;
  highlightText(a, tab.title || url);
  a.target = '_blank';
  a.rel = 'noopener noreferrer';

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'icon-btn remove-tab-btn';
  removeBtn.innerHTML = iconMarkup('close');
  removeBtn.setAttribute('aria-label', `Remove ${tab.title || url} from stash`);
  removeBtn.onclick = () => removeTabFromStash(stashId, tabIndex, tab);

  li.append(icon, a, removeBtn);

  return li;
}

/**
 * Removes a single tab from a stash by its position in the tabs array.
 * Index-based (not URL-based) so duplicate URLs in the same stash can be
 * removed individually. If the stash has no tabs left, the entry is deleted.
 */
async function removeTabFromStash(stashId, tabIndex, expected) {
  try {
    let undoEntry;
    await updateStashItems(items => {
      const index = items.findIndex(i => i.id === stashId);
      if (index === -1 || !Array.isArray(items[index].tabs)) return null;
      if (tabIndex < 0 || tabIndex >= items[index].tabs.length) return null;

      const removedTab = items[index].tabs[tabIndex];
      if (expected && JSON.stringify(removedTab) !== JSON.stringify(expected)) {
        throw new Error('Tab changed before deletion');
      }
      undoEntry = {
        kind: 'tab',
        stashSnapshot: structuredClone(items[index]),
        tabIndex,
        label: removedTab.title || removedTab.url || 'Tab'
      };

      items[index].tabs.splice(tabIndex, 1);

      if (items[index].tabs.length === 0) {
        items.splice(index, 1);
      }

      return items;
    });
    if (undoEntry) {
      state.undoStack.push(undoEntry);
      notifyDeletion();
    }
  } catch (error) {
    console.error("Error removing tab from stash:", error);
    showNotification('Could not remove this tab. Your saved tabs were kept.');
  }
}

/**
 * Formats an ISO timestamp for display.
 */
function formatTimestamp(timestamp) {
  if (typeof timestamp !== 'string' && typeof timestamp !== 'number') return '';
  const date = new Date(timestamp);
  return isNaN(date.getTime()) ? '' : date.toLocaleString();
}

/**
 * Renders the header in "View Mode".
 */
function renderViewMode(container, item) {
  container.innerHTML = '';
  const tabs = Array.isArray(item.tabs) ? item.tabs : [];

  // Collapse / Expand toggle
  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'icon-btn collapse-btn';
  const initiallyCollapsed = state.collapsedIds.has(item.id);
  collapseBtn.innerHTML = iconMarkup('down');
  collapseBtn.setAttribute('aria-expanded', String(!initiallyCollapsed));
  collapseBtn.setAttribute('aria-label', initiallyCollapsed ? 'Expand stash' : 'Collapse stash');
  collapseBtn.onclick = async () => {
    await setCollapsed([item.id], !state.collapsedIds.has(item.id));
  };

  // 1. Badge
  const badge = document.createElement('h2');
  badge.className = `group-badge color-${safeColor(item.color)}`;
  highlightText(badge, item.title || (item.type === 'group' ? 'Untitled Group' : 'Ungrouped Tabs'));
  badge.style.cursor = 'pointer';
  badge.addEventListener('dblclick', async () => {
    try {
      const preferences = await getPreferences();
      if (preferences.editOnDoubleClick) renderEditMode(container, item);
      else await restoreGroup(item, preferences);
    } catch (error) {
      console.error('Error loading preferences:', error);
      showNotification('Could not load settings. Please try again.');
    }
  });

  // 2. Edit Pencil Button
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'icon-btn edit-btn';
  editBtn.innerHTML = iconMarkup('edit');
  editBtn.title = 'Edit stash';
  editBtn.setAttribute('aria-label', 'Edit stash');
  editBtn.onclick = () => renderEditMode(container, item);

  // 3. Metadata
  const meta = document.createElement('span');
  meta.className = 'meta-info';
  const count = `${tabs.length} ${tabs.length === 1 ? 'tab' : 'tabs'}`;
  meta.textContent = [count, formatTimestamp(item.timestamp)].filter(Boolean).join(' • ');

  // 4. Action Buttons
  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const btnAdd = document.createElement('button');
  btnAdd.type = 'button';
  btnAdd.className = 'primary icon-only';
  btnAdd.innerHTML = iconMarkup('add');
  btnAdd.title = 'Add active tab to this stash';
  btnAdd.setAttribute('aria-label', `Add active tab to ${item.title || 'stash'}`);
  btnAdd.onclick = async () => {
    if (btnAdd.disabled) return;
    btnAdd.disabled = true;
    try {
      const window = await chrome.windows.getCurrent();
      const [tab] = await chrome.tabs.query({ windowId: window.id, active: true });
      if (!tab || !isCurrentOpenTab(tab, { tabId: tab.id, windowId: window.id, url: tab.url })) {
        showNotification('Select a supported page tab before adding it to the stash.');
        return;
      }
      await stashOpenTab(item.id, { tabId: tab.id, windowId: window.id, url: tab.url });
    } catch (error) {
      console.error('Error finding active tab:', error);
      showNotification('Could not find the active tab. Nothing was closed.');
    } finally {
      btnAdd.disabled = false;
    }
  };

  const btnRestore = document.createElement('button');
  btnRestore.type = 'button';
  btnRestore.className = 'primary icon-only';
  btnRestore.innerHTML = iconMarkup('restore');
  btnRestore.title = 'Restore stash';
  btnRestore.setAttribute('aria-label', `Restore all tabs from ${item.title || 'stash'}`);
  btnRestore.onclick = async () => {
    btnRestore.disabled = true;
    await restoreGroup(item);
    btnRestore.disabled = false;
  };

  const btnDelete = document.createElement('button');
  btnDelete.type = 'button';
  btnDelete.className = 'danger icon-only';
  btnDelete.innerHTML = iconMarkup('delete');
  btnDelete.title = 'Delete stash';
  btnDelete.setAttribute('aria-label', `Delete ${item.title || 'stash'}`);
  btnDelete.onclick = () => deleteStash(item.id);

  actions.append(btnAdd, btnRestore, btnDelete);
  container.append(collapseBtn, badge, editBtn, meta, actions);
}

/**
 * Renders the header in "Edit Mode".
 */
function renderEditMode(container, item) {
  container.innerHTML = '';
  const itemColor = safeColor(item.color);

  const wrapper = document.createElement('div');
  wrapper.className = 'edit-container';

  // 1. Text Input
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'edit-input';
  input.value = typeof item.title === 'string' ? item.title : '';
  input.placeholder = 'Stash title';
  input.maxLength = CONFIG.MAX_TITLE_LENGTH;
  input.setAttribute('aria-label', 'Stash title');

  // 2. Color Picker (Row of dots)
  const colorPicker = document.createElement('fieldset');
  colorPicker.className = 'color-picker';
  const colorLegend = document.createElement('legend');
  colorLegend.className = 'visually-hidden';
  colorLegend.textContent = 'Stash color';
  colorPicker.appendChild(colorLegend);
  let selectedColor = itemColor;

  CONFIG.CHROME_COLORS.forEach(color => {
    const dot = document.createElement('input');
    dot.type = 'radio';
    dot.name = `stash-color-${item.id}`;
    dot.value = color;
    dot.checked = color === itemColor;
    dot.className = `color-dot color-${color}`;
    dot.setAttribute('aria-label', color);
    dot.addEventListener('change', () => {
      selectedColor = color;
    });
    colorPicker.appendChild(dot);
  });

  const handleSave = async () => {
    if (saveBtn.disabled) return;
    saveBtn.disabled = true;
    if (await updateStashData(item.id, input.value, selectedColor, item)) {
      elements.searchInput.focus();
    } else {
      saveBtn.disabled = false;
      input.focus();
    }
  };

  const handleCancel = () => {
    renderViewMode(container, item);
    container.querySelector('.edit-btn').focus();
  };

  wrapper.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Enter' && event.target === input) handleSave();
    if (event.key === 'Escape') handleCancel();
  });

  // 3. Save Button
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'icon-btn icon-only save-btn';
  saveBtn.innerHTML = iconMarkup('check');
  saveBtn.setAttribute('aria-label', 'Save changes');
  saveBtn.onclick = handleSave;

  // 4. Cancel Button
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'icon-btn icon-only cancel-btn';
  cancelBtn.innerHTML = iconMarkup('close');
  cancelBtn.setAttribute('aria-label', 'Cancel editing');
  cancelBtn.onclick = handleCancel;

  wrapper.append(input, colorPicker, saveBtn, cancelBtn);
  container.appendChild(wrapper);
  input.focus();
}

async function updateStashData(id, newTitle, newColor, expected) {
  try {
    await updateStashItems(items => {
      const index = items.findIndex(i => i.id === id);
      if (index === -1 || (expected && (items[index].title !== expected.title || items[index].color !== expected.color))) {
        throw new Error('Stash changed during editing');
      }
      items[index].title = newTitle;
      items[index].color = safeColor(newColor);
      return items;
    });
    return true;
  } catch (error) {
    console.error("Error updating stash data:", error);
    showNotification('Could not save your changes. Check the stash and try again.');
    return false;
  }
}

function restoreGroup(item, preferences) {
  if (!item?.id) return;
  return navigator.locks.request(`stasher-restore:${item.id}`, { ifAvailable: true }, lock => lock && restoreStash(item, preferences));
}

async function restoreStash(item, preferences) {
  const tabIds = [];

  try {
    preferences ??= await getPreferences();
    item = (await getStashItems()).find(stash => stash.id === item.id);
    if (!item) return;
    const tabs = Array.isArray(item.tabs) ? item.tabs.filter(t => isAllowedTabUrl(t?.url)) : [];
    if (!tabs.length) {
      showNotification('No supported tabs to restore. The saved stash was kept.');
      return;
    }
    const canRestoreGroup = item.type === 'group' &&
      await chrome.permissions.contains({ permissions: ['tabGroups'] });

    // 1. Create tabs in order so a failed restore leaves no requests running.
    let windowId;
    if (preferences.restoreInNewWindow) {
      const window = await chrome.windows.create({ url: tabs.map(tab => tab.url), focused: true });
      if (!Number.isInteger(window?.id) || window.tabs?.length !== tabs.length) throw new Error('Could not create restore window');
      windowId = window.id;
      tabIds.push(...window.tabs.map(tab => tab.id));
    } else {
      for (const t of tabs) {
        const tab = await chrome.tabs.create({ url: t.url, active: false });
        tabIds.push(tab.id);
      }
    }

    if (canRestoreGroup) {
      // Without an explicit destination, grouping moves the tabs back to this manager's window.
      const groupId = await chrome.tabs.group({
        tabIds,
        ...(windowId !== undefined ? { createProperties: { windowId } } : {})
      });

      // 3. Apply Properties
      await chrome.tabGroups.update(groupId, {
        title: typeof item.title === 'string' ? item.title : '',
        color: safeColor(item.color),
        collapsed: false
      });
    }

    // Saved split IDs only link partners; Chrome assigns fresh IDs on restore.
    const splitPairs = getSplitPairs(tabs).map(pair => pair.map(index => tabIds[index]));
    if (splitPairs.length && typeof chrome.tabs.createSplit !== 'function') {
      showNotification('Restored your tabs. This browser cannot recreate split views yet; your saved stash was kept.');
      return;
    }
    for (const pair of splitPairs) await chrome.tabs.createSplit(pair);

    if (tabs.length !== item.tabs.length) {
      showNotification('Some URLs could not be restored. The saved stash was kept.');
      return;
    }

    // 4. Cleanup Storage. Await this so a successful restore cannot silently
    // leave a second, apparently unrestored copy behind.
    if (!preferences.keepAfterRestore) {
      const deleted = await deleteStash(item.id, { undo: false, expected: item });
      if (!deleted) throw new Error('Restored stash was not found during cleanup');
    }
    showNotification('Restored your tabs.');

  } catch (error) {
    console.error("Error restoring group:", error);
    showNotification(tabIds.length
      ? 'Tabs were opened, but restoration could not finish. The saved stash was kept to avoid data loss.'
      : 'Could not restore this stash. Your saved tabs were kept.');
  }
}

async function deleteStash(id, { undo = true, expected } = {}) {
  try {
    let deleted = false;
    let undoEntry;
    await updateStashItems(items => {
      const itemIndex = items.findIndex(i => i.id === id);
      if (itemIndex === -1) return null;
      if (expected && JSON.stringify(items[itemIndex]) !== JSON.stringify(expected)) throw new Error('Stash changed during restoration; saved data was kept');

      if (undo) undoEntry = { kind: 'stash', item: items[itemIndex] };

      deleted = true;
      items.splice(itemIndex, 1);
      return items;
    });

    if (undoEntry) {
      state.undoStack.push(undoEntry);
      notifyDeletion();
    }
    return deleted;
  } catch (error) {
    console.error("Error deleting stash:", error);
    if (!undo) throw error;
    showNotification('Could not delete this stash. Your saved tabs were kept.');
    return false;
  }
}

function notifyDeletion() {
  const count = state.undoStack.length;
  if (count === 0) return;

  if (count === 1) {
    const entry = state.undoStack[0];
    const name = entry.kind === 'stash' ? entry.item.title || 'Group' : entry.label || 'Tab';
    showNotification(`Deleted "${name.substring(0, 20)}${name.length > 20 ? '...' : ''}"`);
  } else {
    showNotification(`${count} items deleted`);
  }
}

async function handleUndo() {
  if (elements.undoBtn.disabled) return;
  const entry = state.undoStack.pop();
  if (!entry) return;
  elements.undoBtn.disabled = true;
  clearTimeout(state.notificationTimeout);

  try {
    await updateStashItems(items => {
      if (entry.kind === 'stash') {
        const item = items.some(i => i.id === entry.item.id) ? { ...entry.item, id: crypto.randomUUID() } : entry.item;
        return [item, ...items];
      } else {
        // Restore only the removed tab, or the whole stash if its last tab was removed.
        const existing = items.find(i => i.id === entry.stashSnapshot.id);
        if (existing) {
          existing.tabs.splice(entry.tabIndex, 0, entry.stashSnapshot.tabs[entry.tabIndex]);
          return items;
        }
        return [entry.stashSnapshot, ...items];
      }
    });

    if (state.undoStack.length > 0) {
      notifyDeletion();
    } else {
      dismissNotification();
    }
  } catch (error) {
    console.error("Error undoing delete:", error);
    state.undoStack.push(entry);
    showNotification('Could not undo this deletion. Try Undo again.');
  } finally {
    elements.undoBtn.disabled = false;
  }
}

// Every notification uses and should use this native popover; pending deletions keep Undo available.
function showNotification(message) {
  elements.notificationMessage.textContent = message;
  elements.undoBtn.hidden = state.undoStack.length === 0;
  elements.notification.showPopover();
  scheduleDismissal();
}

function scheduleDismissal() {
  clearTimeout(state.notificationTimeout);
  if (!elements.notification.matches(':popover-open') || elements.notification.matches(':hover, :focus-within')) return;
  state.notificationTimeout = setTimeout(() => {
    if (!elements.undoBtn.disabled) dismissNotification();
  }, state.undoStack.length ? CONFIG.UNDO_TIMEOUT_MS : CONFIG.NOTIFICATION_TIMEOUT_MS);
}

function dismissNotification() {
  clearTimeout(state.notificationTimeout);
  if (elements.notification.contains(document.activeElement)) elements.searchInput.focus();
  elements.notification.hidePopover();
  elements.undoBtn.hidden = true;
  // Dismissal or expiry forfeits Undo so later notifications cannot revive it.
  state.undoStack = [];
}

// Native dialogs share their close handling and return the chosen button value.
function showModal(modal) {
  return new Promise((resolve) => {
    modal.returnValue = 'cancel';
    modal.addEventListener('close', () => {
      resolve(modal.returnValue);
    }, { once: true });
    modal.showModal();
  });
}

async function handleExport() {
  try {
    const items = await getStashItems();
    const blob = new Blob([JSON.stringify(items, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const dateStr = new Date().toISOString().slice(0, 10);
    a.download = `stasher-export-${dateStr}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    showNotification('Exported your stashes.');
  } catch (error) {
    console.error("Error exporting:", error);
    showNotification('Could not export your stashes.');
  }
}

/**
 * Validates that an imported stash item has the required shape.
 */
function isValidStashItem(item) {
  if (!item || typeof item !== 'object') return false;
  // Accept numeric IDs from legacy exports; handleImport coerces them to
  // strings so internal logic can keep treating ids uniformly.
  if (typeof item.id !== 'string' && typeof item.id !== 'number') return false;
  if (!String(item.id).trim() || !Array.isArray(item.tabs) || !item.tabs.length || item.tabs.length > CONFIG.MAX_TABS_PER_STASH) return false;
  return item.tabs.every(tab =>
    tab && typeof tab === 'object' &&
    typeof tab.url === 'string' &&
    typeof tab.title === 'string' &&
    (tab.splitViewId === undefined || (Number.isSafeInteger(tab.splitViewId) && tab.splitViewId >= 0)) &&
    isAllowedTabUrl(tab.url)
  );
}

function normalizeImportedItem(item) {
  return {
    ...item,
    id: String(item.id),
    title: typeof item.title === 'string' ? item.title.slice(0, CONFIG.MAX_TITLE_LENGTH) : '',
    color: safeColor(item.color),
    type: item.type === 'group' ? 'group' : 'loose',
    tabs: item.tabs.map(tab => ({
      ...tab,
      title: tab.title.slice(0, CONFIG.MAX_TITLE_LENGTH)
    }))
  };
}

// OneTab's URL/title export separates saved groups with blank lines.
function parseOneTabExport(text) {
  if (!text.trim()) throw new Error('No tabs found in OneTab export.');
  const timestamp = new Date().toISOString();
  return text.replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/).map((group, index) => ({
    id: crypto.randomUUID(),
    timestamp,
    type: 'group',
    title: `OneTab group ${index + 1}`,
    color: 'grey',
    tabs: group.split('\n').map(line => {
      const match = line.trim().match(/^(\S+)(?:[ \t]+\|[ \t]?(.*))?$/);
      if (!match) throw new Error('Invalid OneTab line. Expected URL | title. Nothing was imported.');
      return { url: match[1], title: match[2] || match[1] };
    })
  }));
}

async function showImportModal() {
  if (elements.importBtn.disabled) return;
  const action = await showModal(elements.importModal);
  if (action === 'file') elements.importFile.click();
  if (action === 'confirm' && await handleImport(new File([elements.oneTabText.value], 'onetab.txt'))) {
    elements.oneTabText.value = '';
  }
}

async function handleImport(file = elements.importFile.files[0]) {
  if (!file || elements.importBtn.disabled) return false;
  if (file.size > CONFIG.MAX_IMPORT_BYTES) {
    showNotification('Import file is too large.');
    elements.importFile.value = '';
    return false;
  }

  elements.importBtn.disabled = true;
  try {
    const text = await file.text();
    const isOneTab = /\.txt$/i.test(file.name || '');
    const importedData = isOneTab ? parseOneTabExport(text) : JSON.parse(text);
    if (!Array.isArray(importedData)) {
      showNotification('Invalid format: expected an array.');
      return;
    }
    if (importedData.length > CONFIG.MAX_IMPORT_ITEMS) {
      showNotification('Import contains too many stash items.');
      return;
    }

    const valid = importedData.filter(isValidStashItem).map(normalizeImportedItem);
    // OneTab migrations are all-or-nothing so invalid tabs cannot disappear silently.
    if (isOneTab && valid.length !== importedData.length) {
      throw new Error(`OneTab export has unsupported URLs or a group exceeds ${CONFIG.MAX_TABS_PER_STASH} tabs. Nothing was imported.`);
    }
    let added = 0;
    if (valid.length) await updateStashItems(currentItems => {
      const seen = new Set(currentItems.map(item => String(item.id)));
      const additions = valid.filter(item => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      added = additions.length;
      if (added) return [...additions, ...currentItems];
    });

    const invalid = importedData.length - valid.length;
    const duplicates = valid.length - added;
    const skipped = [];
    if (invalid) skipped.push(`${invalid} invalid entr${invalid === 1 ? 'y' : 'ies'}`);
    if (duplicates) skipped.push(`${duplicates} existing or duplicate ID${duplicates === 1 ? '' : 's'}`);
    showNotification(`Imported ${added} new stash${added !== 1 ? 'es' : ''}.${skipped.length ? ` Skipped ${skipped.join(' and ')}.` : ''}`);
    return valid.length > 0;
  } catch (err) {
    console.error("Import error:", err);
    showNotification(err instanceof SyntaxError ? 'Invalid JSON backup.' : `Import failed: ${err.message}`);
    return false;
  } finally {
    // Reset so the same file can be re-imported
    elements.importFile.value = '';
    elements.importBtn.disabled = false;
  }
}

async function handleDeleteAll() {
  const expected = state.items;
  if (await showModal(elements.confirmModal) === 'confirm') {
    try {
      const deleted = await updateStashItems(items =>
        JSON.stringify(items) === JSON.stringify(expected) ? [] : null
      );
      if (!deleted) {
        showNotification('Stashes changed. Review them before deleting all.');
        return;
      }
      state.undoStack = [];
      showNotification('Deleted all stashes.');
    } catch (error) {
      console.error('Error deleting all stashes:', error);
      showNotification('Could not delete all stashes. Your saved tabs were kept.');
    }
  }
}

function setupEventListeners() {
  // Keep one-time page-level wiring separate from per-card listeners created during rendering.
  setupStashDropHandlers();
  let openTabsRefreshTimer;
  const scheduleOpenTabsRefresh = () => {
    clearTimeout(openTabsRefreshTimer);
    openTabsRefreshTimer = setTimeout(refreshOpenTabs, 100);
  };
  for (const name of ['onCreated', 'onUpdated', 'onRemoved', 'onMoved', 'onAttached', 'onDetached', 'onActivated']) {
    chrome.tabs[name].addListener(scheduleOpenTabsRefresh);
  }
  elements.undoBtn.onclick = handleUndo;
  elements.dismissNotificationBtn.onclick = dismissNotification;

  for (const type of ['pointerenter', 'pointerleave', 'focusin', 'focusout']) {
    elements.notification.addEventListener(type, scheduleDismissal);
  }

  // Global Actions
  // Close before an action opens a dialog so focus returns to the More button.
  elements.actionsMenu.addEventListener('click', event => {
    if (!event.target.closest('a, button')) return;
    elements.actionsMenu.hidePopover();
    elements.moreBtn.focus();
  }, { capture: true });
  elements.deleteAllBtn.onclick = handleDeleteAll;
  elements.exportBtn.onclick = handleExport;
  elements.importBtn.onclick = showImportModal;
  elements.settingsBtn.onclick = showSettings;
  elements.settingsModal.addEventListener('close', () => elements.moreBtn.focus());
  for (const [key, input] of Object.entries(preferenceInputs)) {
    input.addEventListener('change', () => savePreference(key));
  }
  elements.importFile.onchange = () => handleImport();
  elements.searchInput.oninput = () => loadStashes(state.items);
  elements.collapseAllBtn.onclick = () => setCollapsed(
    state.items.map(item => item.id), state.items.some(item => !state.collapsedIds.has(item.id))
  );
  document.addEventListener('keydown', event => {
    if (document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape' && elements.notification.matches(':popover-open')
      && !elements.actionsMenu.matches(':popover-open') && !event.target.closest('.edit-container')) {
      dismissNotification();
      return;
    }
    if (event.key.toLowerCase() !== 'f' || !(event.metaKey || event.ctrlKey)
      || event.altKey || event.shiftKey) return;
    const target = event.target;
    if (target !== elements.searchInput && (target.isContentEditable || target.matches('input, textarea, select'))) return;
    event.preventDefault();
    elements.searchInput.focus();
    elements.searchInput.select();
  });
}

async function showSettings() {
  for (const input of Object.values(preferenceInputs)) input.disabled = true;
  state.preferences = null;
  elements.settingsError.hidden = true;
  elements.settingsModal.showModal();
  try {
    // Retry if another manager changed settings during this read.
    let revision;
    let preferences;
    do {
      revision = state.preferencesRevision;
      preferences = await getPreferences();
    } while (revision !== state.preferencesRevision);
    state.preferences = preferences;
    for (const [key, input] of Object.entries(preferenceInputs)) {
      input.checked = preferences[key];
      input.disabled = state.savingPreferences.has(key);
    }
  } catch (error) {
    console.error('Error loading preferences:', error);
    elements.settingsError.textContent = 'Could not load settings. Close this dialog and try again.';
    elements.settingsError.hidden = false;
  }
}

async function savePreference(key) {
  const input = preferenceInputs[key];
  if (!state.preferences || state.savingPreferences.has(key) || input.disabled) return;
  const value = input.checked;
  const previous = state.preferences[key];
  const revision = state.preferencesRevision;
  state.savingPreferences.add(key);
  input.disabled = true;
  elements.settingsError.hidden = true;
  try {
    await chrome.storage.local.set({ [key]: value });
    if (state.preferences && revision === state.preferencesRevision) state.preferences[key] = value;
    input.checked = state.preferences?.[key] ?? value;
  } catch (error) {
    console.error('Error saving preference:', error);
    input.checked = state.preferences?.[key] ?? previous;
    elements.settingsError.textContent = 'Could not save this setting. Its previous value was restored. Please try again.';
    elements.settingsError.hidden = false;
  } finally {
    state.savingPreferences.delete(key);
    input.disabled = state.preferences === null;
  }
}

// Cat easter egg — deliberately isolated from application logic.
(() => {
  const cats = ['🐈', '🐈‍⬛'];
  let count = 0;
  let timeout;

  function shoo() {
    const cat = document.querySelector('.pet-cat:not(.leaving)');
    if (!cat) return;
    cat.classList.add('leaving');
    const { left, right, top, bottom } = cat.getBoundingClientRect();
    const directions = [[0, -bottom], [-right, 0], [0, innerHeight - top], [innerWidth - left, 0]];
    const [x, y] = directions[Math.floor(Math.random() * directions.length)];
    const animation = cat.animate({ translate: ['0 0', `${x}px ${y}px`] }, {
      duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 600,
      easing: 'linear',
      fill: 'forwards'
    });
    animation.onfinish = animation.oncancel = () => cat.remove();
    timeout = setTimeout(shoo, 100);
  }

  document.getElementById('catBtn').onclick = () => {
    const cat = document.createElement('span');
    cat.className = 'pet-cat';
    cat.textContent = cats[count++ % cats.length];
    cat.setAttribute('aria-hidden', 'true');
    cat.style.left = `${5 + Math.random() * 90}%`;
    cat.style.top = `${5 + Math.random() * 90}%`;
    document.body.append(cat);
    clearTimeout(timeout);
    timeout = setTimeout(shoo, 3000);
  };
})();
