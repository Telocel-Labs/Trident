import { tryFormatJson } from './format';

export type ViewMode = 'decoded' | 'raw';
export const VIEW_MODE_KEY = 'trident:event-view';
export const DEFAULT_VIEW_MODE: ViewMode = 'decoded';

export function parseViewMode(value: unknown): ViewMode {
  return value === 'raw' ? 'raw' : DEFAULT_VIEW_MODE;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/** Saved preference; falls back to decoded when storage is blocked or empty. */
export function readViewMode(storage?: StorageLike | null): ViewMode {
  try {
    return parseViewMode((storage ?? globalThis.localStorage)?.getItem(VIEW_MODE_KEY));
  } catch {
    return DEFAULT_VIEW_MODE;
  }
}

/** Returns false when the preference could not be stored (private mode, quota). */
export function writeViewMode(mode: ViewMode, storage?: StorageLike | null): boolean {
  try {
    (storage ?? globalThis.localStorage).setItem(VIEW_MODE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decoded = pretty-printed JSON when the stored value is JSON, otherwise the
 * value unchanged. Raw = exactly what the API stored. Empty values are shown
 * as "(empty)" in both.
 */
export function formatEventValue(raw: string | null | undefined, mode: ViewMode): string {
  if (raw === null || raw === undefined || raw === '') return '(empty)';
  return mode === 'raw' ? raw : tryFormatJson(raw);
}
