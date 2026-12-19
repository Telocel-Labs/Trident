import { describe, it, expect, vi, beforeEach } from 'vitest';
import { copyToClipboard } from './clipboard';

describe('copyToClipboard', () => {
  let statusElement: HTMLElement;

  beforeEach(() => {
    statusElement = document.createElement('span');
    vi.useFakeTimers();
    navigator.clipboard = { writeText: vi.fn() } as any;
    document.execCommand = vi.fn();
  });

  it('copies successfully using API', async () => {
    (navigator.clipboard.writeText as any).mockResolvedValue(undefined);
    await copyToClipboard('test', statusElement, 'Success');
    expect(statusElement.textContent).toBe('Success');
    vi.advanceTimersByTime(2000);
    expect(statusElement.textContent).toBe('');
  });

  it('falls back to execCommand on failure', async () => {
    (navigator.clipboard.writeText as any).mockRejectedValue(new Error('fail'));
    (document.execCommand as any).mockReturnValue(true);
    await copyToClipboard('test', statusElement, 'Success');
    expect(statusElement.textContent).toBe('Success');
  });

  it('shows manual hint on total failure', async () => {
    (navigator.clipboard.writeText as any).mockRejectedValue(new Error('fail'));
    (document.execCommand as any).mockReturnValue(false);
    await copyToClipboard('test', statusElement, 'Success');
    expect(statusElement.textContent).toBe('Manual copy: Ctrl+C / ⌘C');
  });
});