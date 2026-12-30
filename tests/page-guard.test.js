const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { loadScript, MouseEvent } = require("./helpers");

const guard = fs.readFileSync(path.join(__dirname, "../pageGuard.js"), "utf8");
const content = fs.readFileSync(path.join(__dirname, "../content.js"), "utf8");
const origin = "https://example.com";

async function setup(guardFirst = true) {
  class Element extends EventTarget {
    isConnected = false;
    getAttribute(key) { return this[key] ?? null; }
    hasAttribute(key) { return this[key] != null; }
    click() { calls.push(["click"]); }
  }
  class HTMLAnchorElement extends Element {}
  class HTMLFormElement extends Element {
    submit() { calls.push(["submit"]); }
  }
  const window = new EventTarget();
  window.location = { ancestorOrigins: [origin] };
  const messages = [];
  const calls = [];
  window.open = function (...args) {
    assert.equal(this, window);
    calls.push(args);
    return "opened";
  };
  const main = vm.createContext({
    window, Event, Element, CustomEvent, URL, HTMLElement: Element, HTMLFormElement,
    HTMLAnchorElement, HTMLAreaElement: HTMLAnchorElement,
    document: { baseURI: origin + "/", querySelector() { return null; } }
  });
  let receive;
  const isolated = vm.createContext({
    Event, MouseEvent, window, URL,
    document: { createElement: () => new Element(), addEventListener() {} },
    chrome: {
      storage: {
        local: { async get() { return { enabledOrigins: { [origin]: true } }; } },
        onChanged: { addListener() {} }
      },
      runtime: {
        onMessage: { addListener(listener) { receive = listener; } },
        async sendMessage(message) { messages.push(message); return { allowNextTab: false }; }
      }
    }
  });
  const install = () => vm.runInContext(guard, main);
  if (guardFirst) install();
  loadScript(isolated, content);
  if (!guardFirst) install();
  await new Promise(resolve => setImmediate(resolve));
  return { window, messages, receive, calls, install, Element, HTMLFormElement, HTMLAnchorElement };
}

for (const guardFirst of [true, false]) {
  test(`guard connects when ${guardFirst ? "main" : "isolated"} world starts first`, async () => {
    const { window, messages, calls, receive, install } = await setup(guardFirst);
    const wrapper = window.open;
    install();
    assert.equal(window.open, wrapper);
    assert.equal(window.open("/blocked"), null);
    assert.equal(messages.at(-1).eventType, "scriptPopupBlocked");
    receive({ type: "ANTITABS_ALLOW_NEXT_STATE", origin, allowNextTab: true });
    assert.equal(window.open("/once", "_blank"), null);
    assert.deepEqual(structuredClone(messages.at(-1)), {
      type: "ANTITABS_OPEN_ONCE", origin, url: origin + "/once"
    });
    assert.equal(window.open("/again"), null);
    receive({ type: "ANTITABS_ALLOW_NEXT_STATE", origin, allowNextTab: true });
    receive({ type: "ANTITABS_ALLOW_NEXT_STATE", origin, allowNextTab: false });
    assert.equal(window.open("/cancelled"), null);
    receive({ type: "ANTITABS_STATE", origin, enabled: false });
    assert.equal(window.open("/normal"), "opened");
    assert.deepEqual(calls, [["/normal"]]);
  });
}

test("window messages and later connection attempts cannot control the guard or forge stats", async () => {
  const { window, messages, calls, Element } = await setup();
  const before = messages.length;
  for (const data of [{ type: "STATE", enabled: false }, { type: "EVENT", eventType: "scriptPopupBlocked" }]) {
    const message = new Event("message");
    message.source = window;
    message.data = { source: "ANTITABS_EXTENSION", ...data };
    window.dispatchEvent(message);
  }
  const other = new Element();
  window.dispatchEvent(new MouseEvent("antitabs-connect", { relatedTarget: other, cancelable: true }));
  other.dispatchEvent(new Event("off"));
  other.dispatchEvent(new Event("blocked"));
  let leaked = false;
  window.addEventListener("antitabs-connect", () => { leaked = true; });
  window.dispatchEvent(new Event("antitabs-ready"));
  assert.equal(leaked, false);
  assert.equal(messages.length, before);
  assert.equal(window.open("/blocked"), null);
  assert.equal(messages.length, before + 1);
  assert.deepEqual(calls, []);
});

test("scripted form submission and detached links obey the current site toggle", async () => {
  const { calls, messages, receive, HTMLFormElement, HTMLAnchorElement } = await setup();
  const link = Object.assign(new HTMLAnchorElement(), { href: "/ad", target: "_blank" });
  const form = Object.assign(new HTMLFormElement(), { target: "popup" });
  link.click();
  form.submit();
  assert.deepEqual(calls, []);
  assert.equal(messages.filter(m => m.eventType === "scriptPopupBlocked").length, 2);
  form.target = "_parent";
  form.submit();
  link.isConnected = true;
  link.click();
  receive({ type: "ANTITABS_STATE", origin, enabled: false });
  form.target = "_blank";
  form.submit();
  link.isConnected = false;
  link.click();
  assert.deepEqual(calls, [["submit"], ["click"], ["submit"], ["click"]]);
});

test("non-web window requests stay blocked and cannot claim a pending allowance", async () => {
  const { window, receive, messages } = await setup();
  receive({ type: "ANTITABS_ALLOW_NEXT_STATE", origin, allowNextTab: true });
  for (const url of ["javascript:alert(1)", "about:blank", "data:text/html,test", ""]) {
    assert.equal(window.open(url), null);
  }
  window.open("/ok");
  assert.deepEqual(messages.filter(m => m.type === "ANTITABS_OPEN_ONCE").map(m => m.url), [origin + "/ok"]);
});
