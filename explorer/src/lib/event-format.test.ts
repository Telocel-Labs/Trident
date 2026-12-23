import { describe, expect, it } from 'vitest';
import { formatEventValue, parseViewMode, readViewMode, VIEW_MODE_KEY, writeViewMode } from './event-format';

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const blocked = {
  getItem: () => {
    throw new Error('denied');
  },
  setItem: () => {
    throw new Error('denied');
  },
};

describe('view preference', () => {
  it('defaults to decoded and ignores junk', () => {
    expect(readViewMode(mem())).toBe('decoded');
    expect(parseViewMode('weird')).toBe('decoded');
    expect(parseViewMode(null)).toBe('decoded');
  });
  it('round-trips raw', () => {
    const s = mem();
    expect(writeViewMode('raw', s)).toBe(true);
    expect(s.getItem(VIEW_MODE_KEY)).toBe('raw');
    expect(readViewMode(s)).toBe('raw');
  });
  it('survives blocked storage', () => {
    expect(readViewMode(blocked)).toBe('decoded');
    expect(writeViewMode('raw', blocked)).toBe(false);
  });
});

describe('formatEventValue', () => {
  it('pretty-prints JSON when decoded and leaves it alone when raw', () => {
    expect(formatEventValue('{"a":1}', 'decoded')).toBe('{\n  "a": 1\n}');
    expect(formatEventValue('{"a":1}', 'raw')).toBe('{"a":1}');
  });
  it('passes non-JSON through in both modes', () => {
    expect(formatEventValue('AAAADwAAAAh0cmFuc2Zlcg==', 'decoded')).toBe('AAAADwAAAAh0cmFuc2Zlcg==');
  });
  it('shows (empty) for missing values', () => {
    expect(formatEventValue('', 'raw')).toBe('(empty)');
    expect(formatEventValue(undefined, 'decoded')).toBe('(empty)');
  });
});
