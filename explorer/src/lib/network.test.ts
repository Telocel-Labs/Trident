import { describe, expect, it } from 'vitest';
import { resolveNetwork, switchTargetPath, withNetwork } from './network';

describe('resolveNetwork', () => {
  it('lets an explicit query value win over the cookie', () => {
    expect(resolveNetwork('testnet', 'mainnet')).toBe('testnet');
    expect(resolveNetwork('mainnet', 'testnet')).toBe('mainnet');
  });

  it('falls back to the cookie, then testnet', () => {
    expect(resolveNetwork(null, 'mainnet')).toBe('mainnet');
    expect(resolveNetwork(undefined, undefined)).toBe('testnet');
    expect(resolveNetwork('bogus', 'bogus')).toBe('testnet');
  });
});

describe('withNetwork', () => {
  it('sets the network and keeps other params', () => {
    expect(withNetwork('/status', 'mainnet')).toBe('/status?network=mainnet');
    expect(withNetwork('/explorer', 'mainnet', new URLSearchParams('q=a&network=testnet'))).toBe(
      '/explorer?q=a&network=mainnet',
    );
  });
});

describe('switchTargetPath', () => {
  it('sends network-specific pages to the explorer list', () => {
    expect(switchTargetPath('/contract/CABC/event/1')).toBe('/explorer');
    expect(switchTargetPath('/status')).toBe('/status');
  });
});
