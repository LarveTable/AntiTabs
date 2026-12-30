const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const code = fs.readFileSync(path.join(__dirname, "../popup.js"), "utf8");

function createPopup(initialSettings) {
  const controls = new Map();
  const data = initialSettings ? { behaviorSettings: initialSettings } : {};
  const changes = [];
  const allowances = [];
  const reloads = [];

  function control(selector) {
    if (!controls.has(selector)) {
      controls.set(selector, {
        value: "ask",
        checked: false,
        hidden: false,
        disabled: false,
        textContent: "",
        listeners: new Map(),
        classList: { toggle() {} },
        addEventListener(name, listener) { this.listeners.set(name, listener); },
        replaceChildren() {},
        append() {}
      });
    }
    return controls.get(selector);
  }

  const chrome = {
    storage: {
      local: {
        async get(key) { return { [key]: structuredClone(data[key]) }; },
        async set(value) { changes.push(structuredClone(value)); Object.assign(data, structuredClone(value)); }
      },
      onChanged: { addListener() {} }
    },
    tabs: {
      async query() { return [{ id: 10, url: "https://example.com" }]; },
      async get() { return { url: "https://example.com" }; },
      async reload(tabId) { reloads.push(tabId); },
      async sendMessage() {}
    },
    runtime: {
      async sendMessage(message) {
        if (message.type === "ANTITABS_SET_ALLOW_NEXT") {
          allowances.push(structuredClone(message));
          return { allowNextTab: message.allowNextTab };
        }
        if (message.type === "ANTITABS_SYNC_RULES") return { ready: true };
        if (message.type === "ANTITABS_GET_STATS") return { stats: null };
        if (message.type === "ANTITABS_GET_ALLOW_NEXT") return { allowNextTab: false };
        return {};
      }
    }
  };
  const document = {
    querySelector: control,
    createElement: () => ({ append() {} })
  };
  const context = vm.createContext({ chrome, document, URL, Intl, Date });
  require("./helpers").loadScript(context, code);

  return {
    data, changes, allowances, reloads, chrome,
    control,
    call(expression) { return vm.runInContext(expression, context); }
  };
}

test("global settings default to asking for links and automatic popup closing", async () => {
  const popup = createPopup();
  await popup.call("initialize()");
  assert.equal(popup.control("#linkHandling").value, "ask");
  assert.equal(popup.control("#confirmPopupTabs").checked, false);
});

test("both global behavior settings are saved together", async () => {
  const popup = createPopup({ linkHandling: "current", confirmPopupTabs: false });
  await popup.call("initialize()");
  assert.equal(popup.control("#linkHandling").value, "current");
  popup.control("#confirmPopupTabs").checked = true;
  popup.control("#confirmPopupTabs").listeners.get("change")();
  await popup.call("settingsWriteQueue");

  assert.deepEqual(popup.changes.at(-1), {
    behaviorSettings: { linkHandling: "current", confirmPopupTabs: true }
  });
  popup.control("#linkHandling").value = "ask";
  popup.control("#linkHandling").listeners.get("change")();
  await popup.call("settingsWriteQueue");
  assert.deepEqual(popup.data.behaviorSettings, {
    linkHandling: "ask", confirmPopupTabs: true
  });
});

test("Allow once can be cancelled without turning off protection", async () => {
  const popup = createPopup();
  await popup.call("initialize()");
  const toggle = popup.control("#toggle");
  const button = popup.control("#allowNextButton");
  assert.equal(button.disabled, true);
  toggle.checked = true;
  await toggle.listeners.get("change")();
  await button.listeners.get("click")();
  assert.equal(button.textContent, "Cancel");
  assert.equal(button.disabled, false);
  await button.listeners.get("click")();
  assert.equal(button.textContent, "Allow once");
  assert.equal(toggle.checked, true);
  assert.deepEqual(popup.allowances.map(({ origin, allowNextTab }) => [origin, allowNextTab]), [
    ["https://example.com", true], ["https://example.com", false]
  ]);
});

test("the reload action waits for rules and never reloads automatically", async () => {
  const popup = createPopup();
  await popup.call("initialize()");
  const toggle = popup.control("#toggle");
  toggle.checked = true;
  await toggle.listeners.get("change")();
  assert.equal(popup.control("#reloadNotice").hidden, false);
  assert.deepEqual(popup.reloads, []);
  await popup.control("#reloadButton").listeners.get("click")();
  assert.deepEqual(popup.reloads, [10]);
  assert.equal(popup.control("#reloadNotice").hidden, true);
});

test("failed browser rule updates warn about partial protection", async () => {
  const popup = createPopup();
  await popup.call("initialize()");
  popup.chrome.runtime.sendMessage = async () => ({ ready: false });
  const toggle = popup.control("#toggle");
  toggle.checked = true;
  await toggle.listeners.get("change")();
  assert.equal(toggle.checked, true);
  assert.match(popup.control("#message").textContent, /Browser rules unavailable/);
  assert.equal(popup.control("#reloadNotice").hidden, true);
});

test("reload refuses to refresh a different website after navigation", async () => {
  const popup = createPopup();
  await popup.call("initialize()");
  popup.chrome.tabs.get = async () => ({ url: "https://other.example" });
  await popup.control("#reloadButton").listeners.get("click")();
  assert.deepEqual(popup.reloads, []);
  assert.match(popup.control("#message").textContent, /website changed/);
});
