// tests/settings.test.js
// settings.js touches chrome.storage only inside its functions, so the pure
// normalisation logic can be tested in Node.
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SETTINGS, SETTINGS_LIMITS, DEVICE_OPTIONS, MODEL_OPTIONS, IDLE_UNLOAD_OPTIONS,
  normalizeSettings,
} from '../src/settings.js';

describe('normalizeSettings', () => {
  it('returns the defaults for missing or junk input', () => {
    expect(normalizeSettings()).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings('nope')).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it('clamps the threshold into range', () => {
    expect(normalizeSettings({ threshold: 5 }).threshold).toBe(SETTINGS_LIMITS.threshold.max);
    expect(normalizeSettings({ threshold: -1 }).threshold).toBe(SETTINGS_LIMITS.threshold.min);
    expect(normalizeSettings({ threshold: '0.6' }).threshold).toBe(0.6); // form values arrive as strings
    expect(normalizeSettings({ threshold: 'abc' }).threshold).toBe(DEFAULT_SETTINGS.threshold);
    expect(normalizeSettings({ threshold: NaN }).threshold).toBe(DEFAULT_SETTINGS.threshold);
  });

  it('clamps and rounds topK', () => {
    expect(normalizeSettings({ topK: 0 }).topK).toBe(SETTINGS_LIMITS.topK.min);
    expect(normalizeSettings({ topK: 999 }).topK).toBe(SETTINGS_LIMITS.topK.max);
    expect(normalizeSettings({ topK: '7.6' }).topK).toBe(8);
    expect(normalizeSettings({ topK: 'x' }).topK).toBe(DEFAULT_SETTINGS.topK);
  });

  it('only accepts known devices and models', () => {
    for (const device of DEVICE_OPTIONS) {
      expect(normalizeSettings({ device: device.id }).device).toBe(device.id);
    }
    expect(normalizeSettings({ device: 'cuda' }).device).toBe(DEFAULT_SETTINGS.device);

    for (const model of MODEL_OPTIONS) {
      expect(normalizeSettings({ model: model.id }).model).toBe(model.id);
    }
    expect(normalizeSettings({ model: 'evil/model' }).model).toBe(DEFAULT_SETTINGS.model);
  });

  it('clamps and rounds idleUnloadMinutes', () => {
    expect(normalizeSettings({ idleUnloadMinutes: -5 }).idleUnloadMinutes).toBe(0); // 0 = never unload
    expect(normalizeSettings({ idleUnloadMinutes: 10_000 }).idleUnloadMinutes).toBe(240);
    expect(normalizeSettings({ idleUnloadMinutes: '7.4' }).idleUnloadMinutes).toBe(7);
    expect(normalizeSettings({ idleUnloadMinutes: 'soon' }).idleUnloadMinutes)
      .toBe(DEFAULT_SETTINGS.idleUnloadMinutes);

    for (const minutes of IDLE_UNLOAD_OPTIONS) {
      expect(normalizeSettings({ idleUnloadMinutes: minutes }).idleUnloadMinutes).toBe(minutes);
    }
  });

  it('keeps a fully valid object untouched', () => {
    const input = {
      threshold: 0.62,
      topK: 3,
      device: 'webgpu',
      model: MODEL_OPTIONS[1].id,
      hideAiTab: true,
      idleUnloadMinutes: 30,
    };
    expect(normalizeSettings(input)).toEqual(input);
  });
});
