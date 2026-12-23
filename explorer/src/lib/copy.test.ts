import { describe, expect, it, vi } from 'vitest';
import { copyText, copyUi, COPIED_RESET_MS } from './copy';

function fakeDoc(execResult: boolean | 'throw' = true) {
  const area = { value: '', style: {} as Record<string, string>, setAttribute() {}, select: vi.fn() };
  const body = { appendChild: vi.fn(), removeChild: vi.fn() };
  return {
    area,
    body,
    doc: {
      createElement: () => area,
      body,
      execCommand: () => {
        if (execResult === 'throw') throw new Error('no');
        return execResult;
      },
    } as never,
  };
}

describe('copyText', () => {
  it('uses the Clipboard API when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyText('x', { clipboard: { writeText }, doc: null })).toBe(true);
    expect(writeText).toHaveBeenCalledWith('x');
  });
  it('falls back to execCommand when the Clipboard API rejects', async () => {
    const f = fakeDoc(true);
    const ok = await copyText('hello', { clipboard: { writeText: () => Promise.reject(new Error('x')) }, doc: f.doc });
    expect(ok).toBe(true);
    expect(f.area.value).toBe('hello');
    expect(f.body.removeChild).toHaveBeenCalled();
  });
  it('falls back when there is no Clipboard API', async () => {
    expect(await copyText('a', { clipboard: null, doc: fakeDoc(true).doc })).toBe(true);
  });
  it('reports failure when nothing works', async () => {
    expect(await copyText('a', { clipboard: null, doc: fakeDoc(false).doc })).toBe(false);
    const t = fakeDoc('throw');
    expect(await copyText('a', { clipboard: null, doc: t.doc })).toBe(false);
    expect(t.body.removeChild).toHaveBeenCalled();
    expect(await copyText('a', { clipboard: null, doc: null })).toBe(false);
  });
});

describe('copyUi', () => {
  it('keeps the visible text inside the accessible name', () => {
    expect(copyUi('idle', 'topic 1')).toMatchObject({ text: 'Copy', name: 'Copy topic 1' });
    expect(copyUi('copied', 'data')).toMatchObject({ text: 'Copied', name: 'Copied data', status: 'Copied data to clipboard' });
    expect(copyUi('failed', 'data').status).toBe('Could not copy data');
  });
  it('resets after about two seconds', () => {
    expect(COPIED_RESET_MS).toBe(2000);
  });
});
