const toggle = document.querySelector("#toggle");
const siteLabel = document.querySelector("#site");
const stateLabel = document.querySelector("#stateLabel");
const message = document.querySelector("#message");
const reloadNotice = document.querySelector("#reloadNotice");
const reloadText = document.querySelector("#reloadText");
const reloadButton = document.querySelector("#reloadButton");
const allowNextPanel = document.querySelector("#allowNextPanel");
const allowNextTitle = document.querySelector("#allowNextTitle");
const allowNextDescription = document.querySelector("#allowNextDescription");
const allowNextButton = document.querySelector("#allowNextButton");
const linkHandling = document.querySelector("#linkHandling");
const confirmPopupTabs = document.querySelector("#confirmPopupTabs");
const tabsClosedCount = document.querySelector("#tabsClosedCount");
const popupsBlockedCount = document.querySelector("#popupsBlockedCount");
const overlaysShieldedCount = document.querySelector("#overlaysShieldedCount");
const linksKeptCount = document.querySelector("#linksKeptCount");
const recentEvents = document.querySelector("#recentEvents");
const emptyStats = document.querySelector("#emptyStats");

let currentOrigin = null;
let currentTabId = null;
let currentProtectionEnabled = false;
let currentAllowNextEnabled = false;
let settingsWriteQueue = Promise.resolve();

function applySettings(settings) {
  const normalized = normalizeSettings(settings);
  linkHandling.value = normalized.linkHandling;
  confirmPopupTabs.checked = normalized.confirmPopupTabs;
}

async function loadSettings() {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  applySettings(result[SETTINGS_KEY]);
}

function saveSettings() {
  const settings = normalizeSettings({
    linkHandling: linkHandling.value,
    confirmPopupTabs: confirmPopupTabs.checked
  });

  settingsWriteQueue = settingsWriteQueue.catch(() => {}).then(() =>
    chrome.storage.local.set({ [SETTINGS_KEY]: settings }));
  return settingsWriteQueue;
}

function setMessage(text) {
  message.textContent = text;
  message.hidden = !text;
}

function updateState(isEnabled) {
  currentProtectionEnabled = isEnabled;
  toggle.checked = isEnabled;
  stateLabel.textContent = isEnabled ? "Protection on" : "Protection off";
  updateAllowNextState(currentAllowNextEnabled);
}

function updateAllowNextState(isEnabled) {
  currentAllowNextEnabled = isEnabled;
  allowNextPanel.classList.toggle("is-active", isEnabled);
  allowNextTitle.textContent = isEnabled ? "One tab is allowed" : "Allow next tab";
  allowNextDescription.textContent = isEnabled
    ? "The next web link or popup can open once."
    : "Allow one web link or popup to open a tab.";
  allowNextButton.textContent = isEnabled ? "Cancel" : "Allow once";
  allowNextButton.disabled = !currentOrigin || !currentProtectionEnabled;
}

function formatEventTime(timestamp) {
  return new Intl.DateTimeFormat([], {
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(timestamp));
}

function renderStats(stats) {
  const counts = (stats && stats.counts) || {};
  const events = (stats && stats.recentEvents) || [];

  tabsClosedCount.textContent = counts.tabsClosed || 0;
  popupsBlockedCount.textContent = counts.popupsBlocked || 0;
  overlaysShieldedCount.textContent = counts.overlaysShielded || 0;
  linksKeptCount.textContent = counts.linksKept || 0;

  recentEvents.replaceChildren();
  emptyStats.hidden = events.length > 0;

  for (const event of events) {
    const item = document.createElement("li");
    const label = document.createElement("strong");
    const meta = document.createElement("span");

    label.textContent = event.label || "Protection applied";
    meta.textContent = [event.origin, event.timestamp && formatEventTime(event.timestamp)]
      .filter(Boolean)
      .join(" · ");

    item.append(label, meta);
    recentEvents.append(item);
  }
}

async function refreshStats() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "ANTITABS_GET_STATS" });
    renderStats(response && response.stats);
  } catch {
    renderStats(null);
  }
}

async function readAllowNextState(origin) {
  if (!origin) {
    return false;
  }

  try {
    const response = await chrome.runtime.sendMessage({
      type: "ANTITABS_GET_ALLOW_NEXT",
      origin
    });
    return Boolean(response && response.allowNextTab);
  } catch {
    return false;
  }
}

async function readEnabledOrigins() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return result[STORAGE_KEY] || {};
}

async function setOriginEnabled(origin, isEnabled) {
  const enabledOrigins = await readEnabledOrigins();

  if (isEnabled) {
    enabledOrigins[origin] = true;
  } else {
    delete enabledOrigins[origin];
  }

  await chrome.storage.local.set({ [STORAGE_KEY]: enabledOrigins });
}

async function notifyActiveTab(isEnabled) {
  if (!currentTabId) {
    return;
  }

  try {
    await chrome.tabs.sendMessage(currentTabId, {
      type: "ANTITABS_STATE",
      origin: currentOrigin,
      enabled: isEnabled
    });
  } catch {
    // The content script may not be available on browser-owned pages.
  }
}

async function initialize() {
  await loadSettings();
  await refreshStats();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab || !tab.url) {
    siteLabel.textContent = "No active website found.";
    updateAllowNextState(false);
    setMessage("Open a website tab to use AntiTabs.");
    return;
  }

  currentTabId = tab.id;
  currentOrigin = getOrigin(tab.url);

  if (!currentOrigin) {
    siteLabel.textContent = "This page is not a website.";
    updateAllowNextState(false);
    setMessage("AntiTabs works on http and https pages.");
    return;
  }

  siteLabel.textContent = currentOrigin;
  const enabledOrigins = await readEnabledOrigins();
  updateState(Boolean(enabledOrigins[currentOrigin]));
  updateAllowNextState(await readAllowNextState(currentOrigin));
  await syncRules(false);
  toggle.disabled = false;
}

async function syncRules(showReload) {
  const response = await chrome.runtime.sendMessage({ type: "ANTITABS_SYNC_RULES" }).catch(() => null);
  if (!response?.ready) {
    reloadNotice.hidden = true;
    if (!currentProtectionEnabled && !showReload) return;
    setMessage(currentProtectionEnabled
      ? "Browser rules unavailable. Page protection is still active, but some tabs may flash."
      : "Could not verify removal of browser rules. Reopen AntiTabs to retry.");
    return;
  }
  setMessage("");
  reloadText.textContent = currentProtectionEnabled
    ? "Reload to block popups before the page starts."
    : "Reload to let this site open tabs again.";
  reloadNotice.hidden = !showReload;
}

toggle.addEventListener("change", async () => {
  if (!currentOrigin) return;
  const isEnabled = toggle.checked;
  toggle.disabled = true;
  reloadNotice.hidden = true;
  try {
    await setOriginEnabled(currentOrigin, isEnabled);
    updateState(isEnabled);
    if (!isEnabled) {
      await chrome.runtime.sendMessage({
        type: "ANTITABS_SET_ALLOW_NEXT", origin: currentOrigin, allowNextTab: false
      });
      updateAllowNextState(false);
    }
    await Promise.all([notifyActiveTab(isEnabled), syncRules(true), refreshStats()]);
  } catch {
    updateState(currentProtectionEnabled);
    setMessage("Could not finish changing protection. Reopen AntiTabs to retry.");
  } finally {
    toggle.disabled = false;
  }
});

reloadButton.addEventListener("click", async () => {
  reloadButton.disabled = true;
  try {
    const tab = await chrome.tabs.get(currentTabId);
    if (getOrigin(tab.url) !== currentOrigin) {
      setMessage("The website changed. Reopen AntiTabs.");
      return;
    }
    await chrome.tabs.reload(currentTabId);
    reloadNotice.hidden = true;
  } catch {
    setMessage("Reload this website manually to apply the change.");
  } finally {
    reloadButton.disabled = false;
  }
});

allowNextButton.addEventListener("click", async () => {
  if (!currentOrigin || !currentProtectionEnabled) {
    return;
  }

  allowNextButton.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ANTITABS_SET_ALLOW_NEXT",
      origin: currentOrigin,
      allowNextTab: !currentAllowNextEnabled
    });
    if (typeof response?.allowNextTab !== "boolean") {
      throw new Error("Missing allowance state");
    }
    updateAllowNextState(response.allowNextTab);
    setMessage("");
  } catch {
    updateAllowNextState(await readAllowNextState(currentOrigin));
    setMessage("Could not change the allowance. Try again.");
  }
});

linkHandling.addEventListener("change", () => {
  saveSettings().catch(() => setMessage("Could not save settings. Try again."));
});

confirmPopupTabs.addEventListener("change", () => {
  saveSettings().catch(() => setMessage("Could not save settings. Try again."));
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[SETTINGS_KEY]) {
    applySettings(changes[SETTINGS_KEY].newValue);
  }

  if (areaName === "session" && changes[STATS_KEY]) {
    renderStats(changes[STATS_KEY].newValue);
  }

  if (areaName === "session" && changes[ALLOW_NEXT_KEY] && currentOrigin) {
    const allowNextOrigins = changes[ALLOW_NEXT_KEY].newValue || {};
    updateAllowNextState(Boolean(allowNextOrigins[currentOrigin]));
  }
});

initialize().catch(() => {
  siteLabel.textContent = "AntiTabs could not load.";
  setMessage("Try reopening the popup on a website tab.");
  refreshStats();
});
