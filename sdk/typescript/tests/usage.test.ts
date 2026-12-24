import { afterEach, describe, expect, it, vi } from "vitest";
import { TridentApiError, TridentClient } from "../src/index.js";

const BASE_URL = "http://localhost:3000";
const API_KEY = "test-key";

function headersFrom(map: Record<string, string>): Headers {
  return new Headers(map);
}

function mockFetchWithHeaders(
  body: unknown,
  status: number,
  headerMap: Record<string, string> = {},
) {
  const ok = status >= 200 && status < 300;
  return vi.fn().mockResolvedValue({
    ok,
    status,
    headers: headersFrom(headerMap),
    json: () => Promise.resolve(body),
    text: () =>
      Promise.resolve(ok ? JSON.stringify(body) : JSON.stringify({ error: body })),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getUsage", () => {
  const mockUsage = {
    api_key_id: "11111111-1111-1111-1111-111111111111",
    from: "2024-01-01T00:00:00Z",
    to: "2024-01-31T00:00:00Z",
    total_requests: 100,
    total_errors: 2,
    days: [],
  };

  it("calls /v1/usage with no query params by default", async () => {
    const client = new TridentClient({ apiUrl: BASE_URL, apiKey: API_KEY, network: "testnet" });
    vi.stubGlobal("fetch", mockFetchWithHeaders(mockUsage, 200));

    const result = await client.getUsage();

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/v1/usage`);
    expect(result).toEqual(mockUsage);
  });

  it("includes from/to query params when given", async () => {
    const client = new TridentClient({ apiUrl: BASE_URL, apiKey: API_KEY, network: "testnet" });
    vi.stubGlobal("fetch", mockFetchWithHeaders(mockUsage, 200));

    await client.getUsage({ from: "2024-01-01T00:00:00Z", to: "2024-01-31T00:00:00Z" });

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain("from=2024-01-01");
    expect(url).toContain("to=2024-01-31");
  });

  it("surfaces 501 for a legacy (non-DB-backed) key", async () => {
    const client = new TridentClient({ apiUrl: BASE_URL, apiKey: API_KEY, network: "testnet" });
    vi.stubGlobal(
      "fetch",
      mockFetchWithHeaders({ code: "INTERNAL", message: "key is not DB-backed" }, 501),
    );

    await expect(client.getUsage()).rejects.toMatchObject({ status: 501 });
  });
});

describe("rate limit header capture", () => {
  it("populates lastRateLimit after a successful response", async () => {
    const client = new TridentClient({ apiUrl: BASE_URL, apiKey: API_KEY, network: "testnet" });
    expect(client.lastRateLimit).toBeNull();

    vi.stubGlobal(
      "fetch",
      mockFetchWithHeaders(
        { events: [], next_cursor: null, has_more: false },
        200,
        { "X-RateLimit-Limit": "100", "X-RateLimit-Remaining": "42", "X-RateLimit-Reset": "1700000000" },
      ),
    );

    await client.queryEvents({});
    expect(client.lastRateLimit).toEqual({ limit: 100, remaining: 42, reset: 1700000000 });
  });

  it("attaches rateLimit to TridentApiError on a 429", async () => {
    const client = new TridentClient({ apiUrl: BASE_URL, apiKey: API_KEY, network: "testnet", retry: false });
    vi.stubGlobal(
      "fetch",
      mockFetchWithHeaders(
        { code: "RATE_LIMITED", message: "too many requests" },
        429,
        { "X-RateLimit-Limit": "100", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1700000000" },
      ),
    );

    try {
      await client.queryEvents({});
      throw new Error("expected queryEvents to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(TridentApiError);
      expect((err as TridentApiError).rateLimit).toEqual({
        limit: 100,
        remaining: 0,
        reset: 1700000000,
      });
    }
  });

  it("calls onRateLimit once remaining drops to or below the threshold", async () => {
    const onRateLimit = vi.fn();
    const client = new TridentClient({
      apiUrl: BASE_URL,
      apiKey: API_KEY,
      network: "testnet",
      onRateLimit,
      rateLimitWarnThreshold: 10,
    });
    vi.stubGlobal(
      "fetch",
      mockFetchWithHeaders(
        { events: [], next_cursor: null, has_more: false },
        200,
        { "X-RateLimit-Limit": "100", "X-RateLimit-Remaining": "5", "X-RateLimit-Reset": "1700000000" },
      ),
    );

    await client.queryEvents({});
    expect(onRateLimit).toHaveBeenCalledWith({ limit: 100, remaining: 5, reset: 1700000000 }, 10);
  });

  it("does not call onRateLimit while remaining is above the threshold", async () => {
    const onRateLimit = vi.fn();
    const client = new TridentClient({
      apiUrl: BASE_URL,
      apiKey: API_KEY,
      network: "testnet",
      onRateLimit,
      rateLimitWarnThreshold: 10,
    });
    vi.stubGlobal(
      "fetch",
      mockFetchWithHeaders(
        { events: [], next_cursor: null, has_more: false },
        200,
        { "X-RateLimit-Limit": "100", "X-RateLimit-Remaining": "50", "X-RateLimit-Reset": "1700000000" },
      ),
    );

    await client.queryEvents({});
    expect(onRateLimit).not.toHaveBeenCalled();
  });

  it("leaves lastRateLimit untouched when a response carries no rate-limit headers", async () => {
    const client = new TridentClient({ apiUrl: BASE_URL, apiKey: API_KEY, network: "testnet" });
    vi.stubGlobal("fetch", mockFetchWithHeaders({ events: [], next_cursor: null, has_more: false }, 200));

    await client.queryEvents({});
    expect(client.lastRateLimit).toBeNull();
  });
});
