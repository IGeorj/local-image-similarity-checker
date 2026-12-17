// src/settings.js
// User settings, persisted in chrome.storage.sync.
//
// Deliberately dependency-free (no DOM, no @huggingface/transformers) so every
// context can import it cheaply: popup, options page, offscreen document and the
// service worker all need the same values.

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS = Object.freeze({
  threshold: 0.75,  // minimum cosine similarity for a match to be reported
  topK: 5,          // how many matches to keep
  device: 'wasm',   // 'wasm' (q8 weights) | 'webgpu' (fp16 weights)
  model: 'Xenova/clip-vit-base-patch32',
  hideAiTab: false, // keep the AI page in a minimized window instead of a tab
  idleUnloadMinutes: 15, // unload the model after this long without use (0 = never)
});

export const IDLE_UNLOAD_OPTIONS = Object.freeze([0, 5, 15, 30, 60]);

export const SETTINGS_LIMITS = Object.freeze({
  threshold: Object.freeze({ min: 0, max: 1 }),
  topK: Object.freeze({ min: 1, max: 50 }),
});

export const DEVICE_OPTIONS = Object.freeze([
  Object.freeze({ id: 'wasm', label: 'CPU (WASM) — q8 weights, ~147 MB' }),
  Object.freeze({ id: 'webgpu', label: 'WebGPU — fp16 weights, ~289 MB' }),
  Object.freeze({ id: 'webgpu-q4f16', label: 'WebGPU 4-bit — fastest, ~126 MB' }),
]);

export const MODEL_OPTIONS = Object.freeze([
  Object.freeze({ id: 'Xenova/clip-vit-base-patch32', label: 'CLIP ViT-B/32 — fastest (512-d)' }),
  Object.freeze({ id: 'Xenova/clip-vit-base-patch16', label: 'CLIP ViT-B/16 — more accurate, slower (512-d)' }),
]);

function clampNumber(value, { min, max }, fallback) {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Coerce anything (undefined, partial object, strings from form inputs, junk
 * from a hand-edited sync profile) into a complete, in-range settings object.
 * Pure, so it is unit-tested.
 */
export function normalizeSettings(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    threshold: clampNumber(source.threshold, SETTINGS_LIMITS.threshold, DEFAULT_SETTINGS.threshold),
    topK: Math.round(clampNumber(source.topK, SETTINGS_LIMITS.topK, DEFAULT_SETTINGS.topK)),
    device: DEVICE_OPTIONS.some(o => o.id === source.device) ? source.device : DEFAULT_SETTINGS.device,
    model: MODEL_OPTIONS.some(o => o.id === source.model) ? source.model : DEFAULT_SETTINGS.model,
    hideAiTab: source.hideAiTab === true || source.hideAiTab === 'true',
    idleUnloadMinutes: Math.round(
      clampNumber(source.idleUnloadMinutes, { min: 0, max: 240 }, DEFAULT_SETTINGS.idleUnloadMinutes),
    ),
  };
}

let cached = null;

/**
 * Settings are read from sync storage where it exists. Offscreen documents only
 * have chrome.runtime, so there the service worker is asked instead.
 */
async function readSettingsFromStorage() {
  if (typeof chrome !== 'undefined' && chrome.storage?.sync) {
    const stored = await chrome.storage.sync.get(SETTINGS_KEY);
    return stored?.[SETTINGS_KEY] ?? null;
  }
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    const response = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    return response?.settings ?? null;
  }
  return null;
}

export async function getSettings() {
  if (cached) return cached;
  try {
    cached = normalizeSettings(await readSettingsFromStorage());
  } catch (err) {
    console.warn('[Settings] Could not read settings, using defaults:', err.message);
    cached = { ...DEFAULT_SETTINGS };
  }
  return cached;
}

/**
 * Refresh the memoised settings for contexts that cannot subscribe to
 * chrome.storage themselves (e.g. the offscreen document).
 */
export function applySettingsPatch(raw) {
  cached = normalizeSettings(raw);
  return cached;
}

export async function setSettings(patch) {
  const next = normalizeSettings({ ...(await getSettings()), ...patch });
  cached = next;
  try {
    await chrome.storage.sync.set({ [SETTINGS_KEY]: next });
  } catch (err) {
    console.warn('[Settings] Could not persist settings:', err.message);
  }
  return next;
}

/** Test/hot-reload helper: forget the memoised copy. */
export function resetSettingsCache() {
  cached = null;
}

// Keep long-lived contexts (offscreen document, service worker) in sync when
// another page changes a setting.
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes[SETTINGS_KEY]) {
      cached = normalizeSettings(changes[SETTINGS_KEY].newValue);
    }
  });
}
