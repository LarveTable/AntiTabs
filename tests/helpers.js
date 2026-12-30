const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadScript(context, code) {
  const loadShared = () => vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../shared.js"), "utf8"), context
  );
  if (code.startsWith("importScripts")) {
    context.importScripts = (...files) => {
      for (const file of files) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context);
      }
    };
  } else {
    loadShared();
  }
  vm.runInContext(code, context);
}

class MouseEvent extends Event {
  constructor(type, options) {
    super(type, options);
    this.relatedTarget = options.relatedTarget;
  }
}

module.exports = { loadScript, MouseEvent };
