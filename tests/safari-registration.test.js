const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "safari-app/AntiTabs Extension/manifest.json"), "utf8"));
const edge = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const background = fs.readFileSync(path.join(root, "background.js"), "utf8");

test("Safari registers both early scripts with their original worlds and frame coverage", async () => {
  assert.equal(manifest.content_scripts, undefined);
  assert.ok(manifest.permissions.includes("scripting"));
  assert.equal(manifest.browser_specific_settings.safari.strict_min_version, "18.4");
  const listeners = {};
  const scripts = [];
  const on = (name) => ({ addListener(listener) { listeners[name] = listener; } });
  const storage = { async get() { return {}; }, async set() {} };
  const chrome = {
    scripting: {
      async getRegisteredContentScripts() { return scripts; },
      async registerContentScripts(definitions) { scripts.push(...structuredClone(definitions)); },
      async updateContentScripts([updated]) {
        scripts[scripts.findIndex(item => item.id === updated.id)] = structuredClone(updated);
      }
    },
    storage: { local: storage, session: storage, onChanged: on("storageChanged") },
    tabs: {
      onCreated: on("tabCreated"), onUpdated: on("tabUpdated"),
      onRemoved: on("tabRemoved"), onActivated: on("tabActivated"),
      async query() { return []; }
    },
    alarms: { onAlarm: on("alarm") },
    runtime: { getManifest: () => manifest, onInstalled: on("installed"), onStartup: on("startup"), onMessage: on("message") },
    action: {}
  };
  const context = vm.createContext({ chrome, URL, setTimeout, clearTimeout });
  require("./helpers").loadScript(context, background);
  await vm.runInContext("ensureContentScripts()", context);

  assert.deepEqual(structuredClone(scripts.map(({ id, js, world }) => ({ id, js, world }))), [
    { id: "antitabs-page-guard", js: ["pageGuard.js"], world: "MAIN" },
    { id: "antitabs-content", js: ["shared.js", "content.js"], world: "ISOLATED" }
  ]);
  for (const script of scripts) {
    assert.equal(script.runAt, "document_start");
    assert.equal(script.allFrames, true);
    assert.equal(script.matchOriginAsFallback, true);
    assert.equal(script.persistAcrossSessions, true);
    assert.deepEqual(structuredClone(script.matches), ["<all_urls>"]);
  }

  await vm.runInContext("ensureContentScripts()", context);
  assert.equal(scripts.length, 2);
  assert.deepEqual(scripts.map(item => item.js), edge.content_scripts.map(item => item.js));
  scripts[1].js = ["content.js"];
  await vm.runInContext("ensureContentScripts()", context);
  assert.deepEqual(scripts[1].js, ["shared.js", "content.js"]);
  chrome.runtime.getManifest = () => edge;
  delete chrome.scripting;
  await vm.runInContext("ensureContentScripts()", context);
});

test("Edge and Safari bundle the same runtime with browser-specific manifests", () => {
  const project = fs.readFileSync(path.join(root, "safari-app/AntiTabs.xcodeproj/project.pbxproj"), "utf8");
  assert.equal(edge.version, manifest.version);
  assert.deepEqual(edge.background, manifest.background);
  assert.deepEqual(edge.action, manifest.action);
  assert.ok(edge.permissions.includes("alarms") && manifest.permissions.includes("alarms"));
  for (const browser of [edge, manifest]) {
    assert.ok(browser.permissions.includes("declarativeNetRequestWithHostAccess"));
  }
  assert.ok(!edge.permissions.includes("scripting"));
  assert.ok(project.includes("path = manifest.json;"));
  for (const resource of ["background.js", "shared.js", "popupRules.js", "content.js", "pageGuard.js", "popup.html", "popup.css", "popup.js", "icons"]) {
    assert.ok(project.includes(`path = "../../${resource}"`));
    assert.ok(project.includes(`/* ${resource} in Resources */,`));
  }
});
