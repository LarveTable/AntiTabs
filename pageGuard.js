(() => {
  if (window.__antiTabsGuardInstalled) return;
  Object.defineProperty(window, "__antiTabsGuardInstalled", { value: true });

  const originalOpen = window.open;
  let dispatch;
  const GuardEvent = Event;
  const GuardCustomEvent = CustomEvent;
  const GuardURL = URL;
  let channel;
  let enabled = false;
  let allowNextTab = false;

  // Share a detached node once at document_start. The browser wraps the same
  // native node in both worlds. It is never attached to the page's DOM.
  function connect(event) {
    const node = event.relatedTarget;
    if (!(node instanceof Element) || node.isConnected || channel) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    window.removeEventListener("antitabs-connect", connect, true);
    channel = node;
    dispatch = node.dispatchEvent.bind(node);
    channel.addEventListener("off", () => setState(false, false));
    channel.addEventListener("on", () => setState(true, false));
    channel.addEventListener("allow", () => setState(true, true));
  }

  function interceptOpen(destination) {
    if (allowNextTab && destination) {
      let url;
      try {
        url = new GuardURL(destination, document.baseURI);
      } catch {
        // Invalid or non-web destinations cannot use an extension-created tab.
      }
      if (url && (url.protocol === "http:" || url.protocol === "https:")) {
        allowNextTab = false;
        dispatch(new GuardCustomEvent("used", { detail: url.href }));
        return;
      }
    }
    dispatch(new GuardEvent("blocked"));
  }

  window.open = function antiTabsOpenGuard(...args) {
    if (!enabled) return originalOpen.apply(window, args);
    interceptOpen(args[0]);
    return null;
  };

  // These two native methods can navigate without dispatching a click or
  // submit event on the document. Also cover pages toggled on before reload.
  const attribute = Element.prototype.getAttribute;
  function opensTab(element) {
    const target = attribute.call(element, "target") ??
      document.querySelector("base[target]")?.target ?? "";
    return !["", "_self", "_top", "_parent", "_unfencedtop"].includes(target.toLowerCase());
  }

  const submit = HTMLFormElement.prototype.submit;
  function antiTabsSubmit(...args) {
    if (enabled && opensTab(this) && attribute.call(this, "method")?.toLowerCase() !== "dialog") {
      dispatch(new GuardEvent("blocked"));
      return;
    }
    return submit.apply(this, args);
  }

  const click = HTMLElement.prototype.click;
  function antiTabsClick(...args) {
    if (enabled && (this instanceof HTMLAnchorElement || this instanceof HTMLAreaElement) &&
        !this.isConnected && this.hasAttribute("href") && !this.hasAttribute("download") && opensTab(this)) {
      interceptOpen(this.href);
      return;
    }
    return click.apply(this, args);
  }

  function setState(nextEnabled, allowed) {
    enabled = nextEnabled;
    allowNextTab = allowed;
    // Leave unprotected pages alone and never overwrite a site's own patches.
    const forms = HTMLFormElement.prototype;
    const elements = HTMLElement.prototype;
    if (enabled) {
      if (forms.submit === submit) forms.submit = antiTabsSubmit;
      if (elements.click === click) elements.click = antiTabsClick;
    } else {
      if (forms.submit === antiTabsSubmit) forms.submit = submit;
      if (elements.click === antiTabsClick) elements.click = click;
    }
  }

  window.addEventListener("antitabs-connect", connect, true);
  window.dispatchEvent(new GuardEvent("antitabs-ready"));
})();
