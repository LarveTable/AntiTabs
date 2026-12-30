# AntiTabs

AntiTabs is a browser extension that helps stop websites from opening unwanted tabs while you click around a page.

**Version 0.1.15** supports Microsoft Edge and Safari 18.4+ on macOS. Both use the same extension code in this checkout.

It is built for sites that use popups, hidden frames, transparent click layers, or forced `target="_blank"` navigation to push ads into new tabs. Protection is enabled per website from the toolbar popup, so you can keep it active only where you need it.

## Features

- Blocks script-opened popup tabs from protected websites.
- Asks where to open new-tab links by default: here, in a new tab, or nowhere. You can restore the previous automatic **Open in this tab** behavior in Settings.
- Closes detected popup tabs by default. An optional global setting keeps a detected tab in the background and asks whether to allow or close it.
- Neutralizes suspicious invisible iframes and transparent full-page click layers, scanning page changes as they occur.
- Shows session statistics for blocked popups, closed tabs, cleared overlays, and links kept in place.
- Pulses the toolbar badge when protection catches something.
- Includes an **Allow once** mode for sites that intentionally require one new tab to open before continuing.

## Allow Once

Some sites gate a feature behind a new-tab navigation. When protection is on, use **Allow once** to let the next new tab open from the current website.

After that single tab is allowed, AntiTabs automatically returns to normal blocking. The toolbar badge shows `1` on tabs with the same origin (scheme, hostname and port). Choose **Cancel** to withdraw the allowance without turning off protection. Other sites keep their own badges.

## Link And Popup Decisions

The two behavior settings in the toolbar popup apply to every website where protection is enabled. **New-tab links** defaults to **Ask first**. **Ask about popup tabs** is off by default, so the popup tab closer continues to close detected tabs automatically.

When popup confirmation is enabled, AntiTabs keeps the created tab in the background while showing a decision on the original page. Allowing it activates that same tab; declining closes it. Decisions queue separately in each source tab. Each gets 20 seconds starting when its dialog appears. A new-tab link decision expires without opening the link, while an unanswered popup decision closes the tab.

Decision dialogs show only the beginning of long destination URLs so the buttons stay visible. AntiTabs still uses the complete URL if you choose to open it.

The popup confirmation setting applies to tabs that the browser has already created. Script popups blocked before tab creation are still blocked immediately. **Allow once** bypasses popup confirmation for one tab.

## Load Locally In Microsoft Edge

1. Open `edge://extensions`.
2. Turn on Developer mode.
3. Choose **Load unpacked**.
4. Select this project folder, or extract the release ZIP and select the extracted folder.

If you already loaded the project directory, click **Reload** in Edge and refresh any open website tabs. The extension now uses the alarms permission to restore timeouts.

## Load Locally In Safari On macOS

1. Open `safari-app/AntiTabs.xcodeproj` in Xcode.
2. Select your Apple development team for both targets. Set a unique app bundle identifier and use that same identifier followed by `.Extension` for the extension target.
3. Build and run the **AntiTabs** scheme on your Mac.
4. In Safari, enable AntiTabs under **Settings → Extensions**. Grant access to the sites you want to protect and reload their pages.
5. Turn on protection for each site in the toolbar popup. Safari website access and AntiTabs protection are separate settings.

## Working On Both Browsers

Use `master` for all development. Edit the root scripts, popup and icons once. Edge uses the root `manifest.json`. Xcode packages those same files with `safari-app/AntiTabs Extension/manifest.json`. No branch switch or script copying is needed. Keep both manifest versions and the Xcode marketing versions in sync.

- `shared.js` supplies storage keys, settings defaults, URL parsing and the prompt timeout.
- `background.js` manages tab events, queues, session state, badges and alarms. Edge declares content scripts in its manifest. Safari registers them at startup and installation.
- `pageGuard.js` wraps `window.open` in the page world. It connects to the isolated `content.js` at document start through a detached DOM node. The page guard runs alongside browser-level tab monitoring.
- `content.js` handles link clicks, dialogs and overlay detection. Ordinary frame navigation through `_parent` and `_top` passes through.
- `popup.html`, `popup.js` and `popup.css` provide the toolbar interface.

Pending tab IDs, destination URLs and decision deadlines are kept in session storage while needed. The worker restores timers after a restart. Browser alarms provide a backup and can run late during sleep. An expired answer is rejected even if the alarm has not fired yet.

## Tests

Run `node --test tests/*.test.js` from the project folder.

## Manual Edge Package

To make a ZIP by hand, include the root `manifest.json`, `shared.js`, `background.js`, `content.js`, `pageGuard.js`, `popup.html`, `popup.css`, `popup.js` and the `icons/` folder. Keep the manifest at the ZIP root. Local packages in `dist/` are ignored by Git. Extract the ZIP before using **Load unpacked**.
