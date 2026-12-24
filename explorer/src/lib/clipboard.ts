/**
 * Copy helper shared by every copy button (issue #941).
 *
 * Tries the async Clipboard API, falls back to a hidden-textarea
 * `document.execCommand('copy')`, and reports which path worked so the caller
 * can announce the result through a `role="status"` live region and, when
 * both fail, tell the reader to copy manually.
 */

export type CopyResult = 'copied' | 'manual';

export const MANUAL_COPY_HINT = "Couldn't copy automatically — press Ctrl+C / ⌘C";

export interface CopyDeps {
  writeText?: (text: string) => Promise<void>;
  /** Legacy synchronous copy; returns whether it succeeded. */
  execCopy?: (text: string) => boolean;
}

export async function copyText(text: string, deps: CopyDeps): Promise<CopyResult> {
  if (deps.writeText) {
    try {
      await deps.writeText(text);
      return 'copied';
    } catch {
      // Denied, insecure context or no user-gesture link: try the fallback.
    }
  }
  if (deps.execCopy) {
    try {
      if (deps.execCopy(text)) return 'copied';
    } catch {
      // Fall through to the manual hint.
    }
  }
  return 'manual';
}

/** Browser dependencies for `copyText`. */
export function browserCopyDeps(): CopyDeps {
  return {
    writeText: navigator.clipboard?.writeText ? (t) => navigator.clipboard.writeText(t) : undefined,
    execCopy: (t) => {
      const area = document.createElement('textarea');
      area.value = t;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      document.body.appendChild(area);
      area.select();
      try {
        return document.execCommand('copy');
      } finally {
        document.body.removeChild(area);
      }
    },
  };
}

/**
 * Copy `text`, announce the outcome in `status` (a polite live region) and,
 * on failure, select `fallbackTarget`'s text so the reader can press Ctrl+C.
 */
export async function copyWithFeedback(
  text: string,
  status: HTMLElement,
  successMessage: string,
  fallbackTarget?: HTMLElement | null,
): Promise<CopyResult> {
  const result = await copyText(text, browserCopyDeps());
  if (result === 'copied') {
    status.textContent = successMessage;
  } else {
    status.textContent = MANUAL_COPY_HINT;
    if (fallbackTarget) {
      const range = document.createRange();
      range.selectNodeContents(fallbackTarget);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }
  return result;
}
