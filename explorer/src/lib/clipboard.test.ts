import { describe, expect, it, vi } from 'vitest';
import { copyText } from './clipboard';

describe('copyText', () => {
  it('uses the Clipboard API when it works', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const execCopy = vi.fn();
    expect(await copyText('GABC', { writeText, execCopy })).toBe('copied');
    expect(writeText).toHaveBeenCalledWith('GABC');
    expect(execCopy).not.toHaveBeenCalled();
  });

  it('falls back to execCommand when the Clipboard API is denied', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const execCopy = vi.fn().mockReturnValue(true);
    expect(await copyText('GABC', { writeText, execCopy })).toBe('copied');
    expect(execCopy).toHaveBeenCalledWith('GABC');
  });

  it('falls back to execCommand when the Clipboard API is missing', async () => {
    const execCopy = vi.fn().mockReturnValue(true);
    expect(await copyText('GABC', { execCopy })).toBe('copied');
  });

  it('asks for a manual copy when every path fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const execCopy = vi.fn().mockReturnValue(false);
    expect(await copyText('GABC', { writeText, execCopy })).toBe('manual');
    const throwing = vi.fn(() => {
      throw new Error('blocked');
    });
    expect(await copyText('GABC', { execCopy: throwing })).toBe('manual');
    expect(await copyText('GABC', {})).toBe('manual');
  });
});
