import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MockEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];

  readyState = MockEventSource.CONNECTING;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((ev: unknown) => void)[]>();

  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }

  close(): void {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }

  emitOpen(): void {
    this.readyState = MockEventSource.OPEN;
    for (const cb of this.listeners.get('open') ?? []) cb({});
  }

  failTransient(): void {
    this.readyState = MockEventSource.CONNECTING;
    this.onerror?.();
  }

  failTerminal(): void {
    this.readyState = MockEventSource.CLOSED;
    this.onerror?.();
  }
}

function fakePill() {
  return {
    innerHTML: '',
    title: '',
    attrs: {} as Record<string, string>,
    setAttribute(name: string, value: string) {
      this.attrs[name] = value;
    },
  };
}

function fakeDocument(pill: ReturnType<typeof fakePill>) {
  const listeners = new Map<string, ((ev: unknown) => void)[]>();
  return {
    hidden: false,
    getElementById: (id: string) => (id === 'stream-status' ? pill : null),
    addEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb]);
    },
    dispatch(type: string, ev: unknown = {}) {
      for (const cb of listeners.get(type) ?? []) cb(ev);
    },
  };
}

const latest = () => MockEventSource.instances[MockEventSource.instances.length - 1];

describe('contract live feed', () => {
  let pill: ReturnType<typeof fakePill>;
  let doc: ReturnType<typeof fakeDocument>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    MockEventSource.instances = [];
    pill = fakePill();
    doc = fakeDocument(pill);
    vi.stubGlobal('EventSource', MockEventSource);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', {
      location: { search: '?network=testnet', pathname: '/contract/CABC/', href: '' },
    });
    await import('./contract-sse');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the browser retrying on transient (CONNECTING) errors, then gives up after 10', () => {
    const es = latest();
    es.failTransient();
    expect(pill.title).toBe('Reconnecting…');
    expect(es.closed).toBe(false);

    for (let i = 0; i < 9; i++) es.failTransient();
    expect(es.closed).toBe(true);
    expect(pill.title).toBe('Live feed unavailable');
    expect(pill.innerHTML).toContain('stream-reconnect');

    vi.advanceTimersByTime(120_000);
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it('shows the unavailable state with a Reconnect button when the stream is CLOSED (e.g. 429/503)', () => {
    latest().failTerminal();
    expect(pill.title).toBe('Live feed unavailable');
    expect(pill.attrs['aria-label']).toBe('Live feed unavailable');
    expect(pill.innerHTML).toContain('stream-reconnect');
  });

  it('retries a CLOSED stream with capped exponential backoff and resets after a successful open', () => {
    const delays: number[] = [];
    for (let attempt = 0; attempt < 7; attempt++) {
      const before = MockEventSource.instances.length;
      latest().failTerminal();
      let waited = 0;
      while (MockEventSource.instances.length === before) {
        vi.advanceTimersByTime(500);
        waited += 500;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000]);

    latest().emitOpen();
    expect(pill.title).toBe('Live');
    const before = MockEventSource.instances.length;
    latest().failTerminal();
    vi.advanceTimersByTime(2000);
    expect(MockEventSource.instances.length).toBe(before + 1);
  });

  it('does not retry while the tab is hidden and reconnects when it is shown again', () => {
    latest().failTerminal();
    doc.hidden = true;
    doc.dispatch('visibilitychange');
    vi.advanceTimersByTime(120_000);
    expect(MockEventSource.instances).toHaveLength(1);

    doc.hidden = false;
    doc.dispatch('visibilitychange');
    expect(MockEventSource.instances).toHaveLength(2);
  });

  it('cancels the pending retry when the user clicks Reconnect', () => {
    latest().failTerminal();
    doc.dispatch('click', {
      target: { closest: (sel: string) => (sel === '#stream-reconnect' ? {} : null) },
    });
    expect(MockEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(120_000);
    expect(MockEventSource.instances).toHaveLength(2);
  });
});

describe('live rows and row click', () => {
  let doc: { hidden: boolean; getElementById: (id: string) => unknown; addEventListener: (t: string, cb: (e: unknown) => void) => void; dispatch: (t: string, e?: unknown) => void };
  let tbody: { html: string; insertAdjacentHTML: (w: string, h: string) => void };
  let win: { location: { search: string; pathname: string; href: string }; getSelection?: () => { toString(): string } };
  let es: MockEventSource;

  beforeEach(async () => {
    vi.resetModules();
    MockEventSource.instances = [];
    tbody = {
      html: '',
      insertAdjacentHTML(_w: string, h: string) {
        this.html += h;
      },
    };
    // Not hovered, focused or selected, so the live buffer inserts straight away.
    Object.assign(tbody, { querySelectorAll: () => [], matches: () => false, contains: () => false });
    const fd = fakeDocument(fakePill());
    doc = fd;
    const orig = fd.getElementById;
    doc.getElementById = (id: string) => (id === 'events-tbody' ? tbody : orig(id));
    win = { location: { search: '?network=testnet', pathname: '/contract/CABC/', href: '' } };
    vi.stubGlobal('EventSource', MockEventSource);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    vi.stubGlobal('getSelection', () => null);
    await import('./contract-sse');
    es = latest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function emit(data: unknown) {
    (es as unknown as { listeners: Map<string, ((e: unknown) => void)[]> }).listeners
      .get('message')!
      .forEach((cb) => cb({ data: JSON.stringify(data) }));
  }

  it('builds live rows with an escaped, named link to the event', () => {
    emit({
      contract_id: 'CABC',
      event_id: 'ev<1>',
      ledger_sequence: '77',
      ledger_timestamp: 't',
      transaction_hash: 'f'.repeat(64),
      event_index: '0',
      event_type: 'contract',
      topics: JSON.stringify(['mint"<b>']),
      data: '{}',
    });
    expect(tbody.html).toContain('aria-label="View mint&quot;&lt;b&gt; event at ledger 77"');
    expect(tbody.html).toContain('href="/contract/CABC/event/ev%3C1%3E?network=testnet"');
    expect(tbody.html).not.toContain('<b>');
  });

  const rowClick = (over: Record<string, unknown> = {}, interactive = false) => {
    const row = { dataset: { href: '/contract/CABC/event/1?network=testnet' } };
    doc.dispatch('click', {
      button: 0,
      target: {
        closest: (sel: string) =>
          sel === 'tr[data-href]' ? row : sel.includes('a,') && interactive ? {} : null,
      },
      ...over,
    });
  };

  it('navigates on a plain row click', () => {
    rowClick();
    expect(win.location.href).toBe('/contract/CABC/event/1?network=testnet');
  });

  it('does not navigate when the click is on an inner link or while selecting text', () => {
    rowClick({}, true);
    expect(win.location.href).toBe('');
    win.getSelection = () => ({ toString: () => 'selected' });
    rowClick();
    expect(win.location.href).toBe('');
  });
});

describe('backoffDelay', () => {
  it('doubles from 2s, caps at 60s, and applies +/-20% jitter', async () => {
    vi.stubGlobal('window', { location: { search: '', pathname: '/contract/C/' } });
    vi.stubGlobal('document', { getElementById: () => null, addEventListener: () => {} });
    vi.stubGlobal('EventSource', MockEventSource);
    vi.resetModules();
    const { backoffDelay } = await import('./contract-sse');
    expect(backoffDelay(1, () => 0.5)).toBe(2000);
    expect(backoffDelay(3, () => 0.5)).toBe(8000);
    expect(backoffDelay(20, () => 0.5)).toBe(60_000);
    expect(backoffDelay(1, () => 0)).toBe(1600);
    expect(backoffDelay(1, () => 1)).toBe(2400);
    expect(backoffDelay(20, () => 1)).toBe(60_000);
    vi.unstubAllGlobals();
  });
});
