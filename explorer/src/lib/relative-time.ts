import { relativeTime } from './format';

/** How often the relative labels are recomputed while the page is visible. */
export const RELATIVE_TIME_INTERVAL_MS = 30_000;

interface TimeCell {
  dataset: { ts?: string };
  textContent: string | null;
}

interface TimeRoot {
  hidden?: boolean;
  querySelectorAll(selector: string): ArrayLike<unknown>;
  addEventListener(type: string, cb: () => void): void;
}

/**
 * Recomputes the relative label ("5s ago", "3m ago", ...) of every element
 * that carries a `data-ts` ISO timestamp. The absolute time stays in the
 * element's `title`, which is not touched here.
 */
export function refreshRelativeTimes(root: Pick<TimeRoot, 'querySelectorAll'>): void {
  const cells = root.querySelectorAll('[data-ts]') as ArrayLike<TimeCell>;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const ts = cell.dataset.ts;
    if (!ts || Number.isNaN(new Date(ts).getTime())) continue;
    cell.textContent = relativeTime(ts);
  }
}

/**
 * Keeps the relative labels on the page accurate: one interval, skipped while
 * the tab is hidden, plus an immediate refresh when the tab becomes visible
 * again. Returns a function that stops the updates.
 */
export function startRelativeTimeUpdates(
  root: TimeRoot,
  intervalMs: number = RELATIVE_TIME_INTERVAL_MS,
): () => void {
  const tick = () => {
    if (!root.hidden) refreshRelativeTimes(root);
  };
  const timer = setInterval(tick, intervalMs);
  root.addEventListener('visibilitychange', tick);
  return () => clearInterval(timer);
}
