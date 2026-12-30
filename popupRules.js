// The browser applies this extra policy before parsing a protected document.
// Keep existing site policies intact. Omitting allow-popups also covers child
// frames, including a frame used synchronously before its scripts can start.
const POPUP_POLICY = [
  "sandbox", "allow-scripts", "allow-same-origin", "allow-forms", "allow-modals",
  "allow-downloads", "allow-pointer-lock", "allow-orientation-lock", "allow-presentation",
  "allow-top-navigation", "allow-storage-access-by-user-activation"
].join(" ");

function popupRule(id, origin) {
  return {
    id,
    priority: 1,
    action: {
      type: "modifyHeaders",
      responseHeaders: [
        { header: "content-security-policy", operation: "append", value: POPUP_POLICY }
      ]
    },
    condition: {
      // The leading anchor and trailing slash include scheme and exact port.
      urlFilter: "|" + origin + "/",
      resourceTypes: ["main_frame"]
    }
  };
}

let ruleUpdates = Promise.resolve();

async function reconcilePopupRules() {
  const dnr = chrome.declarativeNetRequest;
  if (!dnr?.updateDynamicRules || !dnr.getDynamicRules) return false;

  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const enabled = stored[STORAGE_KEY] || {};
  const origins = Object.keys(enabled).filter(origin => enabled[origin] && getOrigin(origin) === origin);
  // AntiTabs owns its dynamic rules. Keep matching IDs so an unrelated
  // toggle doesn't invalidate every protected origin.
  const wanted = new Map(origins.map(origin => ["|" + origin + "/", origin]));
  const current = await dnr.getDynamicRules();
  const removeRuleIds = [];
  const used = new Set();
  for (const rule of current) {
    const { urlFilter, resourceTypes } = rule.condition;
    const headers = rule.action.responseHeaders;
    if (wanted.has(urlFilter) && resourceTypes?.length === 1 && resourceTypes[0] === "main_frame" &&
        rule.action.type === "modifyHeaders" && headers?.length === 1 &&
        headers[0].header === "content-security-policy" && headers[0].operation === "append" &&
        headers[0].value === POPUP_POLICY) {
      wanted.delete(urlFilter);
      used.add(rule.id);
    } else {
      removeRuleIds.push(rule.id);
    }
  }

  let id = 1;
  const addRules = [];
  for (const origin of wanted.values()) {
    while (used.has(id)) id++;
    addRules.push(popupRule(id++, origin));
  }
  if (addRules.length || removeRuleIds.length) {
    await dnr.updateDynamicRules({ removeRuleIds, addRules });
  }
  return true;
}

function syncPopupRules() {
  ruleUpdates = ruleUpdates.then(reconcilePopupRules).catch(error => {
    console.warn("AntiTabs could not update browser popup rules", error);
    return false;
  });
  return ruleUpdates;
}
