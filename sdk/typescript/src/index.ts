import { z } from "zod";
import { parseApiError, TridentApiError, TridentError } from "./errors.js";
import { redactKey, resolveApiKey, resolveApiUrl } from "./config.js";
import { createSubscription } from "./subscription.js";
import { iterEvents as iterEventsImpl } from "./iterator.js";
import type { IterEventsOptions } from "./iterator.js";
import {
  computeBackoffMs,
  isRetryableStatus,
  parseRetryAfterMs,
  resolveRetryConfig,
  sleep,
} from "./retry.js";
import type { RetryConfig } from "./retry.js";
import type { components } from "./api-types.gen.js";

export { TridentError, TridentApiError } from "./errors.js";
export type { TridentErrorCode } from "./errors.js";
export { ENV_API_KEY, ENV_BASE_URL, redactKey } from "./config.js";
export { iterEvents, DEFAULT_MAX_PAGES } from "./iterator.js";
export type { IterEventsOptions, QueryEventsFn } from "./iterator.js";
export type { components, operations, paths } from "./api-types.gen.js";
export { DEFAULT_RETRY_CONFIG } from "./retry.js";
export type { RetryConfig } from "./retry.js";
export {
  computeSignature,
  DEFAULT_TOLERANCE_SECONDS,
  verifySignature,
  WebhookVerificationError,
} from "./webhook.js";
export { scv } from "./scv.js";
export type { LargeIntInput } from "./scv.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export type Network = "mainnet" | "testnet" | "futurenet";
export type TransportType = "rest" | "graphql";

/**
 * Default per-attempt REST timeout. Without one, a stalled server holds the
 * caller open indefinitely: `fetch` has no built-in timeout, and the retry
 * layer only reacts to a settled rejection, so a hung socket is never retried.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Resolves the effective per-attempt timeout: an explicit per-call value wins,
 * then the client-level value, then {@link DEFAULT_TIMEOUT_MS}. `false` at
 * either level disables the timeout. Non-finite or non-positive values are
 * rejected rather than silently producing an immediate abort.
 */
function resolveTimeoutMs(
  override: number | false | undefined,
  clientValue: number | false | undefined,
): number | false {
  const chosen = override ?? clientValue ?? DEFAULT_TIMEOUT_MS;
  if (chosen === false) return false;
  if (!Number.isFinite(chosen) || chosen <= 0) {
    throw new TridentError("INTERNAL", `timeoutMs must be a positive number or false, got ${chosen}`);
  }
  return chosen;
}

export interface TridentClientConfig {
  /** Falls back to the TRIDENT_BASE_URL environment variable when omitted. */
  apiUrl?: string;
  /** Falls back to the TRIDENT_API_KEY environment variable when omitted. */
  apiKey?: string;
  network: Network;
  webSocketImpl?: any;
  transport?: TransportType;
  /**
   * Retry policy applied to idempotent (GET) REST requests. Honours
   * `Retry-After` on 429/503 responses, falling back to exponential backoff
   * with jitter otherwise. Pass `false` to disable retries for this client.
   * Defaults to {@link DEFAULT_RETRY_CONFIG}.
   */
  retry?: RetryConfig | false;
  /**
   * Per-attempt timeout in milliseconds for REST requests. Each retry attempt
   * gets a fresh budget, so this bounds how long any single request can hang
   * rather than the retry sequence as a whole. Pass `false` to wait
   * indefinitely. Defaults to {@link DEFAULT_TIMEOUT_MS}.
   */
  timeoutMs?: number | false;
  /**
   * Called after every REST response that carries `X-RateLimit-*` headers,
   * whenever `remaining` is at or below `threshold` (issue #1020). Fires on
   * both success and 429 responses — this is a proactive low-quota signal,
   * not an error handler. Defaults to no threshold (never called).
   */
  onRateLimit?: (info: RateLimitInfo, threshold: number) => void;
  /** Remaining-requests threshold for {@link onRateLimit}. Defaults to 0 (never fires) when `onRateLimit` is set without one — pass an explicit value to actually get proactive warnings. */
  rateLimitWarnThreshold?: number;
}

/**
 * The last seen `X-RateLimit-*` values from a REST response (issue #1020).
 * `reset` is a Unix timestamp (seconds), matching the header's wire format.
 */
export interface RateLimitInfo {
  limit: number;
  remaining: number;
  reset: number;
}

function parseRateLimitHeaders(headers: Headers): RateLimitInfo | null {
  const limit = headers.get("x-ratelimit-limit");
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = headers.get("x-ratelimit-reset");
  if (limit === null || remaining === null || reset === null) return null;
  const parsed = { limit: Number(limit), remaining: Number(remaining), reset: Number(reset) };
  if (!Number.isFinite(parsed.limit) || !Number.isFinite(parsed.remaining) || !Number.isFinite(parsed.reset)) {
    return null;
  }
  return parsed;
}

/** Per-call options accepted by {@link TridentClient.queryEvents} and {@link TridentClient.getEventById}. */
export interface RequestOptions {
  /** Overrides the client-level `retry` config for this call only. */
  retry?: RetryConfig | false;
  /** Overrides the client-level `timeoutMs` for this call only. */
  timeoutMs?: number | false;
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

// Issue #1019: same rule services/api/validation/validators.go#ValidateContractID
// enforces server-side (regexp.MustCompile(`^C[A-Z2-7]{55}$`)) — kept in sync
// manually, since there's no generated-model equivalent for a strkey pattern.
const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;

/** Throws `TridentError` with code `INVALID_ARGUMENT` for a malformed contract id. */
function validateContractId(contractId: string): void {
  if (!CONTRACT_ID_RE.test(contractId)) {
    throw new TridentError(
      "INVALID_ARGUMENT",
      `contractId must be a valid Stellar contract address (C… strkey, 56 characters), got ${JSON.stringify(contractId)}`,
    );
  }
}

// Passthrough schemas: the response shapes are already fully typed by the
// generated OpenAPI models (api-types.gen.ts), so these only give fetchJSON
// something to call .parse() on — they intentionally re-declare no fields,
// per issue #1019's "no hand-written duplicates" requirement.
function passthroughSchema<T>(): z.ZodType<T> {
  return z.custom<T>(() => true);
}

type UsageResponse = components["schemas"]["UsageResponse"];
type ContractCallResponse = components["schemas"]["ContractCallResponse"];

// Issue #1021: callContract's 32-arg cap mirrors
// services/api/handlers/contract_call.go's contractCallMaxArgs exactly —
// the server enforces the same limit, so this just fails fast client-side.
const CONTRACT_CALL_MAX_ARGS = 32;

export interface GetUsageParams {
  /** Window start (RFC 3339); defaults to 30 days before `to`. */
  from?: string;
  /** Window end (RFC 3339); defaults to now. */
  to?: string;
}

type ContractSpecResponse = components["schemas"]["ContractSpecResponse"];
type TokenMetadataResponse = components["schemas"]["TokenMetadataResponse"];
type ContractStorageResponse = components["schemas"]["ContractStorageResponse"];
type ContractStorageHistoryResponse = components["schemas"]["ContractStorageHistoryResponse"];
type ContractEventSchemaResponse = components["schemas"]["ContractEventSchemaResponse"];

export interface GetContractStorageHistoryParams {
  /** Storage key to fetch history for, as returned by the storage/spec endpoints. */
  key: string;
  limit?: number;
  /** Opaque pagination cursor from a previous response's next_cursor. */
  cursor?: string;
}

export const EventTypeSchema = z.enum(["contract", "system", "diagnostic"]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const SorobanEventSchema = z.object({
  id: z.string(),
  contractId: z.string(),
  ledgerSequence: z.number().int().nonnegative(),
  ledgerTimestamp: z.string(),
  transactionHash: z.string(),
  eventIndex: z.number().int().nonnegative(),
  eventType: EventTypeSchema,
  topics: z.array(z.string()),
  data: z.unknown(),
  createdAt: z.string(),
});
export type SorobanEvent = z.infer<typeof SorobanEventSchema>;

// ---------------------------------------------------------------------------
// Query parameter types
// ---------------------------------------------------------------------------

export interface QueryEventsParams {
  contractId?: string;
  topic0?: string;
  topic1?: string;
  topic2?: string;
  topic3?: string;
  /** Transaction hash (64 hex characters). */
  txHash?: string;
  ledgerFrom?: number;
  ledgerTo?: number;
  after?: string;
  limit?: number;
  eventType?: "contract" | "system" | "diagnostic";
  /**
   * `"asc"` (oldest first, the default) or `"desc"` (newest first). A cursor is
   * only valid with the order that produced it.
   */
  order?: "asc" | "desc";
}

export interface GetEventByIdParams {
  id: string;
}

export interface SubscribeToContractParams {
  contractId: string;
  topic0?: string;
  onEvent: (event: SorobanEvent) => void;
  onError?: (error: Error) => void;
}

export interface Subscription {
  unsubscribe: () => void;
}

export interface PaginatedEvents {
  events: SorobanEvent[];
  cursor: string | null;
  hasMore: boolean;
}

// ---------------------------------------------------------------------------
// Internal API response schemas (snake_case, as returned by the Go API)
// ---------------------------------------------------------------------------

const ApiEventSchema = z.object({
  id: z.string(),
  contract_id: z.string(),
  ledger_sequence: z.number().int().nonnegative(),
  ledger_timestamp: z.string(),
  transaction_hash: z.string(),
  event_index: z.number().int().nonnegative(),
  event_type: z.string(),
  topics: z.array(z.string()),
  data: z.string(),
  created_at: z.string(),
});

const ApiListEventsResponseSchema = z.object({
  events: z.array(ApiEventSchema),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
});

function apiEventToSorobanEvent(
  e: z.infer<typeof ApiEventSchema>,
): SorobanEvent {
  return SorobanEventSchema.parse({
    id: e.id,
    contractId: e.contract_id,
    ledgerSequence: e.ledger_sequence,
    ledgerTimestamp: e.ledger_timestamp,
    transactionHash: e.transaction_hash,
    eventIndex: e.event_index,
    eventType: e.event_type,
    topics: e.topics,
    data: (() => {
      try {
        return JSON.parse(e.data);
      } catch {
        return e.data;
      }
    })(),
    createdAt: e.created_at,
  });
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class TridentClient {
  private readonly config: TridentClientConfig;
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly transport: "rest" | "graphql";
  private graphqlTransport?: any; // Lazy-loaded GraphQL transport

  /**
   * The last seen `X-RateLimit-*` values from any REST response (issue
   * #1020), or `null` before the first response. Not browser-readable
   * until #951 ships `Access-Control-Expose-Headers` — see the SDK README.
   */
  lastRateLimit: RateLimitInfo | null = null;

  constructor(config: TridentClientConfig) {
    this.config = config;
    this.apiUrl = resolveApiUrl(config.apiUrl);
    this.apiKey = resolveApiKey(config.apiKey);
    this.transport = config.transport ?? "rest";
  }

  /** Redacted string representation — never includes the raw API key. */
  toString(): string {
    return `TridentClient(apiUrl=${this.apiUrl}, apiKey=${redactKey(this.apiKey)})`;
  }

  /** Ensures Node's `console.log`/`util.inspect` also redact the API key. */
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  private get headers(): Record<string, string> {
    return {
      "X-API-Key": this.apiKey,
      "Content-Type": "application/json",
    };
  }

  private async fetchJSON<T>(
    url: string,
    schema: z.ZodType<T>,
    retryOverride?: RetryConfig | false,
    timeoutOverride?: number | false,
  ): Promise<T> {
    const retryCfg = resolveRetryConfig(retryOverride, this.config.retry);
    const maxAttempts = retryCfg ? retryCfg.maxAttempts : 1;
    const timeoutMs = resolveTimeoutMs(timeoutOverride, this.config.timeoutMs);
    let totalWaitedMs = 0;

    for (let attempt = 1; ; attempt++) {
      let res: Response;
      // A fresh controller per attempt: an aborted signal stays aborted, so
      // reusing one would make every retry fail instantly.
      const controller = timeoutMs === false ? undefined : new AbortController();
      const timer =
        controller === undefined
          ? undefined
          : setTimeout(() => controller.abort(), timeoutMs as number);
      try {
        res = await fetch(url, { headers: this.headers, signal: controller?.signal });
      } catch (cause) {
        const timedOut = controller?.signal.aborted === true;
        if (retryCfg && attempt < maxAttempts) {
          const waitMs = computeBackoffMs(attempt, retryCfg);
          if (totalWaitedMs + waitMs <= retryCfg.maxTotalWaitMs) {
            totalWaitedMs += waitMs;
            await sleep(waitMs);
            continue;
          }
        }
        const err = timedOut
          ? new TridentError(
              "TIMEOUT",
              `Request timed out after ${timeoutMs}ms${attempt > 1 ? ` on each of ${attempt} attempts` : ""}`,
              cause,
            )
          : new TridentError(
              attempt > 1 ? "RETRY_EXHAUSTED" : "INTERNAL",
              attempt > 1
                ? `Network request failed after ${attempt} attempts`
                : "Network request failed",
              cause,
            );
        err.attempts = attempt;
        throw err;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      // Capture X-RateLimit-* on every response, success or error (issue
      // #1020) — res.headers is always present on a real fetch Response;
      // only the test suite's hand-rolled mock objects may omit it.
      const rateLimit =
        typeof res.headers?.get === "function" ? parseRateLimitHeaders(res.headers) : null;
      if (rateLimit) {
        this.lastRateLimit = rateLimit;
        const threshold = this.config.rateLimitWarnThreshold ?? 0;
        if (this.config.onRateLimit && rateLimit.remaining <= threshold) {
          this.config.onRateLimit(rateLimit, threshold);
        }
      }

      if (!res.ok) {
        if (retryCfg && isRetryableStatus(res.status) && attempt < maxAttempts) {
          const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after"));
          const waitMs = retryAfterMs ?? computeBackoffMs(attempt, retryCfg);
          if (totalWaitedMs + waitMs <= retryCfg.maxTotalWaitMs) {
            totalWaitedMs += waitMs;
            await sleep(waitMs);
            continue;
          }
        }
        const body = await res.text().catch(() => "");
        const apiError = parseApiError(res.status, body);
        apiError.attempts = attempt;
        if (rateLimit) apiError.rateLimit = rateLimit;
        throw apiError;
      }

      const json: unknown = await res.json().catch((cause: unknown) => {
        throw new TridentError("INTERNAL", "Failed to parse response JSON", cause);
      });

      return schema.parse(json);
    }
  }

  /**
   * POST helper for the one write-shaped-but-read-only REST call this SDK
   * makes (callContract's simulateTransaction proxy). No retry loop:
   * simulation isn't necessarily idempotent-safe to blindly retry on every
   * transient failure the way a GET is, so a caller that wants retries
   * wraps the call itself.
   */
  private async postJSON<T>(
    url: string,
    body: unknown,
    schema: z.ZodType<T>,
    timeoutOverride?: number | false,
  ): Promise<T> {
    const timeoutMs = resolveTimeoutMs(timeoutOverride, this.config.timeoutMs);
    const controller = timeoutMs === false ? undefined : new AbortController();
    const timer =
      controller === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs as number);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(body),
        signal: controller?.signal,
      });
    } catch (cause) {
      const timedOut = controller?.signal.aborted === true;
      throw timedOut
        ? new TridentError("TIMEOUT", `Request timed out after ${timeoutMs}ms`, cause)
        : new TridentError("INTERNAL", "Network request failed", cause);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const rateLimit =
      typeof res.headers?.get === "function" ? parseRateLimitHeaders(res.headers) : null;
    if (rateLimit) {
      this.lastRateLimit = rateLimit;
      const threshold = this.config.rateLimitWarnThreshold ?? 0;
      if (this.config.onRateLimit && rateLimit.remaining <= threshold) {
        this.config.onRateLimit(rateLimit, threshold);
      }
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const apiError = parseApiError(res.status, text);
      if (rateLimit) apiError.rateLimit = rateLimit;
      throw apiError;
    }

    const json: unknown = await res.json().catch((cause: unknown) => {
      throw new TridentError("INTERNAL", "Failed to parse response JSON", cause);
    });
    return schema.parse(json);
  }

  private async getGraphQLTransport() {
    if (this.graphqlTransport) {
      return this.graphqlTransport;
    }
    // Lazy load GraphQL transport only when needed
    const { GraphQLTransport } = await import("./transports/graphql.js");
    this.graphqlTransport = new GraphQLTransport(this.apiUrl, this.apiKey);
    return this.graphqlTransport;
  }

  /**
   * Query historical Soroban events with optional filtering.
   *
   * Results are cursor-paginated — pass the returned `cursor` as `after` on
   * the next call to fetch the next page.
   */
  async queryEvents(
    params: QueryEventsParams,
    options?: RequestOptions,
  ): Promise<PaginatedEvents> {
    if (this.transport === "graphql") {
      const transport = await this.getGraphQLTransport();
      return transport.queryEvents(
        params.contractId,
        params.topic0,
        params.topic1,
        params.ledgerFrom,
        params.ledgerTo,
        params.limit,
        params.after,
        params.eventType,
        params.topic2,
        params.topic3,
        params.txHash,
        params.order,
      );
    }

    // REST transport (default)
    const qs = new URLSearchParams();
    if (params.contractId) qs.set("contractId", params.contractId);
    if (params.topic0) qs.set("topic0", params.topic0);
    if (params.topic1) qs.set("topic1", params.topic1);
    if (params.topic2) qs.set("topic2", params.topic2);
    if (params.topic3) qs.set("topic3", params.topic3);
    if (params.txHash) qs.set("txHash", params.txHash);
    if (params.order) qs.set("order", params.order);
    if (params.ledgerFrom !== undefined)
      qs.set("ledgerFrom", String(params.ledgerFrom));
    if (params.ledgerTo !== undefined)
      qs.set("ledgerTo", String(params.ledgerTo));
    if (params.after) qs.set("cursor", params.after);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.eventType) qs.set("event_type", params.eventType);

    const url = `${this.config.apiUrl}/v1/events?${qs.toString()}`;
    const resp = await this.fetchJSON(
      url,
      ApiListEventsResponseSchema,
      options?.retry,
      options?.timeoutMs,
    );

    return {
      events: resp.events.map(apiEventToSorobanEvent),
      cursor: resp.next_cursor,
      hasMore: resp.has_more,
    };
  }

  /**
   * Auto-paginating async iterator over {@link queryEvents}.
   *
   * Yields every matching event across every page, following the server's
   * cursor automatically until there are no more results — so callers can just
   * write `for await (const event of client.iterEvents(params))` instead of
   * hand-rolling a `hasMore`/`cursor` loop.
   *
   * Stops when the server reports `has_more === false`. Fetches at most
   * `options.maxPages` pages (default 100); if that limit is reached while more
   * results remain, throws `TridentError` with code `ITERATION_LIMIT`. Any
   * `TridentError` from an underlying page request propagates transparently.
   */
  iterEvents(
    params: QueryEventsParams,
    options?: IterEventsOptions,
  ): AsyncIterable<SorobanEvent> {
    return iterEventsImpl(
      (p: QueryEventsParams) => this.queryEvents(p),
      params,
      options,
    );
  }

  /**
   * Fetch a single event by its UUID.
   *
   * Throws `TridentError` with code `NOT_FOUND` if no event exists.
   */
  async getEventById(
    params: GetEventByIdParams,
    options?: RequestOptions,
  ): Promise<SorobanEvent> {
    if (this.transport === "graphql") {
      const transport = await this.getGraphQLTransport();
      return transport.getEventById(params.id);
    }

    // REST transport (default)
    const url = `${this.config.apiUrl}/v1/events/${encodeURIComponent(params.id)}`;
    const apiEvent = await this.fetchJSON(url, ApiEventSchema, options?.retry, options?.timeoutMs);
    return apiEventToSorobanEvent(apiEvent);
  }

  /**
   * Fetch the authenticated key's own usage rollup for an optional
   * `[from, to)` window (issue #1020); defaults to the last 30 days.
   * Requires a DB-backed API key — a legacy env-hash key gets
   * `TridentApiError` with status 501.
   */
  async getUsage(
    params?: GetUsageParams,
    options?: RequestOptions,
  ): Promise<UsageResponse> {
    const qs = new URLSearchParams();
    if (params?.from) qs.set("from", params.from);
    if (params?.to) qs.set("to", params.to);
    const query = qs.toString();
    const url = `${this.apiUrl}/v1/usage${query ? `?${query}` : ""}`;
    return this.fetchJSON(url, passthroughSchema<UsageResponse>(), options?.retry, options?.timeoutMs);
  }

  /**
   * Invoke a contract function read-only, via Soroban RPC's
   * simulateTransaction (issue #1021) — never submits to the network.
   *
   * `args` are base64-encoded XDR ScVal strings; build them with the `scv`
   * helpers (`scv.u32`, `scv.address`, …), which each return a `Promise<string>`
   * since they lazily load the optional `@stellar/stellar-sdk` peer
   * dependency — `await Promise.all(args.map(...))` before calling this.
   *
   * `success: false` in the response (still HTTP 200) means the simulation
   * itself reported a failure (e.g. a contract trap) — it is returned as
   * data, not thrown, so callers can inspect `result.error` without a
   * try/catch; only an HTTP-level failure (4xx/5xx) throws `TridentApiError`.
   */
  async callContract(
    contractId: string,
    fn: string,
    args: string[] = [],
    options?: RequestOptions,
  ): Promise<ContractCallResponse> {
    validateContractId(contractId);
    const trimmedFn = fn.trim();
    if (trimmedFn === "") {
      throw new TridentError("INVALID_ARGUMENT", "fn must be a non-empty function name");
    }
    if (args.length > CONTRACT_CALL_MAX_ARGS) {
      throw new TridentError(
        "INVALID_ARGUMENT",
        `maximum ${CONTRACT_CALL_MAX_ARGS} args per call, got ${args.length}`,
      );
    }
    const url = `${this.apiUrl}/v1/contracts/${encodeURIComponent(contractId)}/call`;
    return this.postJSON(
      url,
      { function: trimmedFn, args },
      passthroughSchema<ContractCallResponse>(),
      options?.timeoutMs,
    );
  }

  /**
   * Fetch a contract's parsed spec and detected standard interfaces.
   *
   * Throws `TridentError` with code `INVALID_ARGUMENT` for a malformed
   * `contractId`, or `TridentApiError` with status 404 if the contract has
   * not been indexed.
   */
  async getContractSpec(
    contractId: string,
    options?: RequestOptions,
  ): Promise<ContractSpecResponse> {
    validateContractId(contractId);
    const url = `${this.apiUrl}/v1/contracts/${encodeURIComponent(contractId)}/spec`;
    return this.fetchJSON(url, passthroughSchema<ContractSpecResponse>(), options?.retry, options?.timeoutMs);
  }

  /**
   * Fetch SEP-41 token metadata for a contract. `is_token` is false (rather
   * than a 404) for a contract that resolved but isn't a token.
   */
  async getTokenMetadata(
    contractId: string,
    options?: RequestOptions,
  ): Promise<TokenMetadataResponse> {
    validateContractId(contractId);
    const url = `${this.apiUrl}/v1/contracts/${encodeURIComponent(contractId)}/metadata`;
    return this.fetchJSON(url, passthroughSchema<TokenMetadataResponse>(), options?.retry, options?.timeoutMs);
  }

  /** Fetch the latest known value per storage key for a contract. */
  async getContractStorage(
    contractId: string,
    options?: RequestOptions,
  ): Promise<ContractStorageResponse> {
    validateContractId(contractId);
    const url = `${this.apiUrl}/v1/contracts/${encodeURIComponent(contractId)}/storage`;
    return this.fetchJSON(url, passthroughSchema<ContractStorageResponse>(), options?.retry, options?.timeoutMs);
  }

  /**
   * Fetch recorded changes for one storage key, oldest first, cursor-paginated.
   * Pass the returned `next_cursor` back as `params.cursor` for the next page.
   */
  async getContractStorageHistory(
    contractId: string,
    params: GetContractStorageHistoryParams,
    options?: RequestOptions,
  ): Promise<ContractStorageHistoryResponse> {
    validateContractId(contractId);
    const qs = new URLSearchParams({ key: params.key });
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);
    const url = `${this.apiUrl}/v1/contracts/${encodeURIComponent(contractId)}/storage/history?${qs.toString()}`;
    return this.fetchJSON(url, passthroughSchema<ContractStorageHistoryResponse>(), options?.retry, options?.timeoutMs);
  }

  /**
   * Auto-paginating async iterator over {@link getContractStorageHistory}.
   * Stops when the server reports `has_more === false`. Fetches at most
   * `options.maxPages` pages (default {@link DEFAULT_MAX_PAGES}); if that
   * limit is reached while more results remain, throws `TridentError` with
   * code `ITERATION_LIMIT`, matching {@link iterEvents}'s contract.
   */
  async *iterContractStorageHistory(
    contractId: string,
    params: GetContractStorageHistoryParams,
    options?: IterEventsOptions,
  ): AsyncIterable<ContractStorageHistoryResponse["values"][number]> {
    const maxPages = options?.maxPages ?? 100;
    let cursor = params.cursor;
    for (let page = 0; ; page++) {
      if (page >= maxPages) {
        throw new TridentError(
          "ITERATION_LIMIT",
          `iterContractStorageHistory exceeded maxPages=${maxPages} while more results remained`,
        );
      }
      const resp = await this.getContractStorageHistory(contractId, { ...params, cursor });
      for (const v of resp.values) yield v;
      if (!resp.has_more || !resp.next_cursor) return;
      cursor = resp.next_cursor;
    }
  }

  /** Fetch the observed event-name/field schema registry for a contract. */
  async getContractEventSchema(
    contractId: string,
    options?: RequestOptions,
  ): Promise<ContractEventSchemaResponse> {
    validateContractId(contractId);
    const url = `${this.apiUrl}/v1/contracts/${encodeURIComponent(contractId)}/events/schema`;
    return this.fetchJSON(url, passthroughSchema<ContractEventSchemaResponse>(), options?.retry, options?.timeoutMs);
  }

  /**
   * Open a real-time WebSocket subscription to events emitted by a contract.
   *
   * For GraphQL transport, requires graphql-ws to be installed.
   * For REST transport, uses native WebSocket.
   */
  subscribeToContract(params: SubscribeToContractParams): Subscription {
    if (params.topic0 !== undefined && params.topic0 === "") {
      throw new TridentApiError(
        400,
        "INVALID_ARGUMENT",
        "topic0 must not be an empty string; omit the field to receive all events",
      );
    }

    if (this.transport === "graphql") {
      // GraphQL subscriptions require graphql-ws
      try {
        // Attempt to import graphql-ws
        require("graphql-ws");
      } catch {
        throw new TridentError(
          "INTERNAL",
          "GraphQL subscriptions require graphql-ws. Install it with: npm install graphql-ws",
        );
      }

      // Use graphql-ws protocol for subscriptions
      // This will be implemented via the graphql-ws client library
      throw new TridentError(
        "INTERNAL",
        "GraphQL subscriptions are not yet fully implemented",
      );
    }

    // REST transport (default) - use native WebSocket
    const wsBase = this.apiUrl
      .replace(/^https:\/\//, "wss://")
      .replace(/^http:\/\//, "ws://");

    const qs = new URLSearchParams({ contractId: params.contractId });
    if (params.topic0) qs.set("topic0", params.topic0);

    const wsUrl = `${wsBase}/ws?${qs.toString()}`;
    return createSubscription(wsUrl, params, this.config.webSocketImpl);
  }
}
