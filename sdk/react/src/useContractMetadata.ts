import { useEffect, useReducer } from "react";
import type { components } from "@trident-indexer/sdk";
import { useTridentClient } from "./context.js";

type TokenMetadataResponse = components["schemas"]["TokenMetadataResponse"];

export interface UseContractMetadataResult {
  metadata: TokenMetadataResponse | null;
  /**
   * True only while a fetch is in flight — never true before the first
   * fetch starts and never stays true after it settles (issue #955's fixed
   * isLoading semantics: this is not "no data yet", it is "fetching now").
   */
  isLoading: boolean;
  error: Error | null;
  /** Manually trigger a re-fetch. */
  refresh: () => void;
}

type State = {
  metadata: TokenMetadataResponse | null;
  isLoading: boolean;
  error: Error | null;
  fetchKey: number;
};

type Action =
  | { type: "FETCH_START" }
  | { type: "FETCH_SUCCESS"; payload: TokenMetadataResponse }
  | { type: "FETCH_ERROR"; error: Error }
  | { type: "REFRESH" };

const initialState: State = {
  metadata: null,
  isLoading: true,
  error: null,
  fetchKey: 0,
};

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "FETCH_START":
      return { ...state, isLoading: true, error: null };
    case "FETCH_SUCCESS":
      return { ...state, isLoading: false, metadata: action.payload };
    case "FETCH_ERROR":
      return { ...state, isLoading: false, error: action.error };
    case "REFRESH":
      return { ...state, fetchKey: state.fetchKey + 1 };
  }
}

/**
 * Fetches SEP-41 token metadata for a contract (issue #1019), following the
 * same fetch-on-mount/refresh-on-change pattern as {@link useContractEvents}.
 * `metadata.is_token === false` for a contract that resolved but isn't a
 * token — that is a successful result, not an error.
 */
export function useContractMetadata(contractId: string): UseContractMetadataResult {
  const client = useTridentClient();
  const [state, dispatch] = useReducer(reducer, initialState);

  useEffect(() => {
    let cancelled = false;

    async function fetchMetadata() {
      dispatch({ type: "FETCH_START" });
      try {
        const result = await client.getTokenMetadata(contractId);
        if (!cancelled) {
          dispatch({ type: "FETCH_SUCCESS", payload: result });
        }
      } catch (err) {
        if (!cancelled) {
          dispatch({
            type: "FETCH_ERROR",
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
      }
    }

    fetchMetadata();

    return () => {
      cancelled = true;
    };
  }, [client, contractId, state.fetchKey]);

  return {
    metadata: state.metadata,
    isLoading: state.isLoading,
    error: state.error,
    refresh: () => dispatch({ type: "REFRESH" }),
  };
}
