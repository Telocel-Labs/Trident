/**
 * Copy-to-clipboard helpers shared by copy buttons.
 * copyText prefers the async Clipboard API and falls back to a hidden
 * textarea + execCommand (non-secure contexts, older browsers).
 */

export const COPIED_RESET_MS = 2000;

export interface CopyDeps {
  clipboard?: { writeText(text: string): Promise<void> } | null;
  doc?: Pick<Document, 'createElement' | 'body' | 'execCommand'> | null;
}

function defaults(): CopyDeps {
  return {
    clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : null,
    doc: typeof document !== 'undefined' ? document : null,
  };
}

export async function copyText(text: string, deps: CopyDeps = defaults()): Promise<boolean> {
  if (deps.clipboard) {
    try {
      await deps.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path */
    }
  }
  const doc = deps.doc;
  if (!doc?.body) return false;
  const area = doc.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  doc.body.appendChild(area);
  try {
    area.select();
    return doc.execCommand('copy');
  } catch {
    return false;
  } finally {
    doc.body.removeChild(area);
  }
}

export type CopyState = 'idle' | 'copied' | 'failed';

/** Visible text, accessible name and live-region message for a button state. */
export function copyUi(state: CopyState, subject: string) {
  switch (state) {
    case 'copied':
      return { text: 'Copied', name: `Copied ${subject}`, status: `Copied ${subject} to clipboard` };
    case 'failed':
      return { text: 'Copy failed', name: `Copy ${subject} failed`, status: `Could not copy ${subject}` };
    default:
      return { text: 'Copy', name: `Copy ${subject}`, status: '' };
  }
}

/**
 * Wire every `[data-copy-button]` under root. The button names its subject
 * with data-copy-subject ("topic 1") and its text either inline
 * (data-copy-text) or via resolveText(button). Confirmation goes to the
 * element with id statusId (an aria-live="polite" region).
 */
export function initCopyButtons(opts: {
  root?: ParentNode;
  statusId?: string;
  resolveText?: (button: HTMLElement) => string | null;
}): void {
  const root = opts.root ?? document;
  const status = opts.statusId ? document.getElementById(opts.statusId) : null;
  for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-copy-button]')) {
    btn.hidden = false;
    const subject = btn.dataset.copySubject ?? 'value';
    const label = btn.querySelector<HTMLElement>('[data-copy-label]') ?? btn;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (state: CopyState) => {
      const ui = copyUi(state, subject);
      label.textContent = ui.text;
      btn.setAttribute('aria-label', ui.name);
      btn.dataset.copyState = state;
      // Clear on reset so copying the same thing again is announced again.
      if (status) status.textContent = ui.status;
    };
    btn.addEventListener('click', async () => {
      const text = opts.resolveText?.(btn) ?? btn.dataset.copyText ?? '';
      clearTimeout(timer);
      show((await copyText(text)) ? 'copied' : 'failed');
      timer = setTimeout(() => show('idle'), COPIED_RESET_MS);
    });
  }
}
