import { describe, expect, it } from 'vitest';
import { classifyQuery } from './search';

// Valid strkey (checksum-correct) contract ids.
const C = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const TX = 'a'.repeat(32) + '0123456789abcdef0123456789abcdef';
const UUID = '58d2bb36-1a2b-4c3d-8e4f-0123456789ab';

describe('classifyQuery', () => {
  it('accepts a valid contract id', () => {
    expect(classifyQuery(C)).toEqual({ kind: 'contract', value: C });
  });

  it('upper-cases a lowercase or mixed-case contract id', () => {
    expect(classifyQuery(C.toLowerCase())).toEqual({ kind: 'contract', value: C });
    expect(classifyQuery(C.slice(0, 10) + C.slice(10).toLowerCase()).value).toBe(C);
  });

  it('trims whitespace and surrounding quotes', () => {
    expect(classifyQuery(`  ${C}\n`).value).toBe(C);
    expect(classifyQuery(`"${C}"`).value).toBe(C);
    expect(classifyQuery(`'${UUID}'`)).toEqual({ kind: 'event', value: UUID });
  });

  it('rejects a contract-shaped id with a bad checksum', () => {
    const bad = C.slice(0, -1) + (C.endsWith('A') ? 'B' : 'A');
    const r = classifyQuery(bad);
    expect(r.kind).toBe('invalid');
    expect(r.error).toMatch(/contract address/);
  });

  it('rejects contract ids that are one character too short or too long', () => {
    expect(classifyQuery(C.slice(0, -1)).kind).toBe('invalid');
    expect(classifyQuery(C + 'A').kind).toBe('invalid');
  });

  it('classifies event UUIDs in any case, and undashed', () => {
    expect(classifyQuery(UUID)).toEqual({ kind: 'event', value: UUID });
    expect(classifyQuery(UUID.toUpperCase())).toEqual({ kind: 'event', value: UUID });
    expect(classifyQuery(UUID.replaceAll('-', ''))).toEqual({ kind: 'event', value: UUID });
  });

  it('rejects malformed UUIDs', () => {
    expect(classifyQuery('58d2bb36-1a2b-4c3d-8e4f-0123456789a').kind).toBe('invalid');
    expect(classifyQuery('58d2bb36-1a2b-4c3d-8e4f-0123456789abc').kind).toBe('invalid');
    expect(classifyQuery('58d2bb36-1a2b-4c3d-8e4f-0123456789zz').kind).toBe('invalid');
  });

  it('classifies a 64-char hex tx hash, lower-casing it', () => {
    expect(classifyQuery(TX)).toEqual({ kind: 'tx', value: TX });
    expect(classifyQuery(TX.toUpperCase())).toEqual({ kind: 'tx', value: TX });
  });

  it('accepts a 0x prefix on tx hashes only', () => {
    expect(classifyQuery(`0x${TX}`)).toEqual({ kind: 'tx', value: TX });
    expect(classifyQuery(`0x${C}`).kind).toBe('invalid');
    expect(classifyQuery(`0x${UUID}`).kind).toBe('invalid');
  });

  it('rejects hex strings of the wrong length', () => {
    expect(classifyQuery(TX.slice(1)).kind).toBe('invalid');
    expect(classifyQuery(TX + '0').kind).toBe('invalid');
    expect(classifyQuery('g'.repeat(64)).kind).toBe('invalid');
  });

  it('returns invalid for empty, whitespace and non-string input without throwing', () => {
    expect(classifyQuery('').kind).toBe('invalid');
    expect(classifyQuery('   ').kind).toBe('invalid');
    expect(classifyQuery(undefined).kind).toBe('invalid');
    expect(classifyQuery(null).kind).toBe('invalid');
    expect(classifyQuery(42).kind).toBe('invalid');
  });

  it('returns invalid with a message for arbitrary text and path-like input', () => {
    for (const s of ['hello', '../etc/passwd', '/contract/' + C, '<script>', 'GABC']) {
      const r = classifyQuery(s);
      expect(r.kind).toBe('invalid');
      expect(r.error).toBeTruthy();
    }
  });
});
