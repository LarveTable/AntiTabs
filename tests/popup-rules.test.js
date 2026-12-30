const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { loadScript } = require("./helpers");

const code = fs.readFileSync(path.join(__dirname, "../popupRules.js"), "utf8");

function fixture(origins) {
  const calls = [];
  let rules = [];
  const dnr = {
    async getDynamicRules() { return structuredClone(rules); },
    async updateDynamicRules(update) {
      calls.push(structuredClone(update));
      rules = rules.filter(rule => !update.removeRuleIds.includes(rule.id));
      rules.push(...structuredClone(update.addRules));
    }
  };
  const chrome = {
    declarativeNetRequest: dnr,
    storage: { local: { async get() { return { enabledOrigins: { ...origins } }; } } }
  };
  const context = vm.createContext({ chrome, URL });
  loadScript(context, code);
  return { chrome, calls, rules: () => rules, sync: () => context.syncPopupRules() };
}

test("browser popup policy appends to main documents on exact protected origins only", async () => {
  const f = fixture({
    "https://example.com": true, "http://example.com:8080": true,
    "https://off.example": false, "file:///test": true,
    "https://example.com/*": true, "malformed": true
  });
  assert.equal(await f.sync(), true);
  assert.deepEqual(f.rules().map(r => r.condition.urlFilter), [
    "|https://example.com/", "|http://example.com:8080/"
  ]);
  for (const { condition, action } of f.rules()) {
    assert.deepEqual(condition.resourceTypes, ["main_frame"]);
    assert.equal(action.type, "modifyHeaders");
    const [header] = action.responseHeaders;
    assert.equal(header.header, "content-security-policy");
    assert.equal(header.operation, "append");
    assert.match(header.value, /^sandbox /);
    assert.match(header.value, /allow-same-origin/);
    assert.match(header.value, /allow-scripts/);
    assert.doesNotMatch(header.value, /allow-popups/);
  }
});

test("reconciliation is serialized, idempotent and removes disabled origins", async () => {
  const origins = { "https://one.example": true, "https://two.example": true };
  const f = fixture(origins);
  await Promise.all([f.sync(), f.sync()]);
  assert.equal(f.calls.length, 1);
  const old = f.rules()[1];
  delete origins["https://one.example"];
  origins["https://three.example"] = true;
  await f.sync();
  assert.deepEqual(f.calls[1].removeRuleIds, [1]);
  assert.deepEqual(f.rules()[0], old);
  assert.equal(f.rules()[1].condition.urlFilter, "|https://three.example/");
  assert.notEqual(f.rules()[1].id, old.id);
  delete origins["https://two.example"];
  delete origins["https://three.example"];
  await f.sync();
  assert.deepEqual(f.rules(), []);
});

test("unavailable rules report fallback and failed updates can be retried", async () => {
  const f = fixture({ "https://example.com": true });
  const dnr = f.chrome.declarativeNetRequest;
  delete f.chrome.declarativeNetRequest;
  assert.equal(await f.sync(), false);
  f.chrome.declarativeNetRequest = { ...dnr, async updateDynamicRules() { throw new Error("not supported"); } };
  assert.equal(await f.sync(), false);
  f.chrome.declarativeNetRequest = dnr;
  assert.equal(await f.sync(), true);
  assert.equal(f.rules().length, 1);
});
