import type { Network } from './types';
import { eventPath } from './event-url';
import { stellarExpertBase, truncate } from './format';

/**
 * Shared pieces of an events-table row. The server-rendered rows
 * (pages/contract/[address]/index.astro) use the same label and class
 * constants; client-built rows (live feed, Load more) are produced by
 * eventRowHtml below, so every row has the same structure and every row has a
 * real link to the event page (keyboard and screen-reader users cannot use the
 * row click).
 */

export const ROW_CLASS = 'hover:bg-gray-900/60 focus-within:bg-gray-900/60 cursor-pointer transition-colors';
export const BADGE_LINK_CLASS =
  'inline-block px-2 py-0.5 rounded-full text-xs bg-indigo-900/50 text-indigo-300 font-medium hover:bg-indigo-900 hover:text-indigo-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-950';

/** Escapes text for use in HTML text and double- or single-quoted attributes. */
export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Accessible name of the row's event link. It starts with the visible badge
 * text's context ("View <label> event ...") and includes the visible text, as
 * WCAG 2.5.3 (Label in Name) requires.
 */
export function eventLinkLabel(label: string, ledgerSequence: number | string): string {
  return `View ${label} event at ledger ${ledgerSequence}`;
}

export interface RowEvent {
  id: string;
  contract_id: string;
  ledger_sequence: number | string;
  ledger_timestamp: string;
  transaction_hash: string;
  event_type: string;
  topics: string[];
  data: string;
}

/** Same markup as the server-rendered row; timeLabel is e.g. "just now". */
export function eventRowHtml(e: RowEvent, network: Network, timeLabel: string): string {
  const href = eventPath(e.contract_id, e.id, network);
  const label = e.topics[0] ?? e.event_type;
  const tx = e.transaction_hash;
  return `
  <tr data-href="${esc(href)}" class="${ROW_CLASS}">
    <td class="px-4 py-3 text-gray-400 whitespace-nowrap text-xs" title="${esc(e.ledger_timestamp)}">${esc(timeLabel)}</td>
    <td class="px-4 py-3 font-mono text-gray-300 text-xs">${esc(e.ledger_sequence)}</td>
    <td class="px-4 py-3"><a href="${esc(href)}" aria-label="${esc(eventLinkLabel(label, e.ledger_sequence))}" class="${BADGE_LINK_CLASS}">${esc(label)}</a></td>
    <td class="px-4 py-3 font-mono text-gray-400 text-xs truncate max-w-[180px] hidden md:table-cell" title="${esc(e.topics[1] ?? '')}">${e.topics[1] ? esc(truncate(e.topics[1], 12, 8)) : '—'}</td>
    <td class="px-4 py-3 hidden lg:table-cell">${tx ? `<a href="${esc(`${stellarExpertBase(network)}/tx/${encodeURIComponent(tx)}`)}" target="_blank" rel="noopener noreferrer" class="font-mono text-xs text-gray-400 hover:text-indigo-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 rounded" title="${esc(tx)}">${esc(truncate(tx, 8, 6))} <span aria-hidden="true">↗</span><span class="sr-only"> (opens in a new tab)</span></a>` : '—'}</td>
    <td class="px-4 py-3 hidden xl:table-cell font-mono text-xs text-gray-500 max-w-[200px] truncate" title="${esc(e.data)}">${e.data ? esc(String(e.data).slice(0, 60)) : '—'}</td>
  </tr>`.trim();
}

export interface RowClickInput {
  button: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  /** The click landed on (or inside) a link, button or form control. */
  onInteractive: boolean;
  /** Text currently selected on the page, if any. */
  selectedText: string;
}

/**
 * Whether a click on a table row should navigate to the row's event page.
 * The row click is a mouse convenience; it must not hijack inner links,
 * modified clicks (new tab) or a drag-selection the user is making to copy text.
 */
export function shouldNavigateOnRowClick(c: RowClickInput): boolean {
  if (c.defaultPrevented) return false;
  if (c.button !== 0) return false;
  if (c.ctrlKey || c.metaKey || c.shiftKey || c.altKey) return false;
  if (c.onInteractive) return false;
  if (c.selectedText.trim() !== '') return false;
  return true;
}
