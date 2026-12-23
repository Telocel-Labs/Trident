import { describe, expect, it } from 'vitest';
import { initDisclosure } from './disclosure';

type Listener = (e: any) => void;

class FakeTarget {
  listeners = new Map<string, Listener[]>();
  children = new Set<unknown>();
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  fire(type: string, e: any = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  contains(other: unknown) {
    return other === this || this.children.has(other);
  }
}

function setup() {
  const button = Object.assign(new FakeTarget(), {
    attrs: {} as Record<string, string>,
    focused: 0,
    setAttribute(n: string, v: string) {
      this.attrs[n] = v;
    },
    focus() {
      this.focused++;
    },
  });
  const link = {};
  const panel = Object.assign(new FakeTarget(), { hidden: true });
  const root = new FakeTarget();
  root.children.add(button).add(panel).add(link);
  const document = new FakeTarget();
  const window = new FakeTarget();
  const mediaQuery = Object.assign(new FakeTarget(), { matches: false });
  const d = initDisclosure({ button, panel, root, document, window, mediaQuery });
  return { button, panel, root, document, window, mediaQuery, link, d };
}

describe('initDisclosure', () => {
  it('starts collapsed with accurate aria-expanded', () => {
    const { button, panel } = setup();
    expect(button.attrs['aria-expanded']).toBe('false');
    expect(panel.hidden).toBe(true);
  });

  it('toggles on button click and keeps aria-expanded in sync', () => {
    const { button, panel } = setup();
    button.fire('click');
    expect(button.attrs['aria-expanded']).toBe('true');
    expect(panel.hidden).toBe(false);
    button.fire('click');
    expect(button.attrs['aria-expanded']).toBe('false');
    expect(panel.hidden).toBe(true);
  });

  it('Escape closes and returns focus to the button', () => {
    const { button, panel, document } = setup();
    button.fire('click');
    document.fire('keydown', { key: 'Escape' });
    expect(panel.hidden).toBe(true);
    expect(button.attrs['aria-expanded']).toBe('false');
    expect(button.focused).toBe(1);
  });

  it('Escape does nothing (and does not steal focus) when closed', () => {
    const { button, document } = setup();
    document.fire('keydown', { key: 'Escape' });
    expect(button.focused).toBe(0);
  });

  it('ignores other keys', () => {
    const { button, d, document } = setup();
    button.fire('click');
    document.fire('keydown', { key: 'a' });
    expect(d.isOpen()).toBe(true);
  });

  it('closes when a link in the panel is clicked, without moving focus', () => {
    const { button, panel, d } = setup();
    button.fire('click');
    panel.fire('click', { target: { closest: (s: string) => (s === 'a' ? {} : null) } });
    expect(d.isOpen()).toBe(false);
    expect(button.focused).toBe(0);
  });

  it('stays open when clicking non-link panel content', () => {
    const { button, panel, d } = setup();
    button.fire('click');
    panel.fire('click', { target: { closest: () => null } });
    expect(d.isOpen()).toBe(true);
  });

  it('closes on outside click but not on inside click', () => {
    const { button, document, link, d } = setup();
    button.fire('click');
    document.fire('click', { target: link });
    expect(d.isOpen()).toBe(true);
    document.fire('click', { target: {} });
    expect(d.isOpen()).toBe(false);
    expect(button.focused).toBe(0);
  });

  it('closes when focus leaves the header, not when it moves within', () => {
    const { button, root, link, d } = setup();
    button.fire('click');
    root.fire('focusout', { relatedTarget: link });
    expect(d.isOpen()).toBe(true);
    root.fire('focusout', { relatedTarget: {} });
    expect(d.isOpen()).toBe(false);
  });

  it('closes on bfcache restore and when the viewport grows past the breakpoint', () => {
    const { button, window, mediaQuery, d } = setup();
    button.fire('click');
    window.fire('pageshow');
    expect(d.isOpen()).toBe(false);
    button.fire('click');
    mediaQuery.fire('change', { matches: false });
    expect(d.isOpen()).toBe(true);
    mediaQuery.fire('change', { matches: true });
    expect(d.isOpen()).toBe(false);
  });
});
