import type { PanelAction, PanelState } from './state-panel';

/**
 * The explorer's error and empty states: which one applies, and all the copy
 * for it. Pages render the result with components/StatePanel.astro.
 */

export enum ErrorType {
  // Bad links and lookups that found nothing
  INVALID_CONTRACT = 'invalid_contract',
  INVALID_EVENT_ID = 'invalid_event_id',
  NOT_FOUND = 'not_found',
  EVENT_NOT_FOUND = 'event_not_found',
  TX_LOOKUP_UNAVAILABLE = 'tx_lookup_unavailable',

  // Empty lists
  NO_DATA = 'no_data',
  EMPTY_RESULT = 'empty_result',
  INDEXER_BEHIND = 'indexer_behind',

  // Upstream API failures
  API_ERROR = 'api_error',
  UNREACHABLE = 'unreachable',
  TIMEOUT = 'timeout',
  RATE_LIMITED = 'rate_limited',
  NOT_CONFIGURED = 'not_configured',

  UNKNOWN = 'unknown',
}

export interface ErrorState {
  type: ErrorType;
  state: PanelState;
  title: string;
  message: string;
  details?: string;
  actions: PanelAction[];
}

export interface ErrorContext {
  address?: string;
  /** Upstream HTTP status, shown for generic API errors. */
  statusCode?: number;
  /** Description of the active filters, and the URL that clears them. */
  filter?: string;
  clearUrl?: string;
  lastIndexedLedger?: number | null;
  currentLedger?: number | null;
  /** The contract's event list, offered as a way back from an event page. */
  eventsUrl?: string;
  searchUrl?: string;
  /** The transaction on Stellar Expert, for searches by transaction hash. */
  txUrl?: string;
}

/** Copy for the short inline messages that are not a full panel. */
export const INLINE_COPY = {
  tickerEmpty: (network: string) =>
    `No recent events on the Stellar ${network} network right now. Check back shortly.`,
  tickerUnavailable: 'The recent-events feed is unavailable right now.',
  tickerOffline: 'Could not load recent events. Check your connection.',
  loadMoreFailed: "Couldn't load more events",
  loadMoreRateLimited: (seconds?: number) =>
    `You're going too fast; try again in ${seconds === undefined ? 'a moment' : `${seconds} seconds`}`,
  streamRestored:
    'Live feed restored — showing the latest events, including anything that arrived while you were disconnected.',
  streamGap:
    'The live feed could not resume from exactly where it stopped, so refresh to make sure nothing is missing.',
};

function indexerProgress({ lastIndexedLedger, currentLedger }: ErrorContext): string | undefined {
  const parts: string[] = [];
  if (lastIndexedLedger != null) parts.push(`Last indexed: ${lastIndexedLedger}`);
  if (currentLedger != null) parts.push(`Current ledger: ${currentLedger}`);
  if (lastIndexedLedger != null && currentLedger != null && currentLedger > lastIndexedLedger) {
    const diff = currentLedger - lastIndexedLedger;
    const minutes = Math.round((diff * 5) / 60);
    parts.push(
      minutes > 0
        ? `about ${minutes} min${minutes === 1 ? '' : 's'} behind`
        : `${diff} ledger${diff === 1 ? '' : 's'} behind`,
    );
  }
  return parts.length > 0 ? `${parts.join('. ')}.` : undefined;
}

export function getErrorState(type: ErrorType, ctx: ErrorContext = {}): ErrorState {
  // An empty href is the current URL, so this reloads the page without JS.
  const retry: PanelAction = { label: 'Try again', href: '' };
  const back: PanelAction[] = [
    ...(ctx.eventsUrl ? [{ label: 'Back to events', href: ctx.eventsUrl }] : []),
    { label: 'Back to search', href: ctx.searchUrl ?? '/explorer' },
  ];

  const panel = (
    state: PanelState,
    title: string,
    message: string,
    actions: PanelAction[],
    details?: string,
  ): ErrorState => ({
    type,
    state,
    title,
    message,
    details,
    // The first action is the one most likely to help.
    actions: actions.map((action, i) => ({ ...action, variant: i === 0 ? 'primary' : 'ghost' })),
  });

  switch (type) {
    case ErrorType.INVALID_CONTRACT:
      return panel(
        'invalid_contract',
        "That doesn't look like a Stellar contract address",
        'A Soroban contract address is a 56-character string starting with C (for example C…) and ends in a valid checksum. Double-check for typos, copy the full address, and search again.',
        // There is no event list to go back to at an invalid address.
        back.slice(-1),
      );

    case ErrorType.INVALID_EVENT_ID:
      return panel(
        'not_found',
        'That does not look like an event ID',
        'Event IDs look like 58d2bb36-… — a string of hex digits and dashes. The ID in this link does not match, so this event could not be loaded.',
        back,
      );

    case ErrorType.NOT_FOUND:
      return panel(
        'not_found',
        'Contract not found',
        'No contract exists at this address on the selected network.',
        back,
        ctx.address && `Address: ${ctx.address}`,
      );

    case ErrorType.EVENT_NOT_FOUND:
      return panel(
        'not_found',
        'This event is not in the index',
        ctx.eventsUrl
          ? "Trident could not find this event. It may have been indexed after this ID was collected, or it has rotated out of the index's retention window. Go back to the contract and check its recent events."
          : "Trident could not find this event. It may be on the other network, or it has rotated out of the index's retention window.",
        back,
      );

    case ErrorType.TX_LOOKUP_UNAVAILABLE:
      return panel(
        'info',
        'Transaction lookup is not available yet',
        'Trident cannot list events by transaction yet. View this transaction on Stellar Expert, then search the contract address shown there to see its events.',
        [
          ...(ctx.txUrl
            ? [{ label: 'Open on Stellar Expert', href: ctx.txUrl, external: true }]
            : []),
          ...back,
        ],
      );

    case ErrorType.NO_DATA:
      return panel(
        'no_events',
        'No events yet',
        'Trident has not recorded any events for this contract yet. If it was just deployed, its events will appear here once it emits one.',
        [retry, ...back],
      );

    case ErrorType.EMPTY_RESULT:
      return panel(
        'no_events',
        'No matching events',
        `No events match your filter criteria${ctx.filter ? ` (${ctx.filter})` : ''}.`,
        [{ label: 'Clear filters', href: ctx.clearUrl ?? '?' }, ...back],
        'Try clearing filters or using a different search.',
      );

    case ErrorType.INDEXER_BEHIND:
      return panel(
        'not_indexed',
        'Indexer is catching up',
        'The indexer is currently behind. Results may be incomplete or delayed.',
        [retry, ...back],
        indexerProgress(ctx),
      );

    case ErrorType.API_ERROR:
      return panel(
        'api_unreachable',
        'The indexer is unavailable right now',
        'The Trident indexer returned an error. This is usually temporary, so try again in a moment.',
        [retry, ...back],
        ctx.statusCode ? `HTTP ${ctx.statusCode}` : undefined,
      );

    case ErrorType.UNREACHABLE:
      return panel(
        'api_unreachable',
        'Could not reach the indexer',
        'The explorer could not reach the Trident indexer. This is usually temporary, so try again in a moment.',
        [retry, ...back],
      );

    case ErrorType.TIMEOUT:
      return panel(
        'api_unreachable',
        'Request timed out',
        'The Trident indexer took too long to answer. It may be under high load, so try again in a moment.',
        [retry, ...back],
      );

    case ErrorType.RATE_LIMITED:
      return panel(
        'api_unreachable',
        'Rate limit reached',
        'You are browsing faster than the explorer allows. This resets on its own in a moment.',
        [
          retry,
          { label: 'Get an API key', href: 'https://app.trident.dev/signup', external: true },
          ...back,
        ],
        'Free tier: 60 req/min. Get an API key for higher limits.',
      );

    case ErrorType.NOT_CONFIGURED:
      return panel(
        'api_unreachable',
        'Explorer is not configured',
        'The explorer data key is missing or invalid. This is a configuration problem on our side, not your connection.',
        [retry, ...back],
      );

    case ErrorType.UNKNOWN:
      return panel(
        'api_unreachable',
        'Something went wrong',
        'An unexpected error occurred. Please try again.',
        [retry, ...back],
      );
  }
}

/**
 * What a failed Trident API call means here: the state to show and the HTTP
 * status the page answers with. `upstreamStatus` is the API's status (0 when
 * the API could not be reached); undefined means a failure that did not come
 * from the API. `resource` is what the page was looking up.
 */
export function classifyUpstream(
  upstreamStatus: number | undefined,
  resource: 'contract' | 'event' = 'contract',
): { type: ErrorType; pageStatus: number } {
  const event = resource === 'event';
  switch (upstreamStatus) {
    case undefined:
      return { type: ErrorType.UNKNOWN, pageStatus: 502 };
    case 0:
      return { type: ErrorType.UNREACHABLE, pageStatus: 502 };
    case 400:
      return { type: event ? ErrorType.INVALID_EVENT_ID : ErrorType.API_ERROR, pageStatus: 400 };
    case 401:
    case 403:
      // The explorer's own API key is missing or wrong.
      return { type: ErrorType.NOT_CONFIGURED, pageStatus: 500 };
    case 404:
      return { type: event ? ErrorType.EVENT_NOT_FOUND : ErrorType.NOT_FOUND, pageStatus: 404 };
    case 429:
      return { type: ErrorType.RATE_LIMITED, pageStatus: 429 };
    case 503:
      return { type: ErrorType.API_ERROR, pageStatus: 503 };
    case 504:
      return { type: ErrorType.TIMEOUT, pageStatus: 502 };
    default:
      return { type: ErrorType.API_ERROR, pageStatus: 502 };
  }
}

/**
 * Mark an SSR response as an error: set its status, keep it out of caches,
 * and pass on Retry-After for rate limits.
 */
export function setErrorResponse(
  response: { status?: number; readonly headers: Headers },
  status: number,
  retryAfter?: string,
): void {
  response.status = status;
  response.headers.set('Cache-Control', 'no-store');
  if (status === 429 && retryAfter) response.headers.set('Retry-After', retryAfter);
}
