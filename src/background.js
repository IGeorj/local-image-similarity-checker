// src/background.js
let aiTabId = null;

async function ensureAIPage() {
  if (aiTabId !== null) {
    try { await chrome.tabs.get(aiTabId); return { type: 'tab', id: aiTabId }; }
    catch { aiTabId = null; }
  }

  if (typeof chrome.offscreen !== 'undefined') {
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (existing.length === 0) {
      await chrome.offscreen.createDocument({
        url: chrome.runtime.getURL('offscreen.html'),
        reasons: ['DOM_PARSER'],
        justification: 'Run CLIP model for image similarity search',
      });
      // Give the document a moment to load its listener
      await new Promise(r => setTimeout(r, 400));
    }
    return { type: 'offscreen' };
  }

  console.log('[Background] Offscreen API not available. Using hidden tab fallback.');
  const tab = await chrome.tabs.create({
    url: chrome.runtime.getURL('offscreen.html'),
    active: false,
  });
  aiTabId = tab.id;
  // Give the tab time to load its listener
  await new Promise(r => setTimeout(r, 800));
  return { type: 'tab', id: aiTabId };
}

async function sendToAI(msg, maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctx = await ensureAIPage();
    try {
      const response = ctx.type === 'offscreen'
        ? await chrome.runtime.sendMessage(msg)
        : await chrome.tabs.sendMessage(ctx.id, msg);

      if (response && typeof response === 'object') return response;

      console.warn(`[Background] Empty response, attempt ${attempt}/${maxAttempts}`);
    } catch (err) {
      const m = err?.message || '';
      const transient = m.includes('Receiving end does not exist')
                     || m.includes('message port closed')
                     || m.includes('The message port closed');
      if (!transient) throw err;
      console.warn(`[Background] Offscreen not ready (${m}), attempt ${attempt}/${maxAttempts}`);
    }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('AI page did not respond. Check the offscreen document console (chrome://extensions → inspect).');
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'check-local-library',
    title: 'Check my library for similar images',
    contexts: ['image'],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'check-local-library' || !info.srcUrl) return;

  try {
    const msg = { target: 'offscreen', type: 'SEARCH_IMAGE', imageUrl: info.srcUrl };
    const response = await sendToAI(msg);

    console.log('[Background] Raw response:', response);

    if (response.error) throw new Error(response.error);

    const matches = Array.isArray(response.matches) ? response.matches : [];

    if (matches.length === 0) {
      chrome.notifications.create(`no-match-${Date.now()}`, {
        type: 'basic',
        iconUrl: 'icon.png',
        title: 'No Close Match',
        message: 'No sufficiently similar image was found in your library.',
      });
      return;
    }

    const notifId = `match-${Date.now()}`;
    await chrome.storage.session.set({
      [`notif_${notifId}`]: {
        matches,
        topThumb: response.topThumb ?? null,
        queryUrl: info.srcUrl,
        time: Date.now(),
      },
    });

    const best = matches[0];
    const scoreStr = (typeof best?.score === 'number') ? best.score.toFixed(3) : '?';
    const title = 'Similar Image Found';
    const message = `"${best?.fileName ?? '?'}" — score ${scoreStr}` +
                    (matches.length > 1 ? ` (+${matches.length - 1} more)` : '');

    chrome.notifications.create(notifId, {
      type: response.topThumb ? 'image' : 'basic',
      iconUrl: 'icon.png',
      title,
      message,
      ...(response.topThumb ? { imageUrl: response.topThumb } : {}),
    });
  } catch (err) {
    console.error('Check failed:', err);
    chrome.notifications.create(`err-${Date.now()}`, {
      type: 'basic', iconUrl: 'icon.png',
      title: 'Error', message: `Could not check the image: ${err.message}`,
    });
  }
});

chrome.notifications.onClicked.addListener(async (notifId) => {
  if (!notifId.startsWith('match-')) return;
  await chrome.tabs.create({
    url: chrome.runtime.getURL(`preview.html?notif=${encodeURIComponent(notifId)}`),
  });
  chrome.notifications.clear(notifId);
});