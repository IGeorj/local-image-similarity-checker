// public/boot.js — classic (non-module) bootstrap for the AI page.
//
// Purpose: make a module-loading failure loud instead of silent. This runs even
// in contexts where `<script type="module">` is blocked or unsupported (some
// Chromium forks do that for offscreen documents), and it reports what happened
// back to the service worker:
//   AI_BOOT   — classic script executed and messaging works from this context
//   AI_ERROR  — the module bundle threw or failed to load
(function () {
  const send = (payload) => {
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch {
      // Nothing else we can do from here.
    }
  };

  send({ type: 'AI_BOOT', stage: 'classic' });

  window.addEventListener('error', (event) => {
    send({
      type: 'AI_ERROR',
      stage: 'runtime',
      message: `${event.message} (${event.filename || 'inline'}:${event.lineno || 0})`,
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    send({
      type: 'AI_ERROR',
      stage: 'promise',
      message: (reason && reason.message) || String(reason),
    });
  });

  // Dynamic import keeps the module bundle identical for the tab host, but lets
  // a failure be reported rather than vanishing.
  import('./offscreen.js').catch((err) => {
    send({ type: 'AI_ERROR', stage: 'import', message: (err && err.message) || String(err) });
  });
})();
