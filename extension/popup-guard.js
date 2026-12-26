// MAIN world. Only the synchronous DOM action is guarded. No page-supplied
// URL or callback is ever forwarded to the extension through these events.
(() => {
  const installed = Symbol.for('agent-tab-bridge.popupGuard');
  if (window[installed]) return;
  window[installed] = true;

  window.addEventListener('atb:begin-action', (event) => {
    const original = window.open;
    const blocked = () => {
      window.dispatchEvent(new Event('atb:popup-blocked'));
      return null;
    };
    const restore = () => {
      window.removeEventListener('atb:end-action', restore, true);
      if (window.open === blocked) window.open = original;
    };
    window.open = blocked;
    if (window.open !== blocked) return;
    window.addEventListener('atb:end-action', restore, true);
    queueMicrotask(restore);
    event.preventDefault(); // Acknowledge installation before dispatching input.
  }, true);
})();
