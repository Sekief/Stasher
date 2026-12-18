<p align="center">
  <img src="assets/icon_color.svg" alt="Stasher mascot" width="128">
</p>

<h1 align="center">Stasher</h1>

<p align="center">
  Your new favorite way of managing tabs! 🐈‍⬛
</p>

Stasher is a small, simple, and straightforward way to manage your tabs. Save tabs and tab groups to local Chrome storage so they stay safe even if your browser suddenly crashes or closes.

You can view, edit, search, restore, and clean up your saved tabs from Stasher's manager. It respects your space and time, and stays out of your way when you do not need it.

<p align="center">
  <a href="https://chromewebstore.google.com/detail/stasher/feepkkcjmhhlmbghklpakdijphnlfjok">
    <img src="https://developer.chrome.com/static/docs/webstore/branding/image/iNEddTyWiMfLSwFD6qGq.png" alt="Available in the Chrome Web Store" width="206">
  </a>
</p>

## Preview

<p align="center">
  <img src="assets/stasher-preview.webp" alt="Stasher in a Mac browser window, showing four saved groups and a split-tab pair" width="720">
</p>

## How it works

Stasher's core workflow is simple: stash tabs, then unstash them when you need them.

### Save tabs

Right-click a tab and choose **Stash this tab**, or click the Stasher icon / press **Alt+S** to stash tabs from the current window.

```mermaid
flowchart TD
  accTitle: How Stasher saves tabs
  accDescr: Stash one chosen tab, explicitly selected tabs, the active tab's group, or loose tabs. A split view's automatically highlighted panes follow the group or loose-tabs behavior. Filter excluded tabs and optionally skip duplicate URLs, save new tabs locally, use the visible side panel or open the manager, and close eligible tabs including skipped duplicates. If none are eligible, only show the manager.
  Start(["Start stashing"]) --> Single{"Stash this tab?"}
  Single -->|Yes| Chosen["Choose that tab"]
  Single -->|No| Selected{"Explicit multi-tab selection?"}
  Selected -->|Yes| Selection["Choose selected tabs"]
  Selected -->|No| Group{"Active tab in a group?"}
  Group -->|Yes| GroupTabs["Choose that group's tabs"]
  Group -->|No| Loose["Choose loose tabs in this window"]
  Chosen --> Filter["Skip excluded tabs"]
  Selection --> Filter
  GroupTabs --> Filter
  Loose --> Filter
  Filter --> Eligible{"Any eligible tabs?"}
  Eligible -->|No| ManagerOnly["Use visible side panel or open manager; leave tabs open"]
  Eligible -->|Yes| Duplicates{"Skip duplicate tabs enabled?"}
  Duplicates -->|No| Save["Save tabs locally"]
  Duplicates -->|Yes| Unique["Skip URLs already saved or repeated in this action"]
  Unique --> New{"Any new URLs?"}
  New -->|Yes| Save
  New -->|No| Manager
  Save --> Manager["Use visible side panel or open manager"]
  Manager --> Close["Close eligible tabs, including skipped duplicates"]
```

Stasher accepts `http:`, `https:`, and `chrome-extension:` URLs. It skips its own manager, new-tab and blank pages, invalid URLs, and other URL schemes. Pinned tabs stay open unless you explicitly right-click one and choose **Stash this tab**. Tabs are saved before they are closed; if reading or saving fails, they stay open.

Enable **Skip duplicate tabs when stashing** to keep one saved copy of each exact URL across all stashes and within each new stashing action. The first occurrence is kept; different queries, fragments, protocols, or paths count as distinct URLs. Skipped browser tabs still close because their URLs are already saved. If every tab is duplicated, Stasher uses the visible side panel or opens the manager without creating an empty stash or writing storage. Existing duplicates, imported backups, and saved titles are left intact. This works independently of **Keep tabs after restoration** and prevents retained tabs from being saved again after restoration.

Tab-group access is optional and is requested when you use the icon or shortcut. With access, Stasher saves the group name and color when the eligible tabs all belong to one group. A selection spanning groups or including loose tabs is saved as a loose stash. Right-clicking a single tab also saves it as a loose stash. If access is declined, tabs are still saved without group metadata; the next icon or shortcut use requests access again.

Split view automatically highlights both panes. Clicking the icon or using **Alt+S** from a split view saves the whole active tab group, or all loose tabs if the split is ungrouped. Selecting additional tabs still saves only that selection. Stasher saves split pairings alongside the tabs, including in JSON backups. The manager connects paired rows with a slim blue bracket while keeping each page's favicon and controls. The left pane is on top and the right pane is below. Removing one partner leaves the other as an ordinary saved tab.

### Restore tabs

Click a saved tab's link to open it individually; the stash stays saved. To restore a whole stash, use its restore button or double-click its title. Settings can make a title double-click open the title/color editor instead.

```mermaid
flowchart TD
  accTitle: How Stasher restores tabs
  accDescr: Opening one tab keeps the stash. Restoring a whole stash opens eligible background tabs, groups saved groups with permission, and keeps or removes the stash according to Settings after success. Restoration failures preserve the stash.
  Start(["Choose a saved stash"]) --> Whole{"Open the whole stash?"}
  Whole -->|No| Single["Open selected tab"]
  Single --> Keep["Keep saved stash"]
  Whole -->|Yes| Open["Open eligible tabs"]
  Open --> Group{"Saved as a group?"}
  Group -->|No| Ordinary["Keep tabs ungrouped"]
  Group -->|Yes| Access{"Group access granted?"}
  Access -->|No| Ordinary
  Access -->|Yes| Grouped["Group tabs with saved name and color"]
  Ordinary --> Retain{"Keep after restoration enabled?"}
  Grouped --> Retain
  Retain -->|Yes| Keep
  Retain -->|No| Remove["Remove saved stash after success"]
```

Restoring uses existing group permission and never requests it. Renaming or recoloring a loose stash does not turn it into a group. If any URL cannot be restored, the stash stays saved. If restoration or stash removal fails, the stash is kept, though some tabs may already have opened. Restored tabs open unpinned and in the background and load normally; successful whole-stash restoration removes the stash without adding an Undo action unless **Keep tabs after restoration** is enabled.

Whole-stash restoration recreates saved split pairs inside their restored group, including when restoring in a new window. This requires the browser's [split creation API](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-createSplit) (Chrome 155+). If it is unavailable, the tabs still open and Stasher keeps the saved stash with a message explaining why. If one partner was removed or skipped as a duplicate, the remaining tab opens normally. Stashes saved before split support keep their existing behavior; their original split layout cannot be recovered.

In the manager, search stash names, tab titles, and URLs, rename stashes, change their colors, or remove saved tabs and stashes. The **More actions** (⋮) button opens Help, Export, Import, Settings, and Delete all stashes; click outside or press Escape to close it. Import and export JSON backups to move your stashes between devices. Saved titles and URLs stay in Chrome local storage on this device, with no account or cloud sync.

JSON imports keep existing saved stashes when IDs match and keep the first valid entry for repeated IDs in a backup. The result reports how many stashes were added and how many invalid entries or existing/duplicate IDs were skipped.

Press **Alt+A** (**Option+A** on macOS), or right-click **Stasher extension icon → Open side panel**, to open the same manager beside your page. **Alt+S** and the icon continue to stash tabs. Change shortcuts in `chrome://extensions/shortcuts`.

While Stasher's side panel is visible in the current window, stashing updates it without opening or focusing a manager tab. When the panel is closed or hidden, stashing opens or focuses the manager as usual. A panel in another window does not change this behavior. If stashing closes every tab in the window, Stasher opens one New Tab first to keep the side panel available. When the full manager becomes visible, including when Chrome selects it after stashing the other tabs, the side panel hides instead. Opening the side panel beside an already selected manager also keeps the full manager view.

Search highlights literal matches in stash and page titles and reuses the loaded archive while you type. Hover a saved page title to see its full URL. Matching stashes still show all their tabs.

The manager header stays visible while scrolling, keeping search and More actions within reach.

**More actions → Collapse all stashes / Expand all stashes** gives a quick overview. Collapse choices persist after closing the manager and restarting the browser, synchronize between open managers, and do not change saved tabs. Collapsed stashes create their tab rows only when expanded.

Enable **Restore stashes in a new window** in Settings to open all saved pages in one native window without a spare blank tab. The restore button and title double-click both follow this setting. Recreated browser groups stay in that window.

Undo remains available for five seconds while the manager is open. It reinserts a deleted tab without replacing newer stash edits and gives a deleted stash a new internal ID if its old ID has been reused.

### Settings

Open **More actions → Settings**. Changes save automatically on this device and synchronize between open manager tabs. All five switches default off:

| Setting | Default behavior |
| --- | --- |
| Open Stasher on browser startup | Does not open automatically. |
| Keep tabs after restoration | Removes the saved stash after successful restoration. |
| Restore stashes in a new window | Restores into the current window. |
| Skip duplicate tabs when stashing | Duplicate tabs are allowed. |
| Double-click stash titles to edit | Double-click restores the stash. |

Startup opening reuses an existing manager or opens one pinned in the background in a normal window, preserving your selected tab. It does not stash tabs. Keeping tabs applies only to whole-stash restoration; individual saved links keep their usual behavior. Settings are not included in stash exports.

Stasher opens on demand by default, with search inside the manager and light/dark themes that follow your browser configuration. It is simple on purpose. It's your mess. You deal with it.

## A small note about Firefox

Stasher has always been developed for Chromium-based browsers. Firefox is not officially supported.

It may still be possible to make Stasher compatible with Firefox, but doing so could require adjustments or a port. Contributions are welcome.

## Development

If you plan to fix bugs or develop new features, this is the place to start.

The project has no runtime dependencies. Run the test suite with Bun:

```bash
bun test
```

Before releasing, test the extension in Chrome and at least one other Chromium-based browser, such as Brave or Edge. The release workflow is documented in [GUIDE.md](.github/workflows/GUIDE.md).

## Contributing

Stasher was, and still is, mostly built for myself. That means there are things I intentionally avoided, whether by design or otherwise.

If you see something you would like to improve, be my guest. I would be happy to revise this together and build a community around it. The only thing I ask is that you respect the way I write code.

Thanks for taking the time to test Stasher and give it a try.

## Support

If you would like to support the project, you can [buy me a coffee via PayPal](https://paypal.me/ivanperezf).

## Icon palette

* Red: [#ef5b5b](https://www.color-hex.com/color/ef5b5b)
* Purple: [#855bef](https://www.color-hex.com/color/855bef)
* Yellow: [#efde5b](https://www.color-hex.com/color/efde5b)
* Pink: [#ffa8a8](https://www.color-hex.com/color/ffa8a8)

Found a bug or have an idea? Please report it with enough context to reproduce the problem.

Thanks for everything and for taking the time to test Stasher.

Much love~ ❤️🐱
