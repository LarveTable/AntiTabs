// Loaded in the worker, popup and isolated content world only.
const STORAGE_KEY = "enabledOrigins";
const STATS_KEY = "sessionStats";
const ALLOW_NEXT_KEY = "allowNextTabOrigins";
const SETTINGS_KEY = "behaviorSettings";
const DECISION_TIMEOUT_MS = 20000;

function parseWebUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function getOrigin(url) {
  return parseWebUrl(url)?.origin ?? null;
}

function normalizeSettings(settings) {
  return {
    linkHandling: settings?.linkHandling === "current" ? "current" : "ask",
    confirmPopupTabs: settings?.confirmPopupTabs === true
  };
}
