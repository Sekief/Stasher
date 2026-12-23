// Background owner of privileged tab, group, storage, and context-menu work.
// It persists all user data because Manifest V3 service workers can stop at any time.

// Constants and Configuration
const CONFIG = {
  MANAGER_PATH: 'src/manager/manager.html',
  STORAGE_KEY: 'stashedItems',
  TAB_MENU_ID: 'stash-tab',
  MAX_TABS_PER_STASH: 500,
  IGNORED_URLS: [
    'chrome://newtab/',
    'about:blank'
  ],
  ALLOWED_SCHEMES: ['http:', 'https:', 'chrome-extension:']
};

const MANAGER_URL = chrome.runtime.getURL(CONFIG.MANAGER_PATH);
const UNGROUPED_ID = -1;

/**
 * Opens or focuses the manager tab unless its side panel is visible.
 * @param {number} windowId - The ID of the window to open the manager in.
 * @param {boolean} active - Whether to select the manager tab.
 */
const openManager = async (windowId, active = true) => {
  if (await chrome.runtime.sendMessage({ type: 'is-side-panel-visible', windowId }).catch(() => false)) return;

  // Check if manager is already open in this window
  const tabs = await chrome.tabs.query({ windowId });
  const managerTab = tabs.find(t => t.url === MANAGER_URL || t.pendingUrl === MANAGER_URL);

  if (managerTab) {
    // Pin the existing manager, selecting it for manual actions.
    return chrome.tabs.update(managerTab.id, { ...(active ? { active: true } : {}), pinned: true });
  } else {
    // If not found, create it pinned at index 0 (far left)
    return chrome.tabs.create({
      url: MANAGER_URL,
      windowId,
      index: 0,
      pinned: true,
      active
    });
  }
};

let openedOnStartup = false;
const openStartupManager = async window => {
  if (window.type !== 'normal' || window.incognito) return;
  try {
    const { awaitingStartupWindow } = await chrome.storage.session.get({ awaitingStartupWindow: false });
    if (awaitingStartupWindow !== true || openedOnStartup) return;
    openedOnStartup = true;
    chrome.windows.onCreated.removeListener(openStartupManager);
    await chrome.storage.session.remove('awaitingStartupWindow');
    // Session-restored tabs may expose only pendingUrl while loading.
    const tabs = await chrome.tabs.query({ windowType: 'normal' });
    const existing = tabs.find(tab => !tab.incognito &&
      (tab.url === MANAGER_URL || tab.pendingUrl === MANAGER_URL));
    if (existing) await chrome.tabs.update(existing.id, { pinned: true });
    else await openManager(window.id, false);
  } catch (error) {
    console.error('Error opening Stasher on startup:', error);
  }
};

// Register synchronously; session storage keeps the wait alive across worker suspension.
chrome.windows.onCreated.addListener(openStartupManager);
chrome.runtime.onStartup.addListener(async () => {
  try {
    const { openOnStartup } = await chrome.storage.local.get({ openOnStartup: false });
    if (openOnStartup !== true) {
      chrome.windows.onCreated.removeListener(openStartupManager);
      return;
    }
    await chrome.storage.session.set({ awaitingStartupWindow: true });
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const window = windows.find(w => !w.incognito && w.focused) || windows.find(w => !w.incognito);
    if (window) await openStartupManager(window);
  } catch (error) {
    console.error('Error reading startup preference:', error);
  }
});

/**
 * Saved split IDs can outlive the browser session that assigned them. If a
 * newly added pair reuses an ID already in the stash, give that incoming pair
 * a fresh ID without changing either pair's membership or the older tabs.
 */
function avoidSplitIdCollisions(existingTabs, incomingTabs) {
  const existing = new Set(existingTabs.map(tab => tab?.splitViewId)
    .filter(id => Number.isSafeInteger(id) && id >= 0));
  if (!existing.size) return incomingTabs;
  const occupied = new Set([...existing, ...incomingTabs.map(tab => tab.splitViewId)]);
  const replacements = new Map();
  let nextId = 0;
  return incomingTabs.map(tab => {
    const id = tab.splitViewId;
    if (!existing.has(id)) return tab;
    if (!replacements.has(id)) {
      while (occupied.has(nextId)) nextId++;
      replacements.set(id, nextId);
      occupied.add(nextId);
    }
    return { ...tab, splitViewId: replacements.get(id) };
  });
}

/**
 * Saves a stash item to local storage. Named native groups append only URLs
 * not already in the matching saved group. Unnamed and loose stashes retain
 * their original create-new behavior.
 * @param {Object} dataItem - The stash item to save.
 * @param {boolean} mergeByTitle - Whether this group had an explicit name.
 */
// The shared lock serializes stashes that arrive from separate browser events.
const saveToStorage = (dataItem, mergeByTitle = false) => navigator.locks.request('stasher-storage', async () => {
  const result = await chrome.storage.local.get({ [CONFIG.STORAGE_KEY]: [], skipDuplicates: false });
  const items = result[CONFIG.STORAGE_KEY];
  if (!Array.isArray(items)) throw new Error('Invalid stash storage');

  // Newest matching group wins; don't merge with a loose stash merely renamed
  // to the same title, and don't modify or delete older duplicate stashes.
  const target = mergeByTitle && dataItem.type === 'group'
    ? items.find(item => item?.type === 'group' && item.title === dataItem.title && Array.isArray(item.tabs))
    : null;
  let tabs = dataItem.tabs;
  if (target || result.skipDuplicates === true) {
    // The per-target check is unconditional. The global check remains an
    // optional preference, as it was before this change.
    const urls = new Set((result.skipDuplicates === true
      ? items.flatMap(item => Array.isArray(item?.tabs) ? item.tabs.map(tab => tab?.url) : [])
      : target.tabs.map(tab => tab?.url)));
    tabs = tabs.filter(tab => {
      if (urls.has(tab.url)) return false;
      urls.add(tab.url);
      return true;
    });
  }
  if (tabs.length === 0) return;

  if (target) {
    // Do not close source tabs unless all new URLs fit and storage succeeds.
    if (target.tabs.length + tabs.length > CONFIG.MAX_TABS_PER_STASH) {
      throw new Error('Matching stash is full; source tabs were kept open');
    }
    target.tabs.push(...avoidSplitIdCollisions(target.tabs, tabs));
    await chrome.storage.local.set({ [CONFIG.STORAGE_KEY]: items });
  } else {
    await chrome.storage.local.set({ [CONFIG.STORAGE_KEY]: [{ ...dataItem, tabs }, ...items] });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  // Context-menu registration belongs to installation/update, not worker startup.
  chrome.contextMenus.create({
    id: CONFIG.TAB_MENU_ID,
    title: 'Stash this tab',
    contexts: ['tab'],
    documentUrlPatterns: ['http://*/*', 'https://*/*']
  });
});

/**
 * Helper to filter valid tabs for stashing.
 * @param {object[]} tabs - The list of tabs to filter.
 * @param {boolean} allowPinned - Whether an explicitly selected pinned tab is allowed.
 * @returns {object[]} Filtered list of tabs.
 */
const filterStashableTabs = (tabs, allowPinned = false) => {
  return tabs.filter(t => {
    if (
      (!allowPinned && t.pinned) ||
      t.url === MANAGER_URL ||
      CONFIG.IGNORED_URLS.includes(t.url)
    ) return false;
    try {
      const scheme = new URL(t.url).protocol;
      return CONFIG.ALLOWED_SCHEMES.includes(scheme);
    } catch {
      return false;
    }
  });
};

/**
 * Moves one explicitly chosen open tab into an existing saved stash.
 * Serialize both the per-tab operation and the shared storage update. Save
 * first, and close the live tab only if it still has the URL we saved.
 */
async function addTabToExistingStash({ stashId, tabId, windowId }) {
  if (typeof stashId !== 'string' || !stashId ||
      !Number.isSafeInteger(tabId) || tabId < 0 ||
      !Number.isSafeInteger(windowId) || windowId < 0) {
    return { status: 'invalid-tab' };
  }

  return navigator.locks.request(`stasher-add-tab:${tabId}`, async () => {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return { status: 'invalid-tab' };
    }
    if (tab.windowId !== windowId || tab.pendingUrl ||
        filterStashableTabs([tab], true).length !== 1) {
      return { status: 'invalid-tab' };
    }
    const savedUrl = tab.url;

    const result = await navigator.locks.request('stasher-storage', async () => {
      const live = await chrome.tabs.get(tabId).catch(() => null);
      if (!live || live.windowId !== windowId || live.pendingUrl || live.url !== savedUrl) {
        return { status: 'tab-changed' };
      }
      const values = await chrome.storage.local.get({ [CONFIG.STORAGE_KEY]: [], skipDuplicates: false });
      const items = values[CONFIG.STORAGE_KEY];
      if (!Array.isArray(items)) throw new Error('Invalid stash storage');
      const stash = items.find(item => item?.id === stashId);
      if (!stash || !Array.isArray(stash.tabs)) return { status: 'missing-stash' };
      // Dropping a second tab with the same exact URL must not duplicate a
      // page in this stash, even when global duplicate skipping is disabled.
      if (stash.tabs.some(saved => saved?.url === savedUrl)) return { status: 'duplicate' };
      if (stash.tabs.length >= CONFIG.MAX_TABS_PER_STASH) return { status: 'full' };
      if (values.skipDuplicates === true && items.some(item =>
        Array.isArray(item?.tabs) && item.tabs.some(saved => saved?.url === savedUrl))) {
        return { status: 'duplicate' };
      }
      // One tab on its own cannot form a split pair. Preserve only its title and URL.
      stash.tabs.push({ title: live.title || savedUrl, url: savedUrl });
      await chrome.storage.local.set({ [CONFIG.STORAGE_KEY]: items });
      return { status: 'saved' };
    });
    if (result.status !== 'saved') return result;

    // If the user navigated while we were saving, the link is saved but the
    // changed tab must remain open. Never close a different tab by accident.
    const live = await chrome.tabs.get(tabId).catch(() => null);
    if (!live) return { status: 'saved' };
    if (live.windowId !== windowId || live.pendingUrl || live.url !== savedUrl) {
      return { status: 'saved-but-open' };
    }
    try {
      const windowTabs = await chrome.tabs.query({ windowId });
      if (windowTabs.length === 1) {
        // Chrome would close the window (and its panel) with its last tab.
        await chrome.tabs.create({ windowId, active: true });
      }
      await chrome.tabs.remove(tabId);
      // An unload confirmation can keep a tab alive after removal is requested.
      return await chrome.tabs.get(tabId).then(
        () => ({ status: 'saved-but-open' }),
        () => ({ status: 'saved' })
      );
    } catch (error) {
      console.warn('Tab was saved but could not be closed:', error);
      return { status: 'saved-but-open' };
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'add-tab-to-stash') return;
  if (sender.id !== chrome.runtime.id || sender.url !== MANAGER_URL) {
    sendResponse({ status: 'error' });
    return;
  }
  addTabToExistingStash(message).then(sendResponse).catch(error => {
    console.error('Could not add tab to stash:', error);
    sendResponse({ status: 'error' });
  });
  return true; // Keep the reply channel open during storage and tab operations.
});

/**
 * Stashes tabs using the tab's current browser context.
 * @param {object} tab - The tab whose context (window/group) drives the stash.
 * @param {boolean} singleTab - Whether to stash only this tab.
 */
const handleStash = async (tab, singleTab = false) => {
  const currentWindowId = tab.windowId;
  const currentGroupId = tab.groupId;

  try {
    let stashData = null;
    let tabsToStash = [];
    let tabGroup;
    // Request before other awaits so Chrome sees the toolbar click's user gesture.
    const canReadGroups = !singleTab && await chrome.permissions.request({
      permissions: ['tabGroups']
    }).catch(() => false);

    const highlightedTabs = singleTab ? [] : await chrome.tabs.query({
      windowId: currentWindowId,
      highlighted: true
    });
    // Split view highlights both panes automatically; only extra selected tabs
    // should override the usual group-or-loose-tabs behavior.
    const splitPairHighlighted = Number.isSafeInteger(tab.splitViewId) && tab.splitViewId >= 0 &&
      highlightedTabs.every(t => t.splitViewId === tab.splitViewId);

    if (singleTab) {
      tabsToStash = filterStashableTabs([tab], true);
    } else if (highlightedTabs.length > 1 && !splitPairHighlighted) {
      tabsToStash = filterStashableTabs(highlightedTabs);

      const selectedGroupIds = new Set(tabsToStash.map(t => t.groupId));
      if (
        selectedGroupIds.size === 1 &&
        !selectedGroupIds.has(UNGROUPED_ID) && canReadGroups
      ) {
        const [selectedGroupId] = selectedGroupIds;
        tabGroup = await chrome.tabGroups.get(selectedGroupId);
      }
    }

    // Scenario 1: Stash a specific Tab Group
    else if (currentGroupId !== UNGROUPED_ID) {
      if (canReadGroups) tabGroup = await chrome.tabGroups.get(currentGroupId);
      const tabsInGroup = await chrome.tabs.query({ groupId: currentGroupId });

      tabsToStash = filterStashableTabs(tabsInGroup);
    }

    // Scenario 2: Stash all "loose" (non-grouped) tabs in the window
    else {
      const looseTabs = await chrome.tabs.query({
        windowId: currentWindowId,
        groupId: UNGROUPED_ID
      });

      tabsToStash = filterStashableTabs(looseTabs);
    }

    if (tabsToStash.length > 0) {
      stashData = {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        type: tabGroup ? 'group' : 'loose',
        tabs: tabsToStash.map(t => ({
          title: t.title || t.url,
          url: t.url,
          ...(Number.isSafeInteger(t.splitViewId) && t.splitViewId >= 0 ? { splitViewId: t.splitViewId } : {})
        }))
      };
      if (tabGroup) {
        stashData.title = tabGroup.title || "Untitled Group";
        stashData.color = tabGroup.color;
      }
    }

    if (stashData) {
      // Only groups with a real, nonempty name are eligible for an exact-name
      // merge. The displayed fallback "Untitled Group" is not a name.
      // Persist before closing any tabs so a storage failure cannot lose them.
      await saveToStorage(stashData, Boolean(tabGroup?.title));
    }
    const managerTab = await openManager(currentWindowId, !stashData);
    if (stashData) {
      const windowTabs = await chrome.tabs.query({ windowId: currentWindowId });
      // A tab may have navigated or been pinned while the save was pending.
      const current = new Map(windowTabs.map(t => [t.id, t]));
      const tabIds = tabsToStash.filter(t => {
        const live = current.get(t.id);
        return live?.url === t.url && !live.pendingUrl && (singleTab || !live.pinned);
      }).map(t => t.id);
      if (!tabIds.length) return;
      // Keep the window and its side panel alive when stashing every tab.
      if (windowTabs.every(t => tabIds.includes(t.id))) {
        await chrome.tabs.create({ windowId: currentWindowId });
      }
      await chrome.tabs.remove(tabIds);
      // Closing a tab can move focus, especially after an unload confirmation.
      if (managerTab) await chrome.tabs.update(managerTab.id, { active: true });
    }

  } catch (error) {
    console.error("Critical error in handleStash:", error);
    try { await openManager(currentWindowId); } catch (e) { /* ignore */ }
  }
};

chrome.action.onClicked.addListener(handleStash);

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'open-side-panel' || !tab) return;
  return chrome.sidePanel.open({ windowId: tab.windowId })
    .catch(error => console.error('Error opening Stasher side panel:', error));
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === CONFIG.TAB_MENU_ID && tab) {
    // A tab-strip click stashes exactly the chosen tab, including a pinned tab.
    await handleStash(tab, true);
  }
});
