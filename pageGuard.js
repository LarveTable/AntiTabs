(() => {
  if (window.__antiTabsGuardInstalled) return;
  Object.defineProperty(window, "__antiTabsGuardInstalled", { value: true });

  const originalOpen = window.open;
  let dispatch;
  const GuardEvent = Event;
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
    channel.addEventListener("off", () => { enabled = allowNextTab = false; });
    channel.addEventListener("on", () => { enabled = true; allowNextTab = false; });
    channel.addEventListener("allow", () => { enabled = allowNextTab = true; });
  }

  window.open = function antiTabsOpenGuard(...args) {
    if (enabled) {
      if (!allowNextTab) {
        dispatch(new GuardEvent("blocked"));
        return null;
      }
      allowNextTab = false;
      dispatch(new GuardEvent("used"));
    }
    return originalOpen.apply(window, args);
  };

  window.addEventListener("antitabs-connect", connect, true);
  window.dispatchEvent(new GuardEvent("antitabs-ready"));
})();
