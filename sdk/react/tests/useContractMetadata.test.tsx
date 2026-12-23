import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { components } from "@trident-indexer/sdk";

type TokenMetadataResponse = components["schemas"]["TokenMetadataResponse"];

vi.mock("@trident-indexer/sdk", () => {
  const getTokenMetadata = vi.fn<() => Promise<TokenMetadataResponse>>();

  class MockTridentClient {
    static __getTokenMetadata = getTokenMetadata;
    getTokenMetadata = getTokenMetadata;
  }

  return {
    TridentClient: MockTridentClient,
  };
});

import { TridentClient } from "@trident-indexer/sdk";
import { TridentProvider } from "../src/context.js";
import { useContractMetadata } from "../src/useContractMetadata.js";

const MockClient = TridentClient as unknown as {
  __getTokenMetadata: ReturnType<typeof vi.fn>;
  new (...args: unknown[]): unknown;
};
const mockGetTokenMetadata = MockClient.__getTokenMetadata as ReturnType<
  typeof vi.fn<() => Promise<TokenMetadataResponse>>
>;

const contractId = "C" + "A".repeat(55);
const tokenMeta: TokenMetadataResponse = {
  contract_id: contractId,
  network: "testnet",
  is_token: true,
  name: "Example",
  symbol: "EXM",
  decimals: 7,
};

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <TridentProvider apiUrl="http://localhost:3000" apiKey="test-key">
      {children}
    </TridentProvider>
  );
}

describe("useContractMetadata", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts loading, then resolves metadata", async () => {
    mockGetTokenMetadata.mockResolvedValueOnce(tokenMeta);

    const { result } = renderHook(() => useContractMetadata(contractId), { wrapper });

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.metadata).toEqual(tokenMeta);
    expect(result.current.error).toBeNull();
    expect(mockGetTokenMetadata).toHaveBeenCalledWith(contractId);
  });

  it("surfaces a rejected fetch as error, not a thrown exception", async () => {
    mockGetTokenMetadata.mockRejectedValueOnce(new Error("boom"));

    const { result } = renderHook(() => useContractMetadata(contractId), { wrapper });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.error?.message).toBe("boom");
    expect(result.current.metadata).toBeNull();
  });

  it("refresh() re-fetches", async () => {
    mockGetTokenMetadata.mockResolvedValue(tokenMeta);

    const { result } = renderHook(() => useContractMetadata(contractId), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(mockGetTokenMetadata).toHaveBeenCalledTimes(1);
    act(() => result.current.refresh());
    await waitFor(() => expect(mockGetTokenMetadata).toHaveBeenCalledTimes(2));
  });

  it("isLoading never stays true once the fetch settles (issue #955)", async () => {
    mockGetTokenMetadata.mockResolvedValueOnce(tokenMeta);
    const { result } = renderHook(() => useContractMetadata(contractId), { wrapper });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    // No further async work pending; isLoading must not flip back on its own.
    expect(result.current.isLoading).toBe(false);
  });
});
