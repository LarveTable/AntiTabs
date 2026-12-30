importScripts("shared.js", "popupRules.js");

const PENDING_STATE_KEY = "pendingActions";
const MAX_RECENT_EVENTS = 8;
const PENDING_TAB_TIMEOUT_MS = 10000;
const BADGE_CLEAR_DELAY_MS = 3000;
const ALLOW_BADGE_TEXT = "1";
const DECISION_ALARM_PREFIX = "antitabs-decision:";
const TAB_ALARM_PREFIX = "antitabs-pending-tab:";
const SAFARI_CONTENT_SCRIPTS = [
  {
    id: "antitabs-page-guard",
    js: ["pageGuard.js"],
    matches: ["<all_urls>"],
    runAt: "document_start",
    allFrames: true,
    matchOriginAsFallback: true,
    world: "MAIN",
    persistAcrossSessions: true
  },
  {
    id: "antitabs-content",
    js: ["shared.js", "content.js"],
    matches: ["<all_urls>"],
    runAt: "document_start",
    allFrames: true,
    matchOriginAsFallback: true,
    world: "ISOLATED",
    persistAcrossSessions: true
  }
];
const ICON_PATHS = {
  active: {
    16: "icons/active-16.png",
    32: "icons/active-32.png",
    48: "icons/active-48.png",
    128: "icons/active-128.png"
  },
  inactive: {
    16: "icons/unactive-16.png",
    32: "icons/unactive-32.png",
    48: "icons/unactive-48.png",
    128: "icons/unactive-128.png"
  }
};
const pendingProtectedTabs = new Map();
const openingTabUrls = new Map();
const pendingDecisions = new Map();
let nextDecisionId = 0;
let statsWriteQueue = Promise.resolve();
let allowNextWriteQueue = Promise.resolve();
const badgePulses = new Map();
let contentScriptRegistration = Promise.resolve();
let pendingStateWriteQueue = Promise.resolve();

const pendingStateReady = (async () => {
  // Only restore tab IDs within the current browser session.
  const stored = (await chrome.storage.session.get(PENDING_STATE_KEY))[PENDING_STATE_KEY] || {};
  const openers = new Set();
  for (const decision of stored.decisions || []) {
    pendingDecisions.set(decision.promptId, decision);
    openers.add(decision.openerTabId);
    if (decision.deadline) scheduleDecision(decision);
  }
  for (const pendingTab of stored.tabs || []) {
    pendingProtectedTabs.set(pendingTab.tabId, pendingTab);
    schedulePendingTab(pendingTab.tabId, pendingTab);
  }
  for (const opener of openers) {
    showNextDecision(opener).catch(console.error);
  }
})().catch((error) => {
  console.error("AntiTabs could not restore pending actions", error);
});

function savePendingState() {
  const state = {
    decisions: [...pendingDecisions.values()].map(({ timeoutId, sending, ...decision }) => decision),
    tabs: [...pendingProtectedTabs.entries()].map(([tabId, { timeoutId, ...tab }]) => ({
      tabId, ...tab
    }))
  };
  const write = pendingStateWriteQueue.catch(() => {}).then(async () => {
    await pendingStateReady;
    await chrome.storage.session.set({ [PENDING_STATE_KEY]: state });
  });
  pendingStateWriteQueue = write.catch((error) => console.error("Could not save pending actions", error));
  return pendingStateWriteQueue;
}

async function ensureContentScripts() {
  // Edge declares both scripts in its manifest. Only the Safari wrapper registers them here.
  if (chrome.runtime.getManifest().content_scripts?.length) {
    return;
  }

  const registration = contentScriptRegistration.catch(() => {}).then(async () => {
    const registered = await chrome.scripting.getRegisteredContentScripts({
      ids: SAFARI_CONTENT_SCRIPTS.map((script) => script.id)
    });
    const registeredById = new Map(registered.map((script) => [script.id, script]));

    // Register the main-world guard first so it is ready when content.js sends state.
    const failedScripts = [];
    for (const script of SAFARI_CONTENT_SCRIPTS) {
      const existing = registeredById.get(script.id);
      try {
        if (!existing) {
          await chrome.scripting.registerContentScripts([script]);
        } else if (existing.js.join() !== script.js.join()) {
          await chrome.scripting.updateContentScripts([script]);
        }
      } catch (error) {
        failedScripts.push({ id: script.id, error });
      }
    }
    if (failedScripts.length) {
      throw new AggregateError(
        failedScripts.map(({ error }) => error),
        `Could not register Safari content scripts: ${failedScripts.map(({ id }) => id).join(", ")}`
      );
    }
  });
  contentScriptRegistration = registration.catch(() => {});
  return registration;
}

const DEFAULT_STATS = {
  counts: {
    allowedTabs: 0,
    tabsClosed: 0,
    popupsBlocked: 0,
    linksKept: 0,
    overlaysShielded: 0,
    iframeOverlaysShielded: 0,
    clickLayersShielded: 0
  },
  recentEvents: []
};

const EVENT_DETAILS = {
  allowedNextTab: {
    countKeys: ["allowedTabs"],
    label: "Tab allowed once"
  },
  adTabClosed: {
    countKeys: ["tabsClosed"],
    label: "Popup tab closed"
  },
  scriptPopupBlocked: {
    countKeys: ["popupsBlocked"],
    label: "Script popup blocked"
  },
  newTabLinkKept: {
    countKeys: ["linksKept"],
    label: "New-tab link kept here"
  },
  newTabLinkOpened: {
    countKeys: [],
    label: "New-tab link opened in a new tab"
  },
  newTabLinkDismissed: {
    countKeys: [],
    label: "New-tab link left unopened"
  },
  popupTabAllowed: {
    countKeys: ["allowedTabs"],
    label: "Popup tab allowed after asking"
  },
  iframeOverlayShielded: {
    countKeys: ["overlaysShielded", "iframeOverlaysShielded"],
    label: "Invisible iframe neutralized"
  },
  clickLayerShielded: {
    countKeys: ["overlaysShielded", "clickLayersShielded"],
    label: "Transparent click layer neutralized"
  }
};

async function readBehaviorSettings() {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  return normalizeSettings(result[SETTINGS_KEY]);
}

function getStorageSession() {
  return chrome.storage.session || chrome.storage.local;
}

function getTargetKind(url) {
  if (!url) {
    return "unknown";
  }

  try {
    const parsedUrl = new URL(url);

    if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
      return "web";
    }

    if (parsedUrl.protocol === "about:" && parsedUrl.pathname === "blank") {
      return "blank";
    }

    return "internal";
  } catch {
    return "unknown";
  }
}

function getTargetUrl(tab) {
  return tab.pendingUrl || tab.url || "";
}

async function updateActionIconForTab(tab) {
  if (!tab || tab.id == null) {
    return;
  }

  const origin = getOrigin(getTargetUrl(tab));
  const isEnabled = await isOriginEnabled(origin);
  if (!isEnabled) clearPulse(tab.id);
  await setBadge(tab.id, origin, isEnabled && await isAllowNextEnabled(origin));

  try {
    await chrome.action.setIcon({
      tabId: tab.id,
      path: isEnabled ? ICON_PATHS.active : ICON_PATHS.inactive
    });
  } catch {
    // Some browser-owned pages do not accept per-tab action updates.
  }
}

async function updateActionIconForTabId(tabId) {
  const tab = await getTab(tabId);
  await updateActionIconForTab(tab);
}

async function updateAllActionIcons() {
  const tabs = await chrome.tabs.query({});

  await Promise.all(tabs.map((tab) => updateActionIconForTab(tab)));
}

async function shouldSkipIconUpdateForNewTab(tab) {
  if (!tab || tab.openerTabId == null) {
    return false;
  }

  const openerTab = await getTab(tab.openerTabId);
  const openerOrigin = openerTab && getOrigin(openerTab.url);

  if (!(await isOriginEnabled(openerOrigin))) {
    return false;
  }

  const targetKind = getTargetKind(getTargetUrl(tab));

  if (targetKind === "internal") {
    return false;
  }

  if (await isAllowNextEnabled(openerOrigin)) {
    return false;
  }

  return true;
}

function clearPulse(tabId) {
  clearTimeout(badgePulses.get(tabId)?.timer);
  badgePulses.delete(tabId);
}

async function setBadge(tabId, origin, armed, pulse = false) {
  const prior = badgePulses.get(tabId);
  if (!armed && !pulse && prior && prior.origin === origin) return;
  clearPulse(tabId);
  let text = armed ? ALLOW_BADGE_TEXT : "";
  if (!armed && pulse) {
    const count = (prior?.origin === origin ? prior.count : 0) + 1;
    text = `+${Math.min(count, 9)}`;
    const timer = setTimeout(() => {
      badgePulses.delete(tabId);
      updateActionIconForTabId(tabId);
    }, BADGE_CLEAR_DELAY_MS);
    badgePulses.set(tabId, { origin, count, timer });
  }
  try {
    await Promise.all([
      chrome.action.setBadgeText({ tabId, text }),
      chrome.action.setBadgeBackgroundColor({ tabId, color: armed ? "#f59e0b" : "#246bfe" }),
      chrome.action.setBadgeTextColor?.({ tabId, color: armed ? "#111827" : "#ffffff" })
    ]);
  } catch {
    // The target may have closed while its toolbar was being updated.
  }
}

async function matchingTabs(origin) {
  if (!origin) return [];
  const tabs = await chrome.tabs.query({}).catch(() => []);
  return tabs.filter((tab) => tab.id != null && getOrigin(getTargetUrl(tab)) === origin);
}

async function pulseBadge(origin) {
  const tabs = await matchingTabs(origin);
  const armed = await isAllowNextEnabled(origin);
  await Promise.all(tabs.map((tab) => setBadge(tab.id, origin, armed, true)));
}

async function isOriginEnabled(origin) {
  if (!origin) {
    return false;
  }

  const result = await chrome.storage.local.get(STORAGE_KEY);
  return Boolean((result[STORAGE_KEY] || {})[origin]);
}

async function readAllowNextOrigins() {
  const result = await getStorageSession().get(ALLOW_NEXT_KEY);
  return result[ALLOW_NEXT_KEY] || {};
}

async function isAllowNextEnabled(origin) {
  if (!origin) {
    return false;
  }

  const allowNextOrigins = await readAllowNextOrigins();
  return Boolean(allowNextOrigins[origin]);
}

async function notifyAllowNextState(origin, isEnabled) {
  const tabs = await matchingTabs(origin);
  await Promise.all(tabs.map(async (tab) => {
    await setBadge(tab.id, origin, isEnabled);
    await chrome.tabs.sendMessage(tab.id, {
      type: "ANTITABS_ALLOW_NEXT_STATE",
      origin,
      allowNextTab: isEnabled
    }).catch(() => {});
  }));
}

function queueAllowNextChange(change) {
  const result = allowNextWriteQueue.catch(() => {}).then(change);
  allowNextWriteQueue = result.catch(() => {});
  return result;
}

async function setAllowNextOrigin(origin, isEnabled) {
  if (!origin) {
    return false;
  }

  return queueAllowNextChange(async () => {
    const allowNextOrigins = await readAllowNextOrigins();

    if (isEnabled) {
      allowNextOrigins[origin] = true;
    } else {
      delete allowNextOrigins[origin];
    }

    await getStorageSession().set({ [ALLOW_NEXT_KEY]: allowNextOrigins });
    await notifyAllowNextState(origin, isEnabled);
    return Boolean(allowNextOrigins[origin]);
  });
}

async function consumeAllowNextOrigin(origin) {
  if (!origin) {
    return false;
  }

  return queueAllowNextChange(async () => {
    const allowNextOrigins = await readAllowNextOrigins();

    if (!allowNextOrigins[origin]) {
      return false;
    }

    delete allowNextOrigins[origin];
    await getStorageSession().set({ [ALLOW_NEXT_KEY]: allowNextOrigins });
    await notifyAllowNextState(origin, false);
    return true;
  });
}

function createEmptyStats() {
  return {
    counts: { ...DEFAULT_STATS.counts },
    recentEvents: []
  };
}

function normalizeStats(stats) {
  const normalizedStats = createEmptyStats();

  if (!stats || typeof stats !== "object") {
    return normalizedStats;
  }

  normalizedStats.counts = {
    ...normalizedStats.counts,
    ...(stats.counts || {})
  };
  normalizedStats.recentEvents = Array.isArray(stats.recentEvents) ? stats.recentEvents : [];

  return normalizedStats;
}

async function readStats() {
  const result = await getStorageSession().get(STATS_KEY);
  return normalizeStats(result[STATS_KEY]);
}

async function writeStats(stats) {
  await getStorageSession().set({ [STATS_KEY]: normalizeStats(stats) });
}

async function recordProtectionEvent(eventType, details = {}, options = {}) {
  const eventDetails = EVENT_DETAILS[eventType];

  if (!eventDetails) {
    return;
  }

  if (options.pulse !== false) {
    await pulseBadge(details.origin);
  }

  statsWriteQueue = statsWriteQueue.catch(() => {}).then(async () => {
    const stats = await readStats();

    for (const countKey of eventDetails.countKeys) {
      stats.counts[countKey] = (stats.counts[countKey] || 0) + 1;
    }

    stats.recentEvents = [
      {
        eventType,
        label: eventDetails.label,
        origin: details.origin || null,
        timestamp: Date.now()
      },
      ...stats.recentEvents
    ].slice(0, MAX_RECENT_EVENTS);

    await writeStats(stats);
  });

  await statsWriteQueue;
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
    return true;
  } catch {
    // The tab may already be closed by the time the service worker runs.
    return false;
  }
}

async function dismissDecisionInPage(decision) {
  try {
    await chrome.tabs.sendMessage(decision.openerTabId, {
      type: "ANTITABS_DISMISS_DECISION",
      promptId: decision.promptId
    }, { frameId: 0 });
  } catch {
    // The source page may have closed or navigated.
  }
}

async function resolveDecision(promptId, choice, respondingTabId = null) {
  await pendingStateReady;
  const decision = pendingDecisions.get(promptId);

  if (!decision || !decision.deadline || (respondingTabId != null && respondingTabId !== decision.openerTabId)) {
    return false;
  }

  if (decision.kind === "link" && !["current", "new", "stay"].includes(choice)) {
    return false;
  }

  if (decision.kind === "popup" && !["allow", "close"].includes(choice)) {
    return false;
  }

  const late = respondingTabId != null && Date.now() >= decision.deadline;
  if (late) choice = decision.kind === "popup" ? "close" : "stay";

  // Remove synchronously so a competing alarm or second reply cannot act twice.
  removeDecision(decision);
  if (respondingTabId == null) await dismissDecisionInPage(decision);
  try {
    const applied = await applyDecision(decision, choice);
    return applied && !late;
  } finally {
    await showNextDecision(decision.openerTabId);
    await pendingStateWriteQueue;
  }
}

function removeDecision(decision) {
  pendingDecisions.delete(decision.promptId);
  clearTimeout(decision.timeoutId);
  if (decision.deadline) {
    chrome.alarms.clear(DECISION_ALARM_PREFIX + decision.promptId).catch(() => {});
  }
  savePendingState();
}

async function applyDecision(decision, choice) {
  if (decision.kind === "link") {
    if (choice === "current") {
      try {
        await chrome.tabs.update(decision.openerTabId, { url: decision.url });
        await recordProtectionEvent("newTabLinkKept", { origin: decision.origin });
      } catch {
        return false;
      }
    } else if (choice === "new") {
      try {
        await chrome.tabs.create({ url: decision.url });
        await recordProtectionEvent("newTabLinkOpened", { origin: decision.origin }, { pulse: false });
      } catch {
        return false;
      }
    } else {
      await recordProtectionEvent("newTabLinkDismissed", { origin: decision.origin }, { pulse: false });
    }

    return true;
  }

  if (choice === "allow") {
    try {
      await chrome.tabs.update(decision.popupTabId, { active: true });
      await recordProtectionEvent("popupTabAllowed", { origin: decision.origin }, { pulse: false });
      return true;
    } catch {
      return false;
    }
  }

  if (await closeTab(decision.popupTabId)) {
    await recordProtectionEvent("adTabClosed", { origin: decision.origin });
  }

  return true;
}

function scheduleDecision(decision) {
  const { promptId, deadline, kind } = decision;
  decision.timeoutId = setTimeout(() => {
    resolveDecision(promptId, kind === "popup" ? "close" : "stay").catch(console.error);
  }, Math.max(0, deadline - Date.now()));
  backupTimeout(DECISION_ALARM_PREFIX + promptId, deadline);
}

async function backupTimeout(name, when) {
  try {
    await chrome.alarms.create(name, { when });
  } catch (error) {
    console.error("Could not back up AntiTabs timeout", error);
  }
}

async function askForDecision(details) {
  await pendingStateReady;
  const promptId = `${Date.now()}-${++nextDecisionId}`;
  pendingDecisions.set(promptId, { ...details, promptId });
  await savePendingState();
  return showNextDecision(details.openerTabId);
}

// Map insertion order is the queue for each opener. Only its first request
// gets a deadline, so every dialog receives its own full decision window.
async function showNextDecision(openerTabId) {
  const next = [...pendingDecisions.values()].find((item) => item.openerTabId === openerTabId);
  if (!next || next.deadline || next.sending) return true;
  next.sending = true;
  const { promptId, kind, origin, url } = next;
  let shown = false;
  try {
    const response = await chrome.tabs.sendMessage(openerTabId, {
      type: "ANTITABS_SHOW_DECISION", promptId, kind, origin, url
    }, { frameId: 0 });
    shown = response?.shown === true;
  } catch {
    // No receiver after a navigation. Default to staying here or closing.
  }
  if (!pendingDecisions.has(promptId)) return false;
  delete next.sending;
  next.deadline = Date.now() + DECISION_TIMEOUT_MS;
  if (!shown) {
    await resolveDecision(promptId, kind === "popup" ? "close" : "stay");
    return false;
  }
  scheduleDecision(next);
  await savePendingState();
  return true;
}

// A sandboxed page never gets permission to spawn its own windows. The
// worker claims a single allowance across frames and opens a validated URL.
async function openAllowedUrl(message, sender) {
  const origin = getOrigin(sender.tab?.url);
  const url = parseWebUrl(message.url);
  if (!origin || origin !== message.origin || !url || sender.tab.id == null ||
      !(await isOriginEnabled(origin)) || !(await consumeAllowNextOrigin(origin))) {
    return false;
  }
  const options = { url: url.href };
  if (sender.tab.windowId != null) options.windowId = sender.tab.windowId;
  await chrome.tabs.create(options);
  await recordProtectionEvent("allowedNextTab", { origin }, { pulse: false });
  return true;
}

async function handleNewTabLink(url, sender) {
  const tabId = sender.tab && sender.tab.id;
  const origin = sender.tab && getOrigin(sender.tab.url);
  const webUrl = parseWebUrl(url)?.href;

  if (tabId == null || !origin || !webUrl || !(await isOriginEnabled(origin))) {
    return false;
  }

  const settings = await readBehaviorSettings();

  if (settings.linkHandling === "current") {
    try {
      await chrome.tabs.update(tabId, { url: webUrl });
      await recordProtectionEvent("newTabLinkKept", { origin });
      return true;
    } catch {
      return false;
    }
  }

  return askForDecision({ kind: "link", openerTabId: tabId, origin, url: webUrl });
}

async function handlePopupTab(openerTabId, openedTabId, origin, targetUrl) {
  const settings = await readBehaviorSettings();

  if (!settings.confirmPopupTabs) {
    if (await closeTab(openedTabId)) {
      await recordProtectionEvent("adTabClosed", { origin });
    }
    return;
  }

  const popupTab = await getTab(openedTabId);

  if (!popupTab) {
    return;
  }

  try {
    if (popupTab.active) {
      await chrome.tabs.update(openerTabId, { active: true });
    }
  } catch {
    if (await closeTab(openedTabId)) {
      await recordProtectionEvent("adTabClosed", { origin });
    }
    return;
  }

  await askForDecision({
    kind: "popup",
    openerTabId,
    popupTabId: openedTabId,
    origin,
    url: parseWebUrl(targetUrl)?.href ?? null
  });
}

function rememberPendingTab(tabId, origin, openerTabId) {
  forgetPendingTab(tabId);

  const pendingTab = { origin, openerTabId, deadline: Date.now() + PENDING_TAB_TIMEOUT_MS };
  pendingProtectedTabs.set(tabId, pendingTab);
  schedulePendingTab(tabId, pendingTab);
  savePendingState();
}

function schedulePendingTab(tabId, pendingTab) {
  pendingTab.timeoutId = setTimeout(() => expirePendingTab(tabId),
    Math.max(0, pendingTab.deadline - Date.now()));
  backupTimeout(TAB_ALARM_PREFIX + tabId, pendingTab.deadline);
}

function expirePendingTab(tabId) {
  const pendingTab = pendingProtectedTabs.get(tabId);
  if (!pendingTab) return;
  forgetPendingTab(tabId);
  handlePopupTab(pendingTab.openerTabId, tabId, pendingTab.origin, "").catch(console.error);
}

function forgetPendingTab(tabId) {
  const pendingTab = pendingProtectedTabs.get(tabId);

  if (pendingTab) {
    clearTimeout(pendingTab.timeoutId);
  }

  pendingProtectedTabs.delete(tabId);
  if (pendingTab) {
    savePendingState().catch(() => {});
    chrome.alarms.clear(`${TAB_ALARM_PREFIX}${tabId}`).catch(() => {});
  }
}

async function closeIfOpenedByProtectedTab(openerTabId, openedTabId, targetUrl) {
  await pendingStateReady;
  if (openerTabId == null || openedTabId == null) {
    return;
  }

  const openerTab = await getTab(openerTabId);
  const openerOrigin = openerTab && getOrigin(openerTab.url);

  if (!(await isOriginEnabled(openerOrigin))) {
    return;
  }

  let currentTargetUrl = openingTabUrls.get(openedTabId) || targetUrl;

  if (getTargetKind(currentTargetUrl) === "internal") {
    forgetPendingTab(openedTabId);
    return;
  }

  if (await consumeAllowNextOrigin(openerOrigin)) {
    await recordProtectionEvent("allowedNextTab", { origin: openerOrigin }, { pulse: false });
    return;
  }

  currentTargetUrl = openingTabUrls.get(openedTabId) || currentTargetUrl;
  const targetKind = getTargetKind(currentTargetUrl);

  if (targetKind === "internal") {
    return;
  }

  if (targetKind === "unknown") {
    rememberPendingTab(openedTabId, openerOrigin, openerTabId);
    return;
  }

  await handlePopupTab(openerTabId, openedTabId, openerOrigin, currentTargetUrl);
}

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId != null) {
    openingTabUrls.set(tab.id, getTargetUrl(tab));
  }

  shouldSkipIconUpdateForNewTab(tab).then((shouldSkip) => {
    if (!shouldSkip) {
      updateActionIconForTab(tab);
    }
  }).catch(() => {});

  closeIfOpenedByProtectedTab(tab.openerTabId, tab.id, getTargetUrl(tab))
    .catch(() => {})
    .finally(() => openingTabUrls.delete(tab.id));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  pendingStateReady.then(() => handleUpdatedTab(tabId, changeInfo, tab)).catch(() => {});
});

function handleUpdatedTab(tabId, changeInfo, tab) {
  if (changeInfo.status === "loading") discardOpenerDecisions(tabId);
  if (openingTabUrls.has(tabId)) {
    openingTabUrls.set(tabId, changeInfo.url || getTargetUrl(tab) || openingTabUrls.get(tabId));
  }

  const isPendingProtectedTab = pendingProtectedTabs.has(tabId);

  if (!isPendingProtectedTab && (changeInfo.url || changeInfo.status === "complete")) {
    updateActionIconForTab(tab);
  }

  if (!isPendingProtectedTab) {
    return;
  }

  const targetUrl = changeInfo.url || getTargetUrl(tab);
  const targetKind = getTargetKind(targetUrl);

  if (targetKind === "internal") {
    forgetPendingTab(tabId);
    return;
  }

  if (targetKind === "web" || targetKind === "blank") {
    const { origin, openerTabId } = pendingProtectedTabs.get(tabId);
    forgetPendingTab(tabId);

    consumeAllowNextOrigin(origin).then((wasConsumed) => {
      if (!wasConsumed) {
        handlePopupTab(openerTabId, tabId, origin, targetUrl).catch(() => {});
        return;
      }

      recordProtectionEvent("allowedNextTab", { origin }, { pulse: false });
    }).catch(() => {});
    return;
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingStateReady.then(() => handleRemovedTab(tabId)).catch(() => {});
});

function handleRemovedTab(tabId) {
  clearPulse(tabId);
  openingTabUrls.delete(tabId);
  forgetPendingTab(tabId);

  discardOpenerDecisions(tabId);
  for (const decision of pendingDecisions.values()) {
    if (decision.popupTabId !== tabId) continue;
    removeDecision(decision);
    dismissDecisionInPage(decision).then(() => showNextDecision(decision.openerTabId));
  }
}

function discardOpenerDecisions(tabId) {
  for (const decision of pendingDecisions.values()) {
    if (decision.openerTabId !== tabId) continue;
    removeDecision(decision);
    if (decision.deadline) dismissDecisionInPage(decision);
    if (decision.kind === "popup") closeTab(decision.popupTabId);
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  pendingStateReady.then(async () => {
    if (alarm.name.startsWith(DECISION_ALARM_PREFIX)) {
      const promptId = alarm.name.slice(DECISION_ALARM_PREFIX.length);
      const decision = pendingDecisions.get(promptId);
      if (decision) {
        await resolveDecision(promptId, decision.kind === "popup" ? "close" : "stay");
      }
      return;
    }

    if (alarm.name.startsWith(TAB_ALARM_PREFIX)) {
      expirePendingTab(Number(alarm.name.slice(TAB_ALARM_PREFIX.length)));
    }
  }).catch(() => {});
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  updateActionIconForTabId(activeInfo.tabId);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[STORAGE_KEY]) {
    syncPopupRules();
    updateAllActionIcons();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  syncPopupRules();
  ensureContentScripts().catch((error) => console.error("AntiTabs Safari setup failed", error));
  updateAllActionIcons();
});

chrome.runtime.onStartup.addListener(() => {
  syncPopupRules();
  ensureContentScripts().catch((error) => console.error("AntiTabs Safari setup failed", error));
  updateAllActionIcons();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type === undefined) {
    return false;
  }

  if (message.type === "ANTITABS_SYNC_RULES") {
    syncPopupRules().then(ready => sendResponse({ ready }));
    return true;
  }

  if (message.type === "ANTITABS_RECORD_EVENT") {
    const origin = getOrigin(sender.tab?.url);
    if (origin && ["scriptPopupBlocked", "clickLayerShielded", "iframeOverlayShielded"].includes(message.eventType)) {
      recordProtectionEvent(message.eventType, { origin });
    }
    return false;
  }

  if (message.type === "ANTITABS_OPEN_ONCE") {
    openAllowedUrl(message, sender)
      .then(opened => sendResponse({ opened }))
      .catch(() => sendResponse({ opened: false }));
    return true;
  }

  if (message.type === "ANTITABS_HANDLE_LINK") {
    handleNewTabLink(message.url, sender)
      .then((handled) => sendResponse({ handled }))
      .catch(() => sendResponse({ handled: false }));
    return true;
  }

  if (message.type === "ANTITABS_RESOLVE_PROMPT") {
    if (!sender.tab || sender.tab.id == null || sender.frameId !== 0) {
      return false;
    }

    resolveDecision(message.promptId, message.choice, sender.tab.id)
      .then((resolved) => sendResponse({ resolved }))
      .catch(() => sendResponse({ resolved: false }));
    return true;
  }

  if (message.type === "ANTITABS_GET_STATS") {
    readStats().then((stats) => sendResponse({ stats }));
    return true;
  }

  if (message.type === "ANTITABS_GET_ALLOW_NEXT") {
    isAllowNextEnabled(message.origin).then((allowNextTab) => sendResponse({ allowNextTab }));
    return true;
  }

  if (message.type === "ANTITABS_SET_ALLOW_NEXT") {
    if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL("popup.html"))) return false;
    setAllowNextOrigin(message.origin, Boolean(message.allowNextTab))
      .then((allowNextTab) => sendResponse({ allowNextTab }))
      .catch(() => sendResponse({ error: "Could not change allowance" }));
    return true;
  }

  return false;
});
