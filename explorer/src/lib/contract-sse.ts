import type { Network, StreamedEvent } from './types';
import { INLINE_COPY } from './errors';
import { stellarExpertBase, truncate } from './format';
import { LiveBuffer } from './live-buffer';

/* ------------------------------------------------------------------ *
 * Contract page live feed (SSE).
 *
 * Works on top of the server-rendered page. Manages the stream status
 * pill ("connecting / live / reconnecting / off"), auto-reconnects with
 * Last-Event-ID so nothing is skipped, and prepends new events to the
 * rendered table, or holds them behind a "new events" pill while the user
 * is reading or about to click.
 * ------------------------------------------------------------------ */

const params = new URLSearchParams(window.location.search);
const network: Network = params.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
const contractId = decodeURIComponent(window.location.pathname.split('/')[2] ?? '');
const topic0 = params.get('topic0') ?? '';

const MAX_RECONNECT_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60_000;
const MAX_ROWS = 250;

/**
 * Delay before the next automatic retry after the browser closed the stream
 * for good: 2s, 4s, 8s … capped at 60s, with +/-20% jitter so open tabs do
 * not reconnect in lockstep after an API restart.
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.min(BACKOFF_MAX_MS, Math.round(base * (0.8 + random() * 0.4)));
}

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseTopics(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((t) => String(t));
  } catch {
    /* ignore */
  }
  return [];
}

let source: EventSource | null = null;
let reconnectAttempts = 0;
let caughtUpUntil = 0;
let wasLive = false;
let closedAttempts = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryWhenVisible = false;

function streamUrl(): string {
  const p = new URLSearchParams({ network, contractId });
  if (topic0) p.set('topic0', topic0);
  return `/api/events/stream?${p.toString()}`;
}

function setLabel(status: 'connecting' | 'open' | 'reconnecting' | 'off'): void {
  const pill = document.getElementById('stream-status');
  if (!pill) return;
  let dot: string;
  let label: string;
  switch (status) {
    case 'connecting':
      dot = 'bg-amber-400 animate-pulse';
      label = 'Connecting to live feed';
      break;
    case 'open':
      dot = 'bg-green-500';
      label = 'Live';
      break;
    case 'reconnecting':
      dot = 'bg-amber-400 animate-pulse';
      label =
        reconnectAttempts > 1
          ? `Reconnecting… (attempt ${reconnectAttempts})`
          : 'Reconnecting…';
      break;
    case 'off':
      dot = 'bg-red-500';
      label = 'Live feed unavailable';
      break;
  }
  const color =
    status === 'open' ? 'text-green-300' : status === 'off' ? 'text-red-300' : 'text-amber-300';
  const action =
    status === 'off'
      ? '<button type="button" id="stream-reconnect" class="ml-2 px-3 py-1 rounded bg-gray-800 hover:bg-gray-700 text-xs text-gray-300 hover:text-white transition-colors">Reconnect</button>'
      : '';
  pill.innerHTML = `
    <span class="inline-flex items-center gap-2 text-xs font-medium ${color}">
      <span class="inline-block w-2 h-2 rounded-full ${dot}"></span>
      ${label}
    </span>
    ${action}`;
  pill.setAttribute(
    'aria-label',
    status === 'open'
      ? 'Live feed connected'
      : status === 'off'
        ? 'Live feed unavailable'
        : label,
  );
  pill.title = label;
}

function showNotice(message: string): void {
  const zone = document.getElementById('stream-notice');
  if (!zone) return;
  zone.innerHTML = `
    <div class="rounded-lg border border-amber-800/60 bg-amber-900/20 px-4 py-3 text-sm text-amber-200 flex items-start gap-3" role="status">
      <span class="inline-block w-2 h-2 rounded-full bg-amber-400 animate-pulse mt-1.5 shrink-0" aria-hidden="true"></span>
      <span>${esc(message)}</span>
    </div>`;
}

function clearNotice(): void {
  const zone = document.getElementById('stream-notice');
  if (zone) zone.innerHTML = '';
}

/** Transaction cell: links to Stellar Expert for the current network, like the server-rendered rows. */
function txCell(hash: string | undefined): string {
  if (!hash) return '—';
  return `<a href="${esc(`${stellarExpertBase(network)}/tx/${hash}`)}" target="_blank" rel="noopener noreferrer" class="font-mono text-xs text-gray-400 hover:text-indigo-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 rounded" title="${esc(hash)}">${esc(truncate(hash, 8, 6))}</a>`;
}

export function liveRowHtml(e: StreamedEvent): string {
  const ts = e.ledger_timestamp || new Date().toISOString();
  const topics = parseTopics(e.topics);
  const id = e.event_id ?? '';
  const href = `/contract/${encodeURIComponent(e.contract_id || contractId)}/event/${encodeURIComponent(id)}?network=${network}`;
  return `
  <tr data-href="${esc(href)}"
      class="hover:bg-gray-900/60 cursor-pointer transition-colors">
    <td class="px-4 py-3 text-gray-400 whitespace-nowrap text-xs" data-ts="${esc(ts)}" title="${esc(ts)}">just now</td>
    <td class="px-4 py-3 font-mono text-gray-300 text-xs">${esc(e.ledger_sequence)}</td>
    <td class="px-4 py-3"><span class="px-2 py-0.5 rounded-full text-xs bg-indigo-900/50 text-indigo-300 font-medium">${esc(topics[0] ?? e.event_type)}</span></td>
    <td class="px-4 py-3 font-mono text-gray-400 text-xs truncate max-w-[180px] hidden md:table-cell">${topics[1] ? esc(truncate(topics[1], 12, 8)) : '—'}</td>
    <td class="px-4 py-3 hidden lg:table-cell">${txCell(e.transaction_hash)}</td>
    <td class="px-4 py-3 hidden xl:table-cell font-mono text-xs text-gray-500 max-w-[200px] truncate" title="${esc(e.data)}">${e.data ? esc(String(e.data).slice(0, 60)) : '—'}</td>
  </tr>`.trim();
}

/** True while inserting rows would move what the user is reading or aiming at. */
function isReading(): boolean {
  const tbody = document.getElementById('events-tbody');
  if (!tbody) return false;
  return (
    window.scrollY > 0 ||
    tbody.matches(':hover') ||
    tbody.contains(document.activeElement) ||
    Boolean(getSelection()?.toString())
  );
}

function insertEvents(events: StreamedEvent[]): void {
  const tbody = document.getElementById('events-tbody');
  if (!tbody) return;
  // Newest first, matching the server-rendered order.
  tbody.insertAdjacentHTML('afterbegin', events.map(liveRowHtml).reverse().join(''));
  for (const row of Array.from(tbody.querySelectorAll('tr[data-href]')).slice(MAX_ROWS)) {
    row.remove();
  }
}

function showPending(count: number): void {
  const pill = document.getElementById('live-pending');
  if (!pill) return;
  pill.hidden = count === 0;
  pill.textContent = count === 0 ? '' : `${count} new event${count === 1 ? '' : 's'} — show`;
}

const liveBuffer = new LiveBuffer<StreamedEvent>({
  isBusy: isReading,
  insert: insertEvents,
  onPending: showPending,
  maxItems: MAX_ROWS,
});

function startStream(): void {
  stopStream();
  source = new EventSource(streamUrl());
  setLabel('connecting');

  source.addEventListener('open', () => {
    const resumed = wasLive;
    reconnectAttempts = 0;
    closedAttempts = 0;
    wasLive = true;
    setLabel('open');
    clearNotice();
    caughtUpUntil = resumed ? Date.now() + 3000 : 0;
  });

  source.addEventListener('message', (ev: MessageEvent<string>) => {
    let raw: StreamedEvent;
    try {
      raw = JSON.parse(ev.data as string) as StreamedEvent;
    } catch {
      return;
    }
    if (!raw.contract_id || !raw.event_id) return;

    const tbody = document.getElementById('events-tbody');
    if (!tbody) return;

    const seen = Array.from(tbody.querySelectorAll('tr[data-href]')).some((r) =>
      (r as HTMLElement).dataset.href?.includes(encodeURIComponent(raw.event_id ?? '')),
    );
    if (seen) return;

    liveBuffer.push(raw.event_id, raw);

    if (Date.now() <= caughtUpUntil) {
      showNotice(INLINE_COPY.streamRestored);
    }
  });

  source.addEventListener('gap', () => {
    showNotice(INLINE_COPY.streamGap);
  });

  source.onerror = () => {
    if (source?.readyState === EventSource.CLOSED) {
      // The browser gave up (non-200 or wrong content type, e.g. 429/503)
      // and will not retry on its own, so back off and retry ourselves.
      stopStream();
      setLabel('off');
      closedAttempts += 1;
      scheduleRetry();
      return;
    }
    reconnectAttempts += 1;
    setLabel('reconnecting');
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      stopStream();
      setLabel('off');
    }
  };
}

function clearRetry(): void {
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  retryWhenVisible = false;
}

function scheduleRetry(): void {
  clearRetry();
  if (document.hidden) {
    retryWhenVisible = true;
    return;
  }
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    startStream();
  }, backoffDelay(closedAttempts));
}

function stopStream(): void {
  if (source) {
    source.onerror = null;
    source.close();
    source = null;
  }
}

document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('#stream-reconnect')) {
    clearRetry();
    closedAttempts = 0;
    startStream();
    return;
  }
  if (target.closest('#live-pending')) {
    liveBuffer.flush();
    // The pill is gone now: keep keyboard focus here, and go to the new rows.
    document.getElementById('events-table')?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
    return;
  }
  const row = target.closest<HTMLTableRowElement>('tr[data-href]');
  if (row?.dataset.href && !target.closest('a')) {
    window.location.href = row.dataset.href;
  }
});

document.addEventListener('scroll', () => {
  if (window.scrollY <= 0) liveBuffer.flush();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (retryTimer !== undefined) {
      clearRetry();
      retryWhenVisible = true;
    }
  } else if (retryWhenVisible) {
    retryWhenVisible = false;
    startStream();
  }
});

startStream();
