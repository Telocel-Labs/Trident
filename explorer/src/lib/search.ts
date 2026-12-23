import { isValidContractId } from './contracts';

export type QueryKind = 'contract' | 'event' | 'tx' | 'invalid';

export interface ClassifiedQuery {
  kind: QueryKind;
  /**
   * Normalised identifier: upper-case contract id, lower-case dashed event
   * UUID, lower-case 64-char tx hash. For `invalid` it is the trimmed input.
   */
  value: string;
  /** Human-readable reason, only set when `kind` is `invalid`. */
  error?: string;
}

export const SEARCH_PLACEHOLDER = 'Contract address, transaction hash or event ID';

const EVENT_ID_DASHED_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_ID_COMPACT_RE = /^[0-9a-f]{32}$/i;
const TX_HASH_RE = /^[0-9a-f]{64}$/i;

const INVALID_MESSAGE =
  'Enter a contract address (C…, 56 characters), a transaction hash (64 hex characters) or an event ID (UUID).';
const BAD_CONTRACT_MESSAGE =
  'That looks like a contract address, but it is not valid. Check it for typos or a missing character.';

function invalid(value: string, error = INVALID_MESSAGE): ClassifiedQuery {
  return { kind: 'invalid', value, error };
}

/**
 * Work out what a search-box entry refers to. Never throws: anything that is
 * not recognised comes back as `{ kind: 'invalid' }`.
 *
 * Surrounding whitespace and one pair of matching quotes are ignored (common
 * when copying from JSON or a terminal). A `0x` prefix is accepted on tx
 * hashes only.
 */
export function classifyQuery(input: unknown): ClassifiedQuery {
  if (typeof input !== 'string') return invalid('');
  let q = input.trim();
  const quoted = /^(["'`])(.*)\1$/s.exec(q);
  if (quoted) q = quoted[2].trim();
  if (!q) return invalid('', 'Enter a contract address, transaction hash or event ID to search.');

  // Contract ids: 56 chars starting with C/c. Case-insensitive on input.
  if (/^c[a-z2-7]{55}$/i.test(q)) {
    const upper = q.toUpperCase();
    return isValidContractId(upper)
      ? { kind: 'contract', value: upper }
      : invalid(q, BAD_CONTRACT_MESSAGE);
  }

  if (EVENT_ID_DASHED_RE.test(q)) return { kind: 'event', value: q.toLowerCase() };
  if (EVENT_ID_COMPACT_RE.test(q)) {
    const h = q.toLowerCase();
    return {
      kind: 'event',
      value: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`,
    };
  }

  const hex = q.replace(/^0x/i, '');
  if (TX_HASH_RE.test(hex)) return { kind: 'tx', value: hex.toLowerCase() };

  // Starts like a contract id but has the wrong length or characters.
  if (/^c/i.test(q) && /^[a-z0-9]+$/i.test(q) && q.length >= 20) {
    return invalid(q, BAD_CONTRACT_MESSAGE);
  }
  return invalid(q);
}
