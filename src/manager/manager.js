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
  ALLOWED_SCHEMES: ['http:', 'https:', 'chrome-extension:']
};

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
  savingPreferences: new Set()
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
