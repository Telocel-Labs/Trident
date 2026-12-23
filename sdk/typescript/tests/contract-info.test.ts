import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TridentClient, TridentError } from "../src/index.js";

const BASE_URL = "http://localhost:3000";
const API_KEY = "test-key";
const VALID_ID = "C" + "A".repeat(55);
const INVALID_ID = "not-a-contract-id";

const client = new TridentClient({
  apiUrl: BASE_URL,
  apiKey: API_KEY,
  network: "testnet",
});

function mockFetch(body: unknown, status = 200) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function mockApiErrorFetch(status: number, code: string, message: string) {
  const body = JSON.stringify({ error: { code, message } });
  return vi.fn().mockResolvedValue({
    ok: false,
    status,
    text: () => Promise.resolve(body),
    json: () => Promise.resolve({}),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getContractSpec", () => {
  const mockSpec = {
    contract_id: VALID_ID,
    network: "testnet",
    code_hash: "deadbeef",
    has_spec: true,
    contract_type: "token",
    interfaces: ["token"],
    functions: [{ name: "transfer" }],
  };

  it("calls the correct URL and returns the typed response", async () => {
    vi.stubGlobal("fetch", mockFetch(mockSpec));
    const result = await client.getContractSpec(VALID_ID);

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/v1/contracts/${VALID_ID}/spec`);
    expect(result).toEqual(mockSpec);
  });

  it("rejects a malformed contractId before calling fetch", async () => {
    vi.stubGlobal("fetch", mockFetch(mockSpec));
    await expect(client.getContractSpec(INVALID_ID)).rejects.toThrow(TridentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("surfaces a 404 as TridentApiError", async () => {
    vi.stubGlobal("fetch", mockApiErrorFetch(404, "NOT_FOUND", "contract not found"));
    await expect(client.getContractSpec(VALID_ID)).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });
});

describe("getTokenMetadata", () => {
  const mockMeta = {
    contract_id: VALID_ID,
    network: "testnet",
    is_token: true,
    name: "Example",
    symbol: "EXM",
    decimals: 7,
  };

  it("calls the correct URL and returns the typed response", async () => {
    vi.stubGlobal("fetch", mockFetch(mockMeta));
    const result = await client.getTokenMetadata(VALID_ID);

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/v1/contracts/${VALID_ID}/metadata`);
    expect(result).toEqual(mockMeta);
  });

  it("rejects a malformed contractId", async () => {
    await expect(client.getTokenMetadata(INVALID_ID)).rejects.toThrow(TridentError);
  });
});

describe("getContractStorage", () => {
  const mockStorage = {
    contract_id: VALID_ID,
    network: "testnet",
    values: [{ storage_key: "abc", key: "k", value: "v", ledger_sequence: 10 }],
  };

  it("calls the correct URL", async () => {
    vi.stubGlobal("fetch", mockFetch(mockStorage));
    const result = await client.getContractStorage(VALID_ID);

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/v1/contracts/${VALID_ID}/storage`);
    expect(result).toEqual(mockStorage);
  });

  it("rejects a malformed contractId", async () => {
    await expect(client.getContractStorage(INVALID_ID)).rejects.toThrow(TridentError);
  });
});

describe("getContractStorageHistory", () => {
  const page = (hasMore: boolean, cursor: string | null) => ({
    contract_id: VALID_ID,
    network: "testnet",
    storage_key: "abc",
    values: [{ storage_key: "abc", key: "k", value: "v", ledger_sequence: 10 }],
    has_more: hasMore,
    next_cursor: cursor,
  });

  it("includes key/limit/cursor query params", async () => {
    vi.stubGlobal("fetch", mockFetch(page(false, null)));
    await client.getContractStorageHistory(VALID_ID, { key: "abc", limit: 5, cursor: "c1" });

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`/v1/contracts/${VALID_ID}/storage/history?`);
    expect(url).toContain("key=abc");
    expect(url).toContain("limit=5");
    expect(url).toContain("cursor=c1");
  });

  it("rejects a malformed contractId", async () => {
    await expect(
      client.getContractStorageHistory(INVALID_ID, { key: "abc" }),
    ).rejects.toThrow(TridentError);
  });

  it("iterContractStorageHistory follows has_more across pages", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(page(true, "cursor-2")),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(page(false, null)),
      });
    vi.stubGlobal("fetch", fetchMock);

    const values = [];
    for await (const v of client.iterContractStorageHistory(VALID_ID, { key: "abc" })) {
      values.push(v);
    }
    expect(values).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("iterContractStorageHistory throws ITERATION_LIMIT when maxPages is exceeded", async () => {
    vi.stubGlobal("fetch", mockFetch(page(true, "cursor-2")));

    const iterate = async () => {
      const out = [];
      for await (const v of client.iterContractStorageHistory(
        VALID_ID,
        { key: "abc" },
        { maxPages: 1 },
      )) {
        out.push(v);
      }
      return out;
    };

    await expect(iterate()).rejects.toMatchObject({ code: "ITERATION_LIMIT" });
  });
});

describe("getContractEventSchema", () => {
  const mockSchema = {
    contract_id: VALID_ID,
    network: "testnet",
    code_hash: "deadbeef",
    events: [{ event_name: "transfer", fields: [{ name: "to", type: "address" }] }],
  };

  it("calls the correct URL", async () => {
    vi.stubGlobal("fetch", mockFetch(mockSchema));
    const result = await client.getContractEventSchema(VALID_ID);

    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/v1/contracts/${VALID_ID}/events/schema`);
    expect(result).toEqual(mockSchema);
  });

  it("rejects a malformed contractId", async () => {
    await expect(client.getContractEventSchema(INVALID_ID)).rejects.toThrow(TridentError);
  });
});
