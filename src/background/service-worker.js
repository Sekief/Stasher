// Background owner of privileged tab, group, storage, and context-menu work.
// It persists all user data because Manifest V3 service workers can stop at any time.

// Constants and Configuration
const CONFIG = {
  MANAGER_PATH: 'src/manager/manager.html',
  STORAGE_KEY: 'stashedItems',
  TAB_MENU_ID: 'stash-tab',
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
 * Match the ending of two group names, regardless of which has an icon/prefix.
 * Keep all but up to 5 graphemes from the shorter name: 20 need the last 15,
 * 10 need the last 8, and 25 need the last 20. Short names must match exactly.
 */
const groupNameSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const groupNamesMatch = (storedTitle, incomingTitle, matchByEnding) => {
  if (storedTitle === incomingTitle) return true;
  if (!matchByEnding) return false;

  const stored = Array.from(groupNameSegmenter.segment(storedTitle), part => part.segment);
  const incoming = Array.from(groupNameSegmenter.segment(incomingTitle), part => part.segment);
  const shorterLength = Math.min(stored.length, incoming.length);
  const required = shorterLength - Math.min(5, Math.floor(shorterLength / 4));
  if (required < 8) return false; // Avoid merging unrelated short names.
  return stored.slice(-required).join('') === incoming.slice(-required).join('');
};

/**
 * Saves a stash item to local storage, or adds new URLs to an existing stash
 * with the same name when the incoming browser group is named.
 * @param {Object} dataItem - The stash item to save.
 * @param {boolean} mergeByTitle - Whether the browser group has a real name.
 */
// The shared lock serializes stashes that arrive from separate browser events.
const saveToStorage = (dataItem, mergeByTitle = false) => navigator.locks.request('stasher-storage', async () => {
  const result = await chrome.storage.local.get({
    [CONFIG.STORAGE_KEY]: [], skipDuplicates: false, matchGroupNameSuffix: false
  });
  const items = result[CONFIG.STORAGE_KEY];
  if (!Array.isArray(items)) throw new Error('Invalid stash storage');

  // A new setting starts disabled: the old icon-only switch must not silently
  // opt users into this broader rule. Never match an unnamed group by its
  // displayed "Untitled Group" fallback.
  const matchByEnding = result.matchGroupNameSuffix === true;
  const matchingStash = mergeByTitle
    ? items.find(item => item?.type === 'group' && typeof item.title === 'string' && Array.isArray(item.tabs) &&
        groupNamesMatch(item.title, dataItem.title, matchByEnding))
    : null;
  let tabs = dataItem.tabs;
  if (matchingStash || result.skipDuplicates === true) {
    const urls = new Set(result.skipDuplicates === true
      ? items.flatMap(item => Array.isArray(item?.tabs) ? item.tabs.map(tab => tab?.url) : [])
      : matchingStash.tabs.map(tab => tab?.url));
    tabs = tabs.filter(tab => {
      if (urls.has(tab.url)) return false;
      urls.add(tab.url);
      return true;
    });
  }
  if (tabs.length === 0) return;

  if (matchingStash) {
    // Saved split-view IDs can be reused by the browser. Keep old and new
    // split pairs distinct when appending tabs to an existing stash.
    const oldIds = new Set(matchingStash.tabs.map(tab => tab?.splitViewId)
      .filter(id => Number.isSafeInteger(id) && id >= 0));
    const usedIds = new Set([...oldIds, ...tabs.map(tab => tab.splitViewId)]);
    const replacements = new Map();
    let nextId = 0;
    tabs = tabs.map(tab => {
      const id = tab.splitViewId;
      if (!oldIds.has(id)) return tab;
      if (!replacements.has(id)) {
        while (usedIds.has(nextId)) nextId++;
        replacements.set(id, nextId);
        usedIds.add(nextId);
      }
      return { ...tab, splitViewId: replacements.get(id) };
    });
    matchingStash.tabs.push(...tabs);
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
      // Persist before closing any tabs so a storage failure cannot lose them.
      // Only a real Chrome group title can match an existing stash by name.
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
