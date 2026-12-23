import type { ListEventsResponse, SorobanEvent } from './types';

/**
 * Previous/next event of the same contract, in the API's own order
 * (ledger_sequence ASC, event_index ASC).
 *
 * The list endpoint only sorts ascending and has no "before" cursor, so:
 *  - events in the same ledger are fetched with ledgerFrom = ledgerTo = L and
 *    the neighbours are picked by event_index (exact, handles shared ledgers);
 *  - next across ledgers is the first event with ledger >= L + 1 (limit 1);
 *  - previous across ledgers is the last event in an expanding window below L
 *    (widths in PREV_WINDOWS, then everything), paging with the cursor, with a
 *    hard cap on requests. If the cap is hit the answer is "unknown" and the
 *    page hides that link instead of guessing.
 */

export type AdjacentEvent = Pick<
  SorobanEvent,
  'id' | 'contract_id' | 'ledger_sequence' | 'event_index' | 'topics' | 'event_type'
>;

export type Neighbour =
  | { state: 'found'; event: AdjacentEvent }
  | { state: 'none' }
  | { state: 'unknown' };

export interface Adjacent {
  prev: Neighbour;
  next: Neighbour;
}

export type ListPage = (p: {
  ledgerFrom: number;
  ledgerTo: number;
  cursor?: string;
  limit: number;
}) => Promise<Pick<ListEventsResponse, 'events' | 'has_more' | 'next_cursor'>>;

const PAGE = 200;
const MAX_PAGES = 5;
const PREV_WINDOWS = [1_000, 100_000];
const UNKNOWN: Adjacent = { prev: { state: 'unknown' }, next: { state: 'unknown' } };

function byPosition(a: AdjacentEvent, b: AdjacentEvent): number {
  return a.ledger_sequence - b.ledger_sequence || a.event_index - b.event_index;
}

/**
 * Neighbours of `currentId` among events of one ledger. `found` is false when
 * the event is not in the list (so nothing can be said about its neighbours).
 */
export function pickAdjacent<T extends AdjacentEvent>(
  sameLedger: T[],
  currentId: string,
): { found: boolean; prev: T | null; next: T | null } {
  const sorted = [...sameLedger].sort(byPosition);
  const i = sorted.findIndex((e) => e.id === currentId);
  if (i === -1) return { found: false, prev: null, next: null };
  return { found: true, prev: sorted[i - 1] ?? null, next: sorted[i + 1] ?? null };
}

/** All events of a ledger range in order, or null if more than MAX_PAGES pages. */
async function collect(
  list: ListPage,
  ledgerFrom: number,
  ledgerTo: number,
): Promise<AdjacentEvent[] | null> {
  const out: AdjacentEvent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await list({ ledgerFrom, ledgerTo, cursor, limit: PAGE });
    out.push(...res.events);
    if (!res.has_more || !res.next_cursor) return out;
    cursor = res.next_cursor;
  }
  return null;
}

async function previousAcrossLedgers(list: ListPage, ledger: number): Promise<Neighbour> {
  if (ledger <= 1) return { state: 'none' };
  const to = ledger - 1;
  const froms = [...PREV_WINDOWS.map((w) => Math.max(1, to - w + 1)), 1];
  let tried = -1;
  for (const from of froms) {
    if (from === tried) continue;
    tried = from;
    const events = await collect(list, from, to);
    if (events === null) return { state: 'unknown' };
    if (events.length > 0) {
      return { state: 'found', event: [...events].sort(byPosition)[events.length - 1] };
    }
    if (from === 1) return { state: 'none' };
  }
  return { state: 'none' };
}

async function nextAcrossLedgers(list: ListPage, ledger: number): Promise<Neighbour> {
  const res = await list({ ledgerFrom: ledger + 1, ledgerTo: 0, limit: 1 });
  const event = res.events[0];
  return event ? { state: 'found', event } : { state: 'none' };
}

/** Never throws: any API failure degrades to "unknown" for the affected side. */
export async function findAdjacentEvents(
  current: AdjacentEvent,
  list: ListPage,
): Promise<Adjacent> {
  let same: AdjacentEvent[] | null;
  try {
    same = await collect(list, current.ledger_sequence, current.ledger_sequence);
  } catch {
    return UNKNOWN;
  }
  if (same === null) return UNKNOWN;
  const picked = pickAdjacent(same, current.id);
  if (!picked.found) return UNKNOWN;

  const side = async (
    hit: AdjacentEvent | null,
    across: () => Promise<Neighbour>,
  ): Promise<Neighbour> => {
    if (hit) return { state: 'found', event: hit };
    try {
      return await across();
    } catch {
      return { state: 'unknown' };
    }
  };

  const [prev, next] = await Promise.all([
    side(picked.prev, () => previousAcrossLedgers(list, current.ledger_sequence)),
    side(picked.next, () => nextAcrossLedgers(list, current.ledger_sequence)),
  ]);
  return { prev, next };
}
