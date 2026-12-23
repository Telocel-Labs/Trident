/**
 * Toggle logic for the mobile header menu (a disclosure: button + panel).
 * Kept free of DOM globals so it can be unit-tested with plain fakes.
 */

export interface DisclosureNode {
  contains(other: unknown): boolean;
}

export interface DisclosureButton extends DisclosureNode {
  setAttribute(name: string, value: string): void;
  focus(): void;
}

export interface DisclosurePanel extends DisclosureNode {
  hidden: boolean;
}

export interface DisclosureEventTarget {
  addEventListener(type: string, listener: (e: any) => void): void;
}

export interface DisclosureOptions {
  button: DisclosureButton & DisclosureEventTarget;
  panel: DisclosurePanel & DisclosureEventTarget;
  /** Ancestor holding both button and panel (the header). */
  root: DisclosureNode & DisclosureEventTarget;
  document: DisclosureEventTarget;
  /** Window-like target for `pageshow` (bfcache restores). */
  window?: DisclosureEventTarget;
  /** Closes the menu when the viewport grows past the mobile breakpoint. */
  mediaQuery?: DisclosureEventTarget & { matches: boolean };
}

export interface Disclosure {
  open(): void;
  close(opts?: { restoreFocus?: boolean }): void;
  isOpen(): boolean;
}

export function initDisclosure(o: DisclosureOptions): Disclosure {
  let expanded = false;

  const sync = () => {
    o.button.setAttribute('aria-expanded', String(expanded));
    o.panel.hidden = !expanded;
  };

  const open = () => {
    expanded = true;
    sync();
  };

  const close = ({ restoreFocus = false }: { restoreFocus?: boolean } = {}) => {
    if (!expanded) return;
    expanded = false;
    sync();
    if (restoreFocus) o.button.focus();
  };

  o.button.addEventListener('click', () => (expanded ? close() : open()));

  // Escape closes and returns focus to the button.
  o.document.addEventListener('keydown', (e: { key: string }) => {
    if (e.key === 'Escape' && expanded) close({ restoreFocus: true });
  });

  // Following a link closes the menu (same-page anchors, new-tab links).
  o.panel.addEventListener('click', (e: { target: { closest?: (s: string) => unknown } | null }) => {
    if (e.target?.closest?.('a')) close();
  });

  // Click outside the header closes without stealing focus.
  o.document.addEventListener('click', (e: { target: unknown }) => {
    if (expanded && !o.root.contains(e.target)) close();
  });

  // Tabbing out of the header closes it.
  o.root.addEventListener('focusout', (e: { relatedTarget: unknown }) => {
    if (expanded && e.relatedTarget && !o.root.contains(e.relatedTarget)) close();
  });

  o.window?.addEventListener('pageshow', () => close());
  o.mediaQuery?.addEventListener('change', (e: { matches: boolean }) => {
    if (e.matches) close();
  });

  sync();
  return { open, close, isOpen: () => expanded };
}
