# Changelog

## 0.1.16 — 2026-12-30

- Added browser-level popup prevention on protected origins using an extra Content Security Policy sandbox. Both manifests now request `declarativeNetRequestWithHostAccess`.
- Added a manual Reload button after toggling protection to apply or remove the page policy. Existing page guards remain active if the browser cannot install rules.
- Blocked scripted new-tab links, last-moment target changes, detached link clicks and new-window form submissions. Ordinary user-clicked web links still follow the link setting.
- Moved Allow once for web URLs into the extension worker so it can authorize one tab without lifting the page policy. Blank windows, script-controlled handles and replaying forms are unsupported.
- Added tests for rule synchronization, allowance races, form and link guards, and browser-level tab creation, focus changes and network requests.

## 0.1.15 — 2026-12-30

- Combined Edge and macOS Safari development on `master`. Both use the same scripts, popup and icons with separate manifests. Safari requires 18.4 or later.
- Shared storage keys, settings defaults, URL parsing and the decision timeout across extension contexts.
- Replaced public page messages with a one-time connection to the page guard at document start.
- Preserved pending tabs and prompts across service worker restarts using session storage, deadlines and backup alarms.
- Gave each queued dialog 20 seconds from display and rejected expired answers.
- Preserved normal frame navigation and right-click behavior.
- Added a Cancel action for Allow once and limited toolbar badges to tabs on the relevant origin.
- Added regression tests for page guard isolation, navigation, cancellation, badges, queues, worker recovery and browser-specific setup.

## 0.1.14 — 2026-10-13

- Added global settings for new-tab links: ask first, or open automatically in the current tab.
- Added an optional confirmation for detected popup tabs. A tab waits in the background while the user decides whether to allow or close it.
- Made **Allow once** consume exactly one new-tab allowance, including when tabs open together.
- Updated overlay detection to scan changed content and tracked viewport candidates instead of repeatedly scanning the entire page.
- Shortened long destination URLs in decision dialogs while retaining the complete URL for the chosen action.
- Added unit tests for tab decisions, popup settings, overlay scanning, and Allow once.
- Ignored macOS `.DS_Store` files in the repository.
