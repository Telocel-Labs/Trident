import type { Network } from './types';

/** Cookie remembering the reader's last explicit network choice. */
export const NETWORK_COOKIE = 'trident_network';

export function parseNetwork(value: string | null | undefined): Network | null {
  return value === 'mainnet' || value === 'testnet' ? value : null;
}

/**
 * Network for a request: an explicit `?network=` always wins (so shared links
 * stay explicit), then the cookie, then testnet.
 */
export function resolveNetwork(query: string | null | undefined, cookie: string | null | undefined): Network {
  return parseNetwork(query) ?? parseNetwork(cookie) ?? 'testnet';
}

/** `path` with `network` as its query parameter, keeping any other params. */
export function withNetwork(path: string, network: Network, params?: URLSearchParams): string {
  const next = new URLSearchParams(params);
  next.set('network', network);
  return `${path}?${next.toString()}`;
}

/** Where the switcher sends the reader: contract/event pages are network-specific, so go to the list. */
export function switchTargetPath(pathname: string): string {
  return pathname.startsWith('/contract/') ? '/explorer' : pathname;
}
