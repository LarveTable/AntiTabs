// Run separately with Playwright available. This fixture uses only loopback HTTP.
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server;
}

const originOf = server => "http://127.0.0.1:" + server.address().port;

async function run() {
  const child = await listen((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<button onclick="window.open(\'/ad\')">Frame popup</button>');
  });
  let adRequests = 0;
  const server = await listen((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.setHeader("Content-Security-Policy", "object-src 'none'");
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/ad") {
      adRequests++;
      return res.end("<title>Destination</title>");
    }
    res.end(`<!doctype html><title>AntiTabs fixture</title>
      ${req.url === "/early" ? "<script>window.open('/ad')</script>" : ""}
      <button id="pointer" onpointerdown="window.open('/ad','_blank','popup,width=300,height=200')">Pointer</button>
      <button id="direct" onclick="window.open('/ad')">Script</button>
      <button id="late" onclick="setTimeout(() => window.open('/ad'), 50)">Delayed</button>
      <button id="blank" onclick="window.open('about:blank')">Blank</button>
      <button id="detach" onclick="const a=document.createElement('a');a.href='/ad';a.target='_blank';a.click()">Detached</button>
      <button id="synthetic" onclick="document.querySelector('#real').click()">Synthetic</button>
      <a id="real" target="_blank" href="/ad">Real link</a>
      <a id="mutate" href="/ad" onclick="this.target='_blank'">Changed target</a>
      <button id="base" onclick="document.head.insertAdjacentHTML('beforeend','<base target=_blank>');document.querySelector('#ordinary').click()">Base</button>
      <a href="/ad" id="ordinary">Normal</a>
      <form id="form" target="_blank" action="/ad" method="post"><button id="post">Submit</button></form>
      <button id="programmatic" onclick="document.forms[0].submit()">Silent form</button>
      <button id="override" form="form" formtarget="advert">Submitter</button>
      <button id="fresh" onclick="const f=document.createElement('iframe');document.body.append(f);f.contentWindow.open('/ad')">Fresh frame</button>
      <button id="retarget" onclick="const a=document.createElement('a');a.target='_blank';a.href='/ad';a.dispatchEvent(new MouseEvent('click'))">Detached dispatch</button>
      <button id="concurrent" onclick="window.open('/ad');window.open('/ad');window.open('/ad')">Burst</button>
      <button id="noOpener" onclick="window.open('/ad','_blank','noopener,noreferrer')">No opener</button>
      <button id="request" onclick="document.forms[0].requestSubmit()">Request submit</button>
      <button id="frameForm" onclick="const f=document.createElement('iframe');document.body.append(f);f.contentDocument.body.innerHTML=this.dataset.html;f.contentDocument.forms[0].submit()" data-html='<form target="_blank" action="/ad"></form>'>Frame form</button>
      <div id="closed"></div>
      <script>document.getElementById('closed').attachShadow({mode:'closed'}).innerHTML='<a href="/ad" target="_blank">Shadow link</a>'</script>
      <iframe src="${originOf(child)}"></iframe>`);
  });
  const root = path.resolve(__dirname, "../..");
  let context;
  try {
    context = await chromium.launchPersistentContext("", {
      headless: true,
      channel: process.env.BROWSER || "msedge",
      executablePath: process.env.BROWSER_PATH,
      args: ["--disable-extensions-except=" + root, "--load-extension=" + root]
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 8000 });
    const site = context.pages()[0];
    const origin = originOf(server);
    const errors = [];
    site.on("pageerror", error => errors.push(error.message));
    context.on("console", msg => {
      if (msg.type() !== "error" && msg.type() !== "warning") return;
      // Chromium logs sandbox denials and a generic warning for scriptable
      // same-origin frames. Here the policy comes from the response header.
      const expected = [
        "Blocked opening", "Blocked form submission", "An iframe which has both allow-scripts and allow-same-origin"
      ];
      if (!expected.some(prefix => msg.text().startsWith(prefix))) errors.push(msg.text());
    });
    const popup = async () => {
      await site.bringToFront();
      const [page] = await Promise.all([
        context.waitForEvent("page", { timeout: 5000 }),
        worker.evaluate(() => chrome.tabs.create({ active: false, url: chrome.runtime.getURL("popup.html") }))
      ]);
      await page.waitForURL(new URL("popup.html", worker.url()).href, { timeout: 5000 });
      await page.setViewportSize({ width: 360, height: 640 });
      await page.getByText(origin, { exact: true }).first().waitFor({ timeout: 3000 });
      assert.equal(await page.title(), "AntiTabs");
      return page;
    };
    await site.goto(origin);
    await worker.evaluate(() => {
      globalThis.events = [];
      chrome.tabs.onCreated.addListener(tab => events.push(["created", tab.id]));
      chrome.tabs.onActivated.addListener(info => events.push(["active", info.tabId]));
    });
    const events = () => worker.evaluate(() => events.splice(0));
    const toggle = async enabled => {
      const panel = await popup();
      await panel.locator(".switch").click();
      await panel.getByRole("button", { name: "Reload" }).waitFor({ timeout: 3000 });
      assert.equal(await panel.locator("#toggle").isChecked(), enabled);
      if (enabled && process.env.SCREENSHOT) {
        await panel.waitForTimeout(220);
        await panel.screenshot({ path: process.env.SCREENSHOT, fullPage: true });
      }
      const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
      assert.equal(rules.length, enabled ? 1 : 0);
      if (enabled) {
        // The current document still has its original headers until reloaded.
        await events();
        for (const id of ["direct", "programmatic", "detach", "synthetic", "mutate"]) {
          await site.locator("#" + id).click({ timeout: 2000 });
        }
        await site.waitForTimeout(200);
        assert.deepEqual(await events(), [], "Page guards should work before reloading");
        await site.bringToFront();
      }
      const [response] = await Promise.all([
        site.waitForNavigation({ timeout: 4000 }), panel.locator("#reloadButton").click()
      ]);
      await panel.close();
      // Check the final response, including extension-appended policies.
      const policies = response.headers()["content-security-policy"];
      assert.ok(policies.includes("object-src 'none'"));
      assert.equal(policies.includes("sandbox"), enabled);
      if (enabled) {
        await events();
        await site.locator("#fresh").click();
        await site.waitForTimeout(150);
        assert.deepEqual(await events(), [], "First reload must block fresh-frame popups");
      }
    };
    await toggle(true);
    const failures = [];
    const cases = [
      "early", "direct", "pointer", "late", "blank", "detach", "synthetic", "mutate", "base", "post",
      "programmatic", "override", "fresh", "closed", "frame", "retarget", "concurrent",
      "noOpener", "request", "frameForm"
    ];
    for (const id of cases) {
      await site.bringToFront();
      await events();
      await site.goto(origin + "/" + id);
      await site.waitForTimeout(120);
      if (id === "frame") await site.frameLocator("iframe").getByRole("button").click();
      else if (id === "closed") await site.locator("#closed").click({ position: { x: 10, y: 8 } });
      else if (id !== "early") await site.locator("#" + id).click({ timeout: 2000 });
      await site.waitForTimeout(250);
      const activity = await events();
      const dialogs = await site.locator("[data-antitabs-prompt]").count();
      console.log(id, JSON.stringify(activity), "dialogs:", dialogs);
      if (activity.length || site.url() !== origin + "/" + id || dialogs) failures.push(id);
      for (const p of context.pages()) if (p !== site) await p.close();
    }
    assert.deepEqual(failures, []);
    assert.equal(adRequests, 0, "No blocked destination reached the server");
    await site.goto(origin);
    await site.waitForTimeout(150);
    await events();
    await site.locator("#real").click();
    await site.locator("[data-antitabs-prompt]").waitFor({ timeout: 2000 });
    assert.deepEqual(await events(), []);
    // Focus starts on Stay here. Move to Open new tab.
    await site.keyboard.press("Tab");
    const [approved] = await Promise.all([
      context.waitForEvent("page", { timeout: 3000 }), site.keyboard.press("Enter")
    ]);
    await approved.waitForURL(origin + "/ad");
    await approved.close();
    for (const id of ["concurrent", "real"]) {
      const panel = await popup();
      await panel.getByRole("button", { name: "Allow once" }).click();
      await panel.getByRole("button", { name: "Cancel" }).waitFor({ timeout: 2000 });
      await panel.close();
      await events();
      const [allowed] = await Promise.all([
        context.waitForEvent("page", { timeout: 3000 }), site.locator("#" + id).click()
      ]);
      await allowed.waitForURL(origin + "/ad");
      await allowed.close();
      await site.locator("#direct").click();
      await site.waitForTimeout(200);
      assert.equal((await events()).filter(([name]) => name === "created").length, 1);
    }
    await site.locator("#ordinary").click();
    await site.waitForURL(origin + "/ad", { timeout: 2000 });
    assert.equal(adRequests, 4);
    await site.goto(originOf(child));
    const [other] = await Promise.all([
      context.waitForEvent("page", { timeout: 3000 }), site.getByRole("button").click()
    ]);
    await other.close();
    await site.goto(origin);
    await toggle(false);
    const [off] = await Promise.all([
      context.waitForEvent("page", { timeout: 3000 }), site.locator("#direct").click()
    ]);
    await off.waitForURL(origin + "/ad");
    assert.deepEqual(errors, []);
    console.log("Passed: no unintended tabs, focus switches or ad requests. Approved tabs, normal navigation, site isolation and disabling work.");
  } finally {
    await context?.close();
    server.close();
    child.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
