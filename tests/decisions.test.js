const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const code = fs.readFileSync(path.join(__dirname, "../background.js"), "utf8");
const ORIGIN = "https://example.com";
const LINK = "https://destination.example/path";
const POPUP = "https://ads.example/offer";

function createBackground(settings, initialData = {}) {
  const data = {
    enabledOrigins: { [ORIGIN]: true },
    allowNextTabOrigins: {},
    ...(settings && { behaviorSettings: settings }),
    ...structuredClone(initialData)
  };
  const tabs = new Map([
    [10, { id: 10, url: `${ORIGIN}/page`, active: true }],
    [20, { id: 20, url: POPUP, active: true, openerTabId: 10 }]
  ]);
  const sent = [];
  const badges = new Map();
  const updated = [];
  const created = [];
  const removed = [];
  const timers = new Map();
  const alarms = new Map();
  const listeners = {};
  let timerId = 0;
  const on = (name) => ({ addListener(listener) { listeners[name] = listener; } });
  const storage = {
    async get(key) { return { [key]: structuredClone(data[key]) }; },
    async set(values) { Object.assign(data, structuredClone(values)); }
  };
  const chrome = {
    storage: { local: storage, session: storage, onChanged: on("storageChanged") },
    tabs: {
      onCreated: on("tabCreated"),
      onUpdated: on("tabUpdated"),
      onRemoved: on("tabRemoved"),
      onActivated: on("tabActivated"),
      async get(id) {
        if (!tabs.has(id)) throw new Error("Tab not found");
        return tabs.get(id);
      },
      async query() { return [...tabs.values()]; },
      async sendMessage(tabId, message, options) { sent.push({ tabId, message, options }); return { shown: true }; },
      async update(tabId, changes) {
        if (!tabs.has(tabId)) throw new Error("Tab not found");
        updated.push({ tabId, changes: structuredClone(changes) });
        Object.assign(tabs.get(tabId), changes);
        if (changes.active) {
          for (const [id, tab] of tabs) if (id !== tabId) tab.active = false;
        }
        return tabs.get(tabId);
      },
      async create(options) {
        created.push(structuredClone(options));
        return { id: 30 + created.length, ...options };
      },
      async remove(tabId) { removed.push(tabId); tabs.delete(tabId); }
    },
    runtime: { onInstalled: on("installed"), onStartup: on("startup"), onMessage: on("message") },
    alarms: {
      onAlarm: on("alarm"),
      async create(name, info) { alarms.set(name, info); },
      async clear(name) { return alarms.delete(name); }
    },
    action: {
      async setIcon() {},
      setBadgeText({ tabId, text }) { badges.set(tabId, text); },
      setBadgeBackgroundColor() {},
      setBadgeTextColor() {}
    }
  };
  const context = vm.createContext({
    chrome,
    Date: { now: () => 100000 },
    URL,
    setTimeout(callback, delay) {
      const id = ++timerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); }
  });
  require("./helpers").loadScript(context, code);

  return {
    data, tabs, sent, updated, created, removed, timers, alarms, listeners, badges,
    call(expression) { return vm.runInContext(expression, context); },
    message(message, sender = { tab: tabs.get(10), frameId: 0 }) {
      return new Promise((resolve) => {
        const asyncResponse = listeners.message(message, sender, (response) => resolve(structuredClone(response)));
        if (!asyncResponse) resolve(undefined);
      });
    },
    prompt() {
      return sent.findLast(({ message }) => message.type === "ANTITABS_SHOW_DECISION")?.message;
    },
    async fireTimer(delay) {
      const [id, timer] = [...timers].find(([, entry]) => entry.delay === delay) || [];
      assert.ok(timer, `Expected a ${delay} ms timer`);
      timers.delete(id);
      await timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

test("new-tab links ask first by default and stay unopened when declined", async () => {
  const bg = createBackground();
  assert.deepEqual(await bg.message({ type: "ANTITABS_HANDLE_LINK", url: LINK }), { handled: true });
  assert.equal(bg.prompt().kind, "link");
  assert.equal(bg.prompt().url, LINK);
  assert.deepEqual(bg.updated, []);
  assert.deepEqual(bg.created, []);

  const result = await bg.message({
    type: "ANTITABS_RESOLVE_PROMPT", promptId: bg.prompt().promptId, choice: "stay"
  });
  assert.deepEqual(result, { resolved: true });
  assert.deepEqual(bg.updated, []);
  assert.deepEqual(bg.created, []);
  assert.equal(bg.data.sessionStats.recentEvents[0].eventType, "newTabLinkDismissed");
});

test("link prompt can open here or in a new tab", async () => {
  const here = createBackground();
  await here.message({ type: "ANTITABS_HANDLE_LINK", url: LINK });
  await here.message({ type: "ANTITABS_RESOLVE_PROMPT", promptId: here.prompt().promptId, choice: "current" });
  assert.deepEqual(here.updated, [{ tabId: 10, changes: { url: LINK } }]);
  assert.equal(here.data.sessionStats.counts.linksKept, 1);

  const separate = createBackground();
  await separate.message({ type: "ANTITABS_HANDLE_LINK", url: LINK });
  await separate.message({ type: "ANTITABS_RESOLVE_PROMPT", promptId: separate.prompt().promptId, choice: "new" });
  assert.deepEqual(separate.created, [{ url: LINK }]);
  assert.deepEqual(separate.updated, []);
  assert.equal(separate.data.sessionStats.recentEvents[0].eventType, "newTabLinkOpened");
});

test("legacy link setting opens here immediately and invalid links are ignored", async () => {
  const bg = createBackground({ linkHandling: "current" });
  assert.deepEqual(await bg.message({ type: "ANTITABS_HANDLE_LINK", url: LINK }), { handled: true });
  assert.deepEqual(bg.updated, [{ tabId: 10, changes: { url: LINK } }]);
  assert.equal(bg.prompt(), undefined);
  assert.deepEqual(await bg.message({ type: "ANTITABS_HANDLE_LINK", url: "javascript:alert(1)" }), { handled: false });
});

test("popup closer remains automatic by default", async () => {
  const bg = createBackground();
  await bg.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  assert.deepEqual(bg.removed, [20]);
  assert.equal(bg.prompt(), undefined);
  assert.equal(bg.data.sessionStats.counts.tabsClosed, 1);
});

test("popup confirmation keeps the tab until allowed or closed", async () => {
  const allowed = createBackground({ confirmPopupTabs: true });
  await allowed.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  assert.deepEqual(allowed.removed, []);
  assert.deepEqual(allowed.updated, [{ tabId: 10, changes: { active: true } }]);
  assert.equal(allowed.prompt().kind, "popup");
  await allowed.message({
    type: "ANTITABS_RESOLVE_PROMPT", promptId: allowed.prompt().promptId, choice: "allow"
  });
  assert.deepEqual(allowed.updated.at(-1), { tabId: 20, changes: { active: true } });
  assert.deepEqual(allowed.removed, []);
  assert.equal(allowed.data.sessionStats.recentEvents[0].eventType, "popupTabAllowed");

  const closed = createBackground({ confirmPopupTabs: true });
  await closed.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  await closed.message({
    type: "ANTITABS_RESOLVE_PROMPT", promptId: closed.prompt().promptId, choice: "close"
  });
  assert.deepEqual(closed.removed, [20]);
  assert.equal(closed.data.sessionStats.counts.tabsClosed, 1);
});

test("unanswered popup prompt closes the tab and rejects other tabs' answers", async () => {
  const bg = createBackground({ confirmPopupTabs: true });
  await bg.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  assert.deepEqual(await bg.message(
    { type: "ANTITABS_RESOLVE_PROMPT", promptId: bg.prompt().promptId, choice: "allow" },
    { tab: { id: 999 }, frameId: 0 }
  ), { resolved: false });
  assert.deepEqual(bg.removed, []);
  await bg.fireTimer(20000);
  assert.deepEqual(bg.removed, [20]);
  assert.ok(bg.sent.some(({ message }) => message.type === "ANTITABS_DISMISS_DECISION"));
});

test("Allow once still bypasses popup confirmation", async () => {
  const bg = createBackground({ confirmPopupTabs: true });
  bg.data.allowNextTabOrigins = { [ORIGIN]: true };
  await bg.call(`closeIfOpenedByProtectedTab(10, 20, "${POPUP}")`);
  assert.deepEqual(bg.removed, []);
  assert.equal(bg.prompt(), undefined);
  assert.equal(bg.data.sessionStats.counts.allowedTabs, 1);
  assert.deepEqual(bg.data.allowNextTabOrigins, {});
});

test("a destination reported during onCreated is still prompted", async () => {
  const bg = createBackground({ confirmPopupTabs: true });
  const newTab = bg.tabs.get(20);
  newTab.url = "";
  bg.listeners.tabCreated({ ...newTab });
  newTab.url = POPUP;
  bg.listeners.tabUpdated(20, { url: POPUP }, { ...newTab });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(bg.prompt().url, POPUP);
  assert.deepEqual(bg.removed, []);
});

test("popup decision survives a service worker restart", async () => {
  const original = createBackground({ confirmPopupTabs: true });
  await original.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  const promptId = original.prompt().promptId;
  assert.ok(original.alarms.has(`antitabs-decision:${promptId}`));

  const restarted = createBackground({ confirmPopupTabs: true }, original.data);
  restarted.listeners.alarm({ name: `antitabs-decision:${promptId}` });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(restarted.removed, [20]);
  assert.deepEqual(restarted.data.pendingActions.decisions, []);
});

test("unresolved new tabs survive a service worker restart", async () => {
  const original = createBackground();
  original.call(`rememberPendingTab(20, "${ORIGIN}", 10)`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(original.alarms.has("antitabs-pending-tab:20"));

  const restarted = createBackground(undefined, original.data);
  restarted.listeners.alarm({ name: "antitabs-pending-tab:20" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(restarted.removed, [20]);
  assert.deepEqual(restarted.data.pendingActions.tabs, []);
});

test("queued decisions survive a restart and get a full timeout only once shown", async () => {
  const bg = createBackground({ confirmPopupTabs: true });
  await bg.message({ type: "ANTITABS_HANDLE_LINK", url: LINK });
  await bg.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  assert.equal(bg.sent.filter(item => item.message.type === "ANTITABS_SHOW_DECISION").length, 1);
  assert.equal(bg.alarms.size, 1);
  const [first, queued] = bg.data.pendingActions.decisions;
  assert.equal(first.deadline, 120000);
  assert.equal(queued.deadline, undefined);
  const restarted = createBackground({ confirmPopupTabs: true }, bg.data);
  await restarted.call("pendingStateReady");
  assert.equal(restarted.alarms.size, 1);
  assert.equal((await restarted.message({
    type: "ANTITABS_RESOLVE_PROMPT", promptId: queued.promptId, choice: "allow"
  })).resolved, false);
  restarted.call("Date.now = () => 120000");
  await restarted.fireTimer(20000);
  assert.equal(restarted.prompt().promptId, queued.promptId);
  assert.equal(restarted.data.pendingActions.decisions[0].deadline, 140000);
  assert.deepEqual(restarted.removed, []);
  await restarted.fireTimer(20000);
  assert.deepEqual(restarted.removed, [20]);
  assert.equal(restarted.alarms.size, 0);
});

test("closing the active popup advances the queue, navigating the opener clears it", async () => {
  const bg = createBackground({ confirmPopupTabs: true });
  await bg.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  await bg.message({ type: "ANTITABS_HANDLE_LINK", url: LINK });
  bg.listeners.tabRemoved(20);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bg.prompt().kind, "link");
  assert.equal(bg.alarms.size, 1);
  bg.listeners.tabUpdated(10, { status: "loading" }, bg.tabs.get(10));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(bg.data.pendingActions.decisions, []);
  assert.equal(bg.alarms.size, 0);
});

test("badges follow the origin across tabs without hiding activity on other sites", async () => {
  const bg = createBackground();
  bg.tabs.set(30, { id: 30, url: ORIGIN });
  await bg.call(`setAllowNextOrigin("${ORIGIN}", true)`);
  assert.deepEqual([...bg.badges], [[10, "1"], [30, "1"]]);
  await bg.call('pulseBadge("https://ads.example")');
  assert.equal(bg.badges.get(20), "+1");
  await bg.call(`pulseBadge("${ORIGIN}")`);
  assert.equal(bg.badges.get(10), "1");
  await bg.call('updateActionIconForTab({id: 30, url: "https://elsewhere.example"})');
  assert.equal(bg.badges.get(30), "");
  await bg.call(`setAllowNextOrigin("${ORIGIN}", false)`);
  assert.equal(bg.badges.get(10), "");
  assert.equal(bg.badges.get(20), "+1");
  await bg.fireTimer(3000);
  assert.equal(bg.badges.get(20), "");
  assert.equal(bg.badges.has(undefined), false);
});

test("late answers cannot allow a popup even if the alarm was delayed", async () => {
  const bg = createBackground({ confirmPopupTabs: true });
  await bg.call(`handlePopupTab(10, 20, "${ORIGIN}", "${POPUP}")`);
  bg.call("Date.now = () => 120001");
  const result = await bg.message({
    type: "ANTITABS_RESOLVE_PROMPT", promptId: bg.prompt().promptId, choice: "allow"
  });
  assert.equal(result.resolved, false);
  assert.deepEqual(bg.removed, [20]);
  assert.equal(bg.alarms.size, 0);
});

test("restoring an active prompt preserves the remaining time", async () => {
  const bg = createBackground(undefined, {
    pendingActions: { decisions: [{
      kind: "link", openerTabId: 10, origin: ORIGIN, url: LINK, deadline: 103000, promptId: "saved"
    }] }
  });
  await bg.call("pendingStateReady");
  assert.equal(bg.alarms.get("antitabs-decision:saved").when, 103000);
  await bg.fireTimer(3000);
  assert.deepEqual(bg.created, []);
  assert.deepEqual(bg.updated, []);
  assert.deepEqual(bg.data.pendingActions.decisions, []);
});

test("Allow once authorizes a single extension-created tab across simultaneous frames", async () => {
  const bg = createBackground({ confirmPopupTabs: true }, { allowNextTabOrigins: { [ORIGIN]: true } });
  const message = { type: "ANTITABS_OPEN_ONCE", origin: ORIGIN, url: POPUP };
  const results = await Promise.all([1, 2].map(frameId =>
    bg.message(message, { frameId, tab: { ...bg.tabs.get(10), windowId: 7 } })));
  assert.equal(results.filter(result => result.opened).length, 1);
  assert.deepEqual(bg.created, [{ url: POPUP, windowId: 7 }]);
  assert.deepEqual(bg.data.allowNextTabOrigins, {});
  assert.equal(bg.data.sessionStats.counts.allowedTabs, 1);
  assert.equal(bg.prompt(), undefined);
});

test("the worker rejects unsafe destinations, stale origins and unprotected senders", async () => {
  const bg = createBackground(undefined, { allowNextTabOrigins: { [ORIGIN]: true } });
  const message = { type: "ANTITABS_OPEN_ONCE", origin: ORIGIN, url: POPUP };
  for (const url of ["file:///tmp/foo", "javascript:void(0)", "about:blank", "invalid"]) {
    assert.equal((await bg.message({ ...message, url })).opened, false);
  }
  assert.equal((await bg.message({ ...message, origin: "https://other.example" })).opened, false);
  delete bg.data.enabledOrigins[ORIGIN];
  assert.equal((await bg.message(message)).opened, false);
  assert.deepEqual(bg.created, []);
  assert.equal(bg.data.allowNextTabOrigins[ORIGIN], true);
});
