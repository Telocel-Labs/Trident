import { afterEach, describe, expect, it, vi } from "vitest";
import { TridentApiError, TridentClient, TridentError } from "../src/index.js";

const BASE_URL = "http://localhost:3000";
const API_KEY = "test-key";
const CONTRACT_ID = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";

const client = new TridentClient({ apiUrl: BASE_URL, apiKey: API_KEY, network: "testnet" });

function mockFetch(body: unknown, status = 200) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(status >= 200 && status < 300 ? body : { error: body })),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("callContract", () => {
  it("POSTs function and args to the correct URL", async () => {
    vi.stubGlobal("fetch", mockFetch({ success: true, result: 100, raw_xdr: "AAAA" }));

    const result = await client.callContract(CONTRACT_ID, "balance", ["AAAAEg=="]);

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/v1/contracts/${CONTRACT_ID}/call`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ function: "balance", args: ["AAAAEg=="] });
    expect(result).toEqual({ success: true, result: 100, raw_xdr: "AAAA" });
  });

  it("returns success: false as data, not a thrown error", async () => {
    vi.stubGlobal("fetch", mockFetch({ success: false, error: "contract trap" }));

    const result = await client.callContract(CONTRACT_ID, "transfer", []);
    expect(result.success).toBe(false);
    expect(result.error).toBe("contract trap");
  });

  it("rejects a malformed contractId before calling fetch", async () => {
    vi.stubGlobal("fetch", mockFetch({ success: true }));
    await expect(client.callContract("not-valid", "balance", [])).rejects.toThrow(TridentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an empty function name", async () => {
    vi.stubGlobal("fetch", mockFetch({ success: true }));
    await expect(client.callContract(CONTRACT_ID, "   ", [])).rejects.toThrow(TridentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects more than 32 args client-side", async () => {
    vi.stubGlobal("fetch", mockFetch({ success: true }));
    const tooMany = Array(33).fill("AAAA");
    await expect(client.callContract(CONTRACT_ID, "f", tooMany)).rejects.toThrow(TridentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("maps a 503 to TridentApiError", async () => {
    vi.stubGlobal("fetch", mockFetch({ code: "UNAVAILABLE", message: "rpc unavailable" }, 503));
    await expect(client.callContract(CONTRACT_ID, "balance", [])).rejects.toMatchObject({
      status: 503,
    });
  });

  it("maps a 502 to TridentApiError", async () => {
    vi.stubGlobal("fetch", mockFetch({ code: "INTERNAL", message: "bad gateway" }, 502));
    await expect(client.callContract(CONTRACT_ID, "balance", [])).rejects.toBeInstanceOf(TridentApiError);
  });
});
