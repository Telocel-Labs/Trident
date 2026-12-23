import { describe, expect, it } from 'vitest';
import { findAdjacentEvents, pickAdjacent } from './adjacent-events';
import type { AdjacentEvent, ListPage } from './adjacent-events';

const ev = (id: string, ledger: number, idx: number): AdjacentEvent => ({
  id,
  contract_id: 'C1',
  ledger_sequence: ledger,
  event_index: idx,
  topics: ['t'],
  event_type: 'contract',
});

/** In-memory fake of the API: ASC order, inclusive range, 0 = unbounded, keyset cursor. */
function fakeApi(all: AdjacentEvent[], calls: { n: number } = { n: 0 }): ListPage {
  return async ({ ledgerFrom, ledgerTo, cursor, limit }) => {
    calls.n++;
    const sorted = [...all].sort(
      (a, b) => a.ledger_sequence - b.ledger_sequence || a.event_index - b.event_index,
    );
    let rows = sorted.filter(
      (e) =>
        (ledgerFrom === 0 || e.ledger_sequence >= ledgerFrom) &&
        (ledgerTo === 0 || e.ledger_sequence <= ledgerTo),
    );
    if (cursor) {
      const [l, i] = cursor.split('_').map(Number);
      rows = rows.filter((e) => e.ledger_sequence > l || (e.ledger_sequence === l && e.event_index > i));
    }
    const page = rows.slice(0, limit);
    const hasMore = page.length === limit;
    const last = page[page.length - 1];
    return {
      events: page as never,
      has_more: hasMore,
      next_cursor: hasMore && last ? `${last.ledger_sequence}_${last.event_index}` : null,
    };
  };
}

describe('pickAdjacent', () => {
  const list = [ev('b', 5, 1), ev('a', 5, 0), ev('c', 5, 2)];
  it('orders by event_index within the ledger', () => {
    expect(pickAdjacent(list, 'b')).toMatchObject({ found: true, prev: { id: 'a' }, next: { id: 'c' } });
  });
  it('has no prev at the first and no next at the last event', () => {
    expect(pickAdjacent(list, 'a').prev).toBeNull();
    expect(pickAdjacent(list, 'c').next).toBeNull();
  });
  it('reports not found for an unknown id or an empty list', () => {
    expect(pickAdjacent(list, 'zz').found).toBe(false);
    expect(pickAdjacent([], 'a').found).toBe(false);
  });
});

describe('findAdjacentEvents', () => {
  it('uses same-ledger neighbours without extra requests', async () => {
    const calls = { n: 0 };
    const all = [ev('a', 10, 0), ev('b', 10, 1), ev('c', 10, 2)];
    const r = await findAdjacentEvents(all[1], fakeApi(all, calls));
    expect(r.prev).toEqual({ state: 'found', event: all[0] });
    expect(r.next).toEqual({ state: 'found', event: all[2] });
    expect(calls.n).toBe(1);
  });

  it('crosses ledgers in both directions', async () => {
    const all = [ev('p', 7, 3), ev('x', 10, 0), ev('n', 12, 0), ev('n2', 12, 1)];
    const r = await findAdjacentEvents(all[1], fakeApi(all));
    expect(r.prev).toMatchObject({ state: 'found', event: { id: 'p' } });
    expect(r.next).toMatchObject({ state: 'found', event: { id: 'n' } });
  });

  it('takes the last event of the nearest earlier ledger, across pages', async () => {
    const earlier = Array.from({ length: 450 }, (_, i) => ev(`e${i}`, 8, i));
    const cur = ev('cur', 10, 0);
    const r = await findAdjacentEvents(cur, fakeApi([...earlier, cur]));
    expect(r.prev).toMatchObject({ state: 'found', event: { id: 'e449' } });
  });

  it('widens the previous-event window for sparse contracts', async () => {
    const old = ev('old', 5, 0);
    const cur = ev('cur', 50_000, 0);
    const r = await findAdjacentEvents(cur, fakeApi([old, cur]));
    expect(r.prev).toMatchObject({ state: 'found', event: { id: 'old' } });
    expect(r.next).toEqual({ state: 'none' });
  });

  it('reports none for the only event, and for ledger 1', async () => {
    const only = ev('only', 1, 0);
    expect(await findAdjacentEvents(only, fakeApi([only]))).toEqual({
      prev: { state: 'none' },
      next: { state: 'none' },
    });
  });

  it('is unknown when the event is not in the list (empty/stale)', async () => {
    const r = await findAdjacentEvents(ev('ghost', 3, 0), fakeApi([]));
    expect(r).toEqual({ prev: { state: 'unknown' }, next: { state: 'unknown' } });
  });

  it('degrades to unknown instead of throwing when the API fails', async () => {
    const boom: ListPage = async () => {
      throw new Error('down');
    };
    const r = await findAdjacentEvents(ev('a', 3, 0), boom);
    expect(r).toEqual({ prev: { state: 'unknown' }, next: { state: 'unknown' } });
  });

  it('keeps the side that worked when only the cross-ledger lookup fails', async () => {
    const all = [ev('a', 10, 0)];
    const base = fakeApi(all);
    const flaky: ListPage = async (p) => {
      if (p.ledgerFrom !== 10) throw new Error('down');
      return base(p);
    };
    const r = await findAdjacentEvents(all[0], flaky);
    expect(r).toEqual({ prev: { state: 'unknown' }, next: { state: 'unknown' } });
  });
});
