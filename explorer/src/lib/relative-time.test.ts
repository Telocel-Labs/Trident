import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshRelativeTimes, startRelativeTimeUpdates } from './relative-time';

function fakeCell(ts: string) {
  return { dataset: { ts }, textContent: 'stale' as string | null };
}

function fakeRoot(cells: ReturnType<typeof fakeCell>[]) {
  const listeners = new Map<string, (() => void)[]>();
  return {
    hidden: false,
    querySelectorAll: (selector: string) => (selector === '[data-ts]' ? cells : []),
    addEventListener(type: string, cb: () => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb]);
    },
    dispatch(type: string) {
      for (const cb of listeners.get(type) ?? []) cb();
    },
  };
}

describe('relative timestamps', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rewrites every [data-ts] cell from its ISO timestamp and skips invalid ones', () => {
    const fresh = fakeCell('2025-01-01T00:00:00Z');
    const old = fakeCell('2024-12-31T22:00:00Z');
    const bad = fakeCell('not-a-date');
    refreshRelativeTimes(fakeRoot([fresh, old, bad]));
    expect(fresh.textContent).toBe('0s ago');
    expect(old.textContent).toBe('2h ago');
    expect(bad.textContent).toBe('stale');
  });

  it('reads "1m ago" after 60 seconds without a reload', () => {
    const cell = fakeCell('2025-01-01T00:00:00Z');
    const root = fakeRoot([cell]);
    startRelativeTimeUpdates(root);
    vi.advanceTimersByTime(30_000);
    expect(cell.textContent).toBe('30s ago');
    vi.advanceTimersByTime(30_000);
    expect(cell.textContent).toBe('1m ago');
  });

  it('does not update while the tab is hidden and refreshes when it becomes visible', () => {
    const cell = fakeCell('2025-01-01T00:00:00Z');
    const root = fakeRoot([cell]);
    startRelativeTimeUpdates(root);
    root.hidden = true;
    vi.advanceTimersByTime(120_000);
    expect(cell.textContent).toBe('stale');
    root.hidden = false;
    root.dispatch('visibilitychange');
    expect(cell.textContent).toBe('2m ago');
  });

  it('stops updating once the returned stop function is called', () => {
    const cell = fakeCell('2025-01-01T00:00:00Z');
    const stop = startRelativeTimeUpdates(fakeRoot([cell]));
    stop();
    vi.advanceTimersByTime(60_000);
    expect(cell.textContent).toBe('stale');
  });
});
