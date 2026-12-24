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

  it('renders live rows with a data-ts timestamp and a Stellar Expert transaction link', async () => {
    const { liveRowHtml } = await import('./contract-sse');
    const html = liveRowHtml({
      contract_id: 'CABC',
      event_id: '1-0',
      ledger_sequence: '123',
      ledger_timestamp: '2025-01-01T00:00:00Z',
      transaction_hash: 'abcdef1234567890abcdef1234567890abcdef12',
      event_index: '0',
      event_type: 'contract',
      topics: '["transfer"]',
      data: '"x"',
    });
    expect(html).toContain('data-ts="2025-01-01T00:00:00Z"');
    expect(html).toContain('title="2025-01-01T00:00:00Z"');
    expect(html).toContain(
      'href="https://stellar.expert/explorer/testnet/tx/abcdef1234567890abcdef1234567890abcdef12"',
    );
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
