import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { describe, expect, it } from 'vitest';
import { ErrorType, getErrorState } from '../lib/errors';
import StatePanel from './StatePanel.astro';

const context = {
  address: 'CABC',
  statusCode: 500,
  filter: 'transfer',
  clearUrl: '/contract/CABC?network=testnet',
  lastIndexedLedger: 1000,
  currentLedger: 1120,
  eventsUrl: '/contract/CABC?network=testnet',
  searchUrl: '/explorer?network=testnet',
  txUrl: 'https://stellar.expert/explorer/testnet/tx/abc',
};

describe('StatePanel', () => {
  it.each(Object.values(ErrorType))('renders %s', async (type) => {
    const container = await AstroContainer.create();
    const html = await container.renderToString(StatePanel, {
      props: { ...getErrorState(type, context) },
    });
    expect(html.replaceAll('><', '>\n<')).toMatchSnapshot();
  });
});
