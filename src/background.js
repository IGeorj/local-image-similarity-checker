// src/background.js
// The model runs in an "AI page": a chrome.offscreen document where that API
// exists, otherwise a hidden extension page in a background tab. Both speak the
// same message protocol (see src/offscreen.js), so nothing else has to care.

const AI_PAGE_URL = 'offscreen.html';
const OFFSCREEN_SUPPORTED = typeof chrome.offscreen !== 'undefined';

let aiTabId = null;
let aiReady = false;

function isTransient(err) {
  const m = err?.message || '';
  return m.includes('Receiving end does not exist')
      || m.includes('message port closed')
      || m.includes('The message port closed')
      || m.includes('Could not establish connection');
}

/** Wait until a freshly created/restored tab has finished loading its page. */
async function waitForTabReady(tabId, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete' && !tab.discarded) return true;
    } catch {
      return false; // tab went away
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  console.warn(`[Background] AI tab ${tabId} did not reach "complete" within ${timeoutMs} ms.`);
  return false;
}

/** Find an AI page tab left behind by a previous service-worker lifetime. */
async function findExistingAITab() {
  try {
    const url = chrome.runtime.getURL(AI_PAGE_URL);
    const tabs = await chrome.tabs.query({});
    return tabs.find(tab => (tab.url ?? tab.pendingUrl) === url) ?? null;
  } catch {
    return null;
  }
}

const AI_TAB_KEY = 'aiTabId';

/** Remember the AI tab across service-worker restarts. */
async function rememberAITab(id) {
  aiTabId = id;
  aiReady = false;
  try {
    if (id === null) await chrome.storage.session.remove(AI_TAB_KEY);
    else await chrome.storage.session.set({ [AI_TAB_KEY]: id });
  } catch {
    // Non-fatal: URL discovery still finds the tab.
  }
}

async function recallAITab() {
  try {
    const stored = await chrome.storage.session.get(AI_TAB_KEY);
    const id = stored?.[AI_TAB_KEY];
    if (typeof id !== 'number') return null;
    return await chrome.tabs.get(id);
  } catch {
    return null;
  }
}

/**
 * Make sure a reused tab actually has a live page.
 *
 * A session-restored tab can exist with `status: "unloaded"` — chrome.tabs.get()
 * succeeds, the URL matches, but there is no JavaScript running, so every
 * message fails. That state is why "AI page not ready" used to be permanent.
 */
async function ensureTabLoaded(tab) {
  if (tab.discarded || tab.status !== 'complete') {
    console.log(`[Background] AI tab ${tab.id} is "${tab.status}" — reloading it.`);
    await chrome.tabs.reload(tab.id).catch(() => {});
  }
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false, pinned: true });
  } catch (err) {
    console.warn('[Background] Could not update the AI tab:', err.message);
  }
  await waitForTabReady(tab.id);
  return tab.id;
}

// Which transport the AI page runs on. Some Chromium forks expose
// chrome.offscreen but the document never answers, so this is probed at runtime
// rather than decided from `typeof chrome.offscreen`.
const MODE_KEY = 'aiMode';
let aiMode = null;

async function getMode() {
  if (aiMode) return aiMode;
  try {
    const stored = await chrome.storage.session.get(MODE_KEY);
    if (stored?.[MODE_KEY]) {
      aiMode = stored[MODE_KEY];
      return aiMode;
    }
  } catch {
    // fall through to the default
  }
  aiMode = OFFSCREEN_SUPPORTED ? 'offscreen' : 'tab';
  return aiMode;
}

async function setMode(mode, reason) {
  if (aiMode === mode) return;
  console.log(`[Background] AI transport -> "${mode}" (${reason}).`);
  aiMode = mode;
  try {
    await chrome.storage.session.set({ [MODE_KEY]: mode, aiModeReason: reason });
  } catch {
    // Non-fatal: we just re-probe on the next start.
  }
}

async function shouldHideAiPage() {
  try {
    const stored = await chrome.storage.sync.get('settings');
    return stored?.settings?.hideAiTab === true;
  } catch {
    return false;
  }
}

const AI_WINDOW_DISABLED_KEY = 'aiWindowDisabled';
const AI_WINDOW_FAILURES_KEY = 'aiWindowFailures';

/**
 * The minimized-window host is optional; some Chromium forks close popup windows
 * aggressively. Two window closures and we stop using that route.
 */
async function recordAiWindowFailure() {
  try {
    const stored = await chrome.storage.session.get(AI_WINDOW_FAILURES_KEY);
    const failures = (stored?.[AI_WINDOW_FAILURES_KEY] ?? 0) + 1;
    await chrome.storage.session.set({ [AI_WINDOW_FAILURES_KEY]: failures });
    if (failures >= 2) {
      console.warn('[Background] The minimized AI window closed twice — switching to a pinned tab.');
      await chrome.storage.session.set({ [AI_WINDOW_DISABLED_KEY]: true });
    }
  } catch {
    // Non-fatal.
  }
}

async function aiWindowDisabled() {
  try {
    const stored = await chrome.storage.session.get(AI_WINDOW_DISABLED_KEY);
    return stored?.[AI_WINDOW_DISABLED_KEY] === true;
  } catch {
    return false;
  }
}

/**
 * Create the hidden AI page.
 *
 * Browsers without a working offscreen document host it as a pinned tab; if the
 * user opted into `hideAiTab` it goes into a minimized popup window instead, so
 * the tab strip stays clean.
 */
async function createAIPage() {
  const url = chrome.runtime.getURL(AI_PAGE_URL);

  if (await shouldHideAiPage() && !(await aiWindowDisabled()) && chrome.windows?.create) {
    try {
      const win = await chrome.windows.create({ url, type: 'popup', focused: false, state: 'minimized' });
      const tabId = win?.tabs?.[0]?.id;
      if (tabId !== undefined) {
        console.log(`[Background] AI page hosted in minimized window ${win.id}.`);
        await rememberAITab(tabId);
        try {
          await chrome.storage.session.set({ aiWindowId: win.id });
        } catch {
          // Non-fatal.
        }
        await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
        await waitForTabReady(tabId);
        return { type: 'tab', id: tabId };
      }
    } catch (err) {
      console.warn('[Background] Could not create a minimized window, using a tab:', err.message);
    }
  }

  const tab = await chrome.tabs.create({
    url,
    active: false,
    // Pinned so it is harder to close by accident: recreating it costs a model
    // reload (the weights themselves are cached).
    pinned: true,
  });
  console.log(`[Background] AI page opened as a pinned tab ${tab.id}.`);
  await rememberAITab(tab.id);
  // The tab holds the ~150 MB model, so stop the browser from discarding it.
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
  } catch (err) {
    console.warn('[Background] Could not mark the AI tab as non-discardable:', err.message);
  }
  await waitForTabReady(tab.id);
  return { type: 'tab', id: tab.id };
}

async function ensureAIPage() {
  if (aiTabId !== null) {
    try {
      const tab = await chrome.tabs.get(aiTabId);
      if (!tab.discarded && tab.status === 'complete') return { type: 'tab', id: aiTabId };
      // Present but not usable (discarded, or restored without a live page).
      const id = await ensureTabLoaded(tab);
      await rememberAITab(id);
      return { type: 'tab', id };
    } catch {
      await rememberAITab(null);
    }
  }

  if ((await getMode()) === 'offscreen') {
    // runtime.getContexts() needs Chrome 116+, so treat "unknown" as "none".
    let existing = [];
    try {
      existing = typeof chrome.runtime.getContexts === 'function'
        ? await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
        : [];
    } catch {
      existing = [];
    }

    if (existing.length === 0) {
      try {
        await chrome.offscreen.createDocument({
          url: chrome.runtime.getURL(AI_PAGE_URL),
          reasons: ['DOM_PARSER'],
          justification: 'Run the CLIP model for image similarity search',
        });
      } catch (err) {
        const message = err?.message || '';
        if (!/single offscreen/i.test(message)) {
          // This browser cannot host an offscreen document: use a tab instead.
          await setMode('tab', `createDocument failed: ${message}`);
          return ensureAIPage();
        }
      }
    }
    return { type: 'offscreen' };
  }

  console.log('[Background] Using the hidden-tab AI transport.');

  // Reuse a tab from an earlier worker lifetime or a previous session instead
  // of piling up copies.
  let reusable = await recallAITab();
  if (!reusable) reusable = await findExistingAITab();
  if (reusable?.id !== undefined) {
    console.log(`[Background] Reusing AI tab ${reusable.id}.`);
    const id = await ensureTabLoaded(reusable);
    await rememberAITab(id);
    return { type: 'tab', id };
  }

  return createAIPage();
}

// The AI page announces itself once its listener is live, which replaces the
// old "sleep and hope the page booted" timers.
let readyResolve = null;
let readyPromise = null;

/** Resolves true when the AI page reports ready, or false after `timeoutMs`. */
function awaitAIReady(timeoutMs) {
  if (aiReady) return Promise.resolve(true);
  if (!readyPromise) {
    readyPromise = new Promise(resolve => { readyResolve = resolve; });
  }
  return Promise.race([
    readyPromise,
    new Promise(resolve => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

const AI_IDLE_ALARM = 'ai-idle-unload';

async function getIdleUnloadMinutes() {
  try {
    const stored = await chrome.storage.sync.get('settings');
    const value = stored?.settings?.idleUnloadMinutes;
    return typeof value === 'number' ? value : 15;
  } catch {
    return 15;
  }
}

/** (Re)arm the idle-unload alarm after each AI interaction. */
async function scheduleIdleUnload() {
  try {
    await chrome.alarms.clear(AI_IDLE_ALARM);
  } catch {
    // Alarms may be unavailable; nothing to clean up then.
  }
  const minutes = await getIdleUnloadMinutes();
  if (minutes > 0) {
    chrome.alarms.create(AI_IDLE_ALARM, { delayInMinutes: minutes });
  }
}

/** Unload the model by closing whichever host page is running. */
async function stopAIPage(reason) {
  aiReady = false;
  if (aiTabId !== null) {
    await chrome.tabs.remove(aiTabId).catch(() => {});
    await rememberAITab(null);
  }
  if (typeof chrome.offscreen !== 'undefined') {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  console.log(`[Background] AI engine unloaded (${reason}).`);
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== AI_IDLE_ALARM) return;

  try {
    const stored = await chrome.storage.session.get('buildState');
    if (stored?.buildState?.running) {
      // Never unload in the middle of an index build.
      chrome.alarms.create(AI_IDLE_ALARM, { delayInMinutes: 5 });
      console.log('[Background] Index build still running — postponing the idle unload.');
      return;
    }
  } catch {
    // Fall through and unload.
  }

  await stopAIPage('idle timeout');
});

/**
 * Deliver a message to the AI page and wait for its reply.
 *
 * runtime.sendMessage() reaches every extension context — an offscreen document
 * or a hidden extension page — so it is the primary transport; tabs.sendMessage()
 * is a secondary attempt for builds that route tab messages differently.
 *
 * If the page is present but silent (a stale copy left behind by an extension
 * update, a crashed page, a discarded tab) it is reloaded, and then recreated.
 */
async function sendToAI(msg, maxAttempts = 12) {
  let lastError = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctx = await ensureAIPage();

    let response;
    try {
      response = await chrome.runtime.sendMessage(msg);
    } catch (err) {
      lastError = err?.message || String(err);
      if (!isTransient(err)) throw err;
    }

    if (!response && ctx.type === 'tab' && ctx.id !== undefined) {
      try {
        response = await chrome.tabs.sendMessage(ctx.id, msg);
      } catch (err) {
        lastError = err?.message || String(err);
        if (!isTransient(err)) throw err;
      }
    }

    if (response && typeof response === 'object') {
      // Activity: keep the model loaded until the user goes quiet again.
      scheduleIdleUnload().catch(() => {});
      return response;
    }

    // Self-heal.
    if (attempt === 2 && ctx.type === 'offscreen') {
      // Give the offscreen document a fair chance: wait for its AI_READY
      // signal before declaring the transport unusable. Some builds create the
      // document quickly but start its script noticeably later.
      const ready = aiReady || await awaitAIReady(4000);
      if (ready) {
        console.log('[Background] Offscreen document reported ready after a delay.');
      } else {
        await setMode('tab', 'offscreen document did not answer within 4 s');
        if (typeof chrome.offscreen !== 'undefined') {
          await chrome.offscreen.closeDocument().catch(() => {});
        }
        aiReady = false;
      }
    } else if (attempt === 2 && ctx.id !== undefined) {
      console.warn('[Background] AI tab is not answering — reloading it.');
      aiReady = false;
      await chrome.tabs.reload(ctx.id).catch(() => {});
    } else if (attempt === 6) {
      console.warn('[Background] AI page is still silent — recreating it.');
      aiReady = false;
      if (ctx.type === 'tab' && ctx.id !== undefined) {
        await chrome.tabs.remove(ctx.id).catch(() => {});
        await rememberAITab(null);
      } else if (typeof chrome.offscreen !== 'undefined') {
        await chrome.offscreen.closeDocument().catch(() => {});
      }
    }

    if (attempt < maxAttempts) {
      const detail = lastError ? `: ${lastError}` : '';
      console.warn(`[Background] AI page not ready (attempt ${attempt}/${maxAttempts})${detail}`);
      // Once the page has announced itself, retries can be much tighter.
      await new Promise(r => setTimeout(r, aiReady ? 150 : 400));
    }
  }

  throw new Error(
    `The AI page did not respond after ${maxAttempts} attempts (transport: ${await getMode()})` +
    (lastError ? ` — last error: ${lastError}` : '') +
    '. Open the "AI Engine" tab and check its DevTools console.',
  );
}

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  if (tabId !== aiTabId) return;
  rememberAITab(null);

  if (removeInfo?.isWindowClosing) {
    console.log('[Background] AI page window was closed — it will be recreated on the next search.');
    recordAiWindowFailure();
    return;
  }
  console.log('[Background] AI page tab was closed — it will be recreated on the next search.');
});

// Forward settings changes to the AI page. Offscreen documents cannot subscribe
// to chrome.storage themselves, and this must not spawn the page if it is down.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !changes.settings) return;

  const before = changes.settings.oldValue ?? {};
  const after = changes.settings.newValue ?? {};
  if (before.idleUnloadMinutes !== after.idleUnloadMinutes) {
    scheduleIdleUnload().catch(() => {});
  }

  chrome.runtime
    .sendMessage({ target: 'offscreen', type: 'SETTINGS_CHANGED', settings: changes.settings.newValue })
    .catch(() => {
      // No AI page running — it will read the new settings when it starts.
    });
});

// Warm the model up as soon as the browser starts, so the first right-click
// does not pay the whole load.
chrome.runtime.onStartup.addListener(() => {
  console.log(`[Background] Starting with the ${OFFSCREEN_SUPPORTED ? 'offscreen document' : 'hidden tab'} AI engine.`);
  // The warm-up below loads the model; arm the idle unload for it right away,
  // otherwise a never-used engine would hold its memory indefinitely.
  scheduleIdleUnload().catch(() => {});
  ensureAIPage().catch(err => console.warn('[Background] Startup warm-up failed:', err.message));
});


const MENU_ID = 'check-local-library';

// Notification payloads are one-shot, but the page may be reloaded, so instead
// of deleting on read we sweep anything older than an hour.
async function pruneStaleNotifications(ttlMs = 60 * 60 * 1000) {
  try {
    const all = await chrome.storage.session.get(null);
    const stale = Object.keys(all).filter(
      key => key.startsWith('notif_') && Date.now() - (all[key]?.time ?? 0) > ttlMs
    );
    if (stale.length > 0) {
      await chrome.storage.session.remove(stale);
      console.log(`[Background] Pruned ${stale.length} stale notification(s).`);
    }
  } catch (err) {
    console.warn('[Background] Could not prune old notifications:', err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  // Menu items survive service-worker restarts but are re-created on update,
  // so clear leftovers first to avoid "Cannot create item with duplicate id".
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Check my library for similar images',
      contexts: ['image'],
    });
  });
});

/**
 * Send a search to the offscreen document and stash the result for preview.html.
 * @param {object} message the request for the AI page
 * @param {{ queryUrl?: string|null, querySource?: 'web'|'file' }} meta
 * @returns {Promise<{matches: Array, stats: object|null, topThumb: string|null, notifId: string|null}>}
 */
async function runSearch(message, { queryUrl = null, querySource = 'web' } = {}) {
  const response = await sendToAI({ target: 'offscreen', ...message });
  if (response?.error) throw new Error(response.error);

  const matches = Array.isArray(response?.matches) ? response.matches : [];
  const stats = response?.stats ?? null;
  const topThumb = response?.topThumb ?? null;

  if (matches.length === 0) return { matches, stats, topThumb, notifId: null };

  const notifId = `match-${Date.now()}`;
  await pruneStaleNotifications();
  await chrome.storage.session.set({
    [`notif_${notifId}`]: {
      matches,
      stats,
      topThumb,
      // A dropped file has no URL; the AI page supplies a downscaled data URL
      // instead so the comparison view can still show the query image.
      queryUrl: queryUrl ?? response?.queryPreview?.url ?? null,
      queryPreview: response?.queryPreview ?? null,
      querySource,
      time: Date.now(),
    },
  });

  return { matches, stats, topThumb, notifId };
}

function openPreview(notifId) {
  return chrome.tabs.create({
    url: chrome.runtime.getURL(`preview.html?notif=${encodeURIComponent(notifId)}`),
  });
}

chrome.contextMenus.onClicked.addListener(async (info) => {
  if (info.menuItemId !== MENU_ID || !info.srcUrl) return;

  try {
    const result = await runSearch(
      { type: 'SEARCH_IMAGE', imageUrl: info.srcUrl },
      { queryUrl: info.srcUrl, querySource: 'web' },
    );

    if (result.matches.length === 0) {
      const threshold = result.stats?.threshold;
      chrome.notifications.create(`no-match-${Date.now()}`, {
        type: 'basic',
        iconUrl: 'icon.png',
        title: 'No Close Match',
        message: 'No sufficiently similar image was found in your library' +
                 (typeof threshold === 'number' ? ` (threshold ${threshold.toFixed(2)}).` : '.'),
      });
      return;
    }

    const best = result.matches[0];
    const scoreStr = (typeof best?.score === 'number') ? best.score.toFixed(3) : '?';
    const marginStr = (typeof result.stats?.margin === 'number')
      ? ` (+${result.stats.margin.toFixed(3)} vs next)`
      : '';

    chrome.notifications.create(result.notifId, {
      type: result.topThumb ? 'image' : 'basic',
      iconUrl: 'icon.png',
      title: 'Similar Image Found',
      message: `"${best?.fileName ?? '?'}" — score ${scoreStr}${marginStr}` +
               (result.matches.length > 1 ? ` (+${result.matches.length - 1} more)` : ''),
      ...(result.topThumb ? { imageUrl: result.topThumb } : {}),
    });
  } catch (err) {
    console.error('Check failed:', err);
    chrome.notifications.create(`err-${Date.now()}`, {
      type: 'basic', iconUrl: 'icon.png',
      title: 'Error', message: `Could not check the image: ${err.message}`,
    });
  }
});

// Messages from popup.html and from the AI page itself.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // The AI page announces itself once its listener is live, which replaces the
  // old "sleep and hope the page booted" timers.
  // Boot diagnostics from the AI page (see public/boot.js): these arrive even
  // when the module bundle fails to load, which used to look like a dead page.
  if (message?.type === 'AI_BOOT') {
    console.log(`[Background] AI page executed its ${message.stage ?? '?'} bootstrap — messaging works there.`);
    return;
  }

  if (message?.type === 'AI_ERROR') {
    console.error(`[Background] AI page error (${message.stage ?? '?'}): ${message.message ?? 'unknown'}`);
    return;
  }

  if (message?.type === 'AI_READY') {
    aiReady = true;
    console.log(`[Background] AI page reported ready (${message.engine ?? 'unknown build'}).`);
    readyResolve?.(true);
    readyPromise = null;
    readyResolve = null;
    return; // no response needed
  }

  // The AI page (offscreen documents have no chrome.storage) asks for settings.
  if (message?.type === 'GET_SETTINGS') {
    chrome.storage.sync.get('settings')
      .then(stored => sendResponse({ settings: stored?.settings ?? null }))
      .catch(() => sendResponse({ settings: null }));
    return true;
  }

  // popup.html: stop the AI page to reclaim the model's memory.
  if (message?.type === 'STOP_ENGINE') {
    (async () => {
      try {
        await stopAIPage('stop requested');
        sendResponse({ stopped: true });
      } catch (err) {
        sendResponse({ stopped: false, error: err.message });
      }
    })();
    return true;
  }

  // popup.html asks which transport is in use.
  if (message?.type === 'ENGINE_INFO') {
    getMode()
      .then(mode => sendResponse({ mode, tabId: aiTabId, ready: aiReady }))
      .catch(() => sendResponse({ mode: 'unknown', tabId: aiTabId, ready: aiReady }));
    return true;
  }

  // Index building is hosted by the AI page so it survives the options tab.
  if (message?.type === 'BUILD_STATUS') {
    // Answered from session storage: spawning the AI page just to ask would
    // load a ~150 MB model whenever the options page is opened.
    chrome.storage.session.get('buildState')
      .then(stored => sendResponse({ running: Boolean(stored?.buildState?.running) }))
      .catch(() => sendResponse({ running: false }));
    return true;
  }

  if (message?.type === 'BUILD_DONE' || message?.type === 'BUILD_ERROR') {
    chrome.storage.session.remove('buildState').catch(() => {});
    return; // broadcast for the UI; nothing to answer
  }

  if (message?.type === 'BUILD_START' || message?.type === 'BUILD_CANCEL') {
    (async () => {
      try {
        const response = await sendToAI({ target: 'offscreen', type: message.type });
        if (message.type === 'BUILD_START' && response?.started) {
          await chrome.storage.session.set({ buildState: { running: true, startedAt: Date.now() } });
        }
        sendResponse(response ?? { started: false, error: 'The AI page did not respond.' });
      } catch (err) {
        sendResponse({ started: false, error: err.message });
      }
    })();
    return true;
  }

  if (message?.type !== 'SEARCH_DATA_URL') return;

  (async () => {
    try {
      const result = await runSearch(
        { type: 'SEARCH_DATA_URL', dataUrl: message.dataUrl },
        { querySource: 'file' },
      );
      if (message.openPreview && result.notifId) await openPreview(result.notifId);
      sendResponse({
        notFound: result.matches.length === 0,
        matches: result.matches,
        stats: result.stats,
        notifId: result.notifId,
      });
    } catch (err) {
      console.error('[Background] Popup search failed:', err);
      sendResponse({ error: err.message });
    }
  })();

  return true; // keep the message channel open for the async response
});

chrome.notifications.onClicked.addListener(async (notifId) => {
  if (!notifId.startsWith('match-')) return;
  await openPreview(notifId);
  chrome.notifications.clear(notifId);
});