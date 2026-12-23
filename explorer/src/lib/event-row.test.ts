import { describe, expect, it } from 'vitest';
import { esc, eventLinkLabel, eventRowHtml, shouldNavigateOnRowClick } from './event-row';

const base = {
  id: 'abc-123',
  contract_id: 'CABC',
  ledger_sequence: 55123,
  ledger_timestamp: '2026-01-01T00:00:00Z',
  transaction_hash: 'a'.repeat(64),
  event_type: 'contract',
  topics: ['transfer', 'GADDR'],
  data: '{"x":1}',
};

describe('eventLinkLabel', () => {
  it('names the event type and ledger, and contains the visible text', () => {
    const name = eventLinkLabel('transfer', 55123);
    expect(name).toBe('View transfer event at ledger 55123');
    expect(name).toContain('transfer');
  });
});

describe('eventRowHtml', () => {
  it('contains a real link to the event page with a descriptive name', () => {
    const html = eventRowHtml(base, 'testnet', 'just now');
    expect(html).toContain('data-href="/contract/CABC/event/abc-123?network=testnet"');
    expect(html).toContain('<a href="/contract/CABC/event/abc-123?network=testnet" aria-label="View transfer event at ledger 55123"');
    expect(html).toContain('>transfer</a>');
  });

  it('falls back to the event type when there are no topics', () => {
    const html = eventRowHtml({ ...base, topics: [] }, 'mainnet', 'just now');
    expect(html).toContain('aria-label="View contract event at ledger 55123"');
    expect(html).toContain('network=mainnet');
    expect(html).toContain('stellar.expert/explorer/public/tx/');
  });

  it('escapes untrusted values in text and attributes', () => {
    const evil = `"><img src=x onerror=alert(1)>'`;
    const html = eventRowHtml(
      { ...base, id: evil, topics: [evil, evil], data: evil, ledger_timestamp: evil, event_type: evil },
      'testnet',
      evil,
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});

describe('esc', () => {
  it('escapes the five HTML metacharacters', () => {
    expect(esc(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
    expect(esc(null)).toBe('');
  });
});

describe('shouldNavigateOnRowClick', () => {
  const plain = { button: 0, onInteractive: false, selectedText: '' };
  it('navigates on a plain primary click', () => {
    expect(shouldNavigateOnRowClick(plain)).toBe(true);
  });
  it('ignores clicks on inner links and controls', () => {
    expect(shouldNavigateOnRowClick({ ...plain, onInteractive: true })).toBe(false);
  });
  it('ignores clicks while text is selected, but not whitespace-only selections', () => {
    expect(shouldNavigateOnRowClick({ ...plain, selectedText: 'GADDR' })).toBe(false);
    expect(shouldNavigateOnRowClick({ ...plain, selectedText: '  ' })).toBe(true);
  });
  it('ignores non-primary and modified clicks and prevented events', () => {
    expect(shouldNavigateOnRowClick({ ...plain, button: 1 })).toBe(false);
    expect(shouldNavigateOnRowClick({ ...plain, ctrlKey: true })).toBe(false);
    expect(shouldNavigateOnRowClick({ ...plain, metaKey: true })).toBe(false);
    expect(shouldNavigateOnRowClick({ ...plain, shiftKey: true })).toBe(false);
    expect(shouldNavigateOnRowClick({ ...plain, defaultPrevented: true })).toBe(false);
  });
});
