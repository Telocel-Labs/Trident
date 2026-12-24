import { defineMiddleware } from 'astro:middleware';
import { NETWORK_COOKIE, parseNetwork } from './lib/network';

/** Remember an explicit `?network=` choice so header links and later visits keep it. */
export const onRequest = defineMiddleware(async (context, next) => {
  const chosen = parseNetwork(context.url.searchParams.get('network'));
  if (chosen && context.cookies.get(NETWORK_COOKIE)?.value !== chosen) {
    context.cookies.set(NETWORK_COOKIE, chosen, {
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
      sameSite: 'lax',
    });
  }
  return next();
});
