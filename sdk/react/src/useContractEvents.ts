import { useEffect, useReducer, useRef } from "react";
import type { PaginatedEvents, QueryEventsParams, SorobanEvent } from "@trident-indexer/sdk";
import { useTridentClient } from "./context.js";

export interface UseContractEventsParams extends QueryEventsParams {
  /** Refresh interval in milliseconds. Default: no auto-refresh. */
  refreshInterval?: number;
}

export interface UseContractEventsResult {
  events: SorobanEvent[];
  cursor: string | null;
  hasMore: boolean;
  /** True only during the initial load or after query params change. */
  isLoading: boolean;
  /** True during background interval polls and manual `refresh()` calls. */
  isRefreshing: boolean;
  error: Error | null;
  /** Manually trigger a re-fetch. */
  refresh: () => void;
}

type State = {
  events: SorobanEvent[];
  cursor: string | null;
  hasMore: boolean;
  isLoading: boolean;
  isRefreshing: boolean;
  error: Error | null;
  fetchKey: number;
};

type Action =
  | { type: "FETCH_START" }
  | { type: "REFRESH_START" }
  | { type: "FETCH_SUCCESS"; payload: PaginatedEvents }
  | { type: "FETCH_ERROR"; error: Error }
  | { type: "REFRESH" };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "FETCH_START":
      return { ...state, isLoading: true, isRefreshing: false };
    case "REFRESH_START":
      return { ...state, isRefreshing: true };
    case "FETCH_SUCCESS":
      return {
        ...state,
        isLoading: false,
        isRefreshing: false,
        error: null,
        events: action.payload.events,
        cursor: action.payload.cursor,
        hasMore: action.payload.hasMore,
      };
    case "FETCH_ERROR":
      return { ...state, isLoading: false, isRefreshing: false, error: action.error };
    case "REFRESH":
      return { ...state, fetchKey: state.fetchKey + 1 };
  }
}

const initialState: State = {
  events: [],
  cursor: null,
  hasMore: false,
  isLoading: true,
  isRefreshing: false,
  error: null,
  fetchKey: 0,
};

function serializeQueryParams(params: QueryEventsParams): string {
  const entries = Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

export function useContractEvents(
  params: UseContractEventsParams,
): UseContractEventsResult {
  const client = useTridentClient();
  const [state, dispatch] = useReducer(reducer, initialState);
  const { refreshInterval, ...queryParams } = params;
  const paramsKey = serializeQueryParams(queryParams);

  const queryParamsRef = useRef<QueryEventsParams>(queryParams);
  queryParamsRef.current = queryParams;

  const lastQueryRef = useRef<{ client: typeof client; paramsKey: string } | null>(null);
  const lastFetchKeyRef = useRef<number>(state.fetchKey);

  useEffect(() => {
    let cancelled = false;

    async function fetchEvents(isRefresh: boolean) {
      dispatch({ type: isRefresh ? "REFRESH_START" : "FETCH_START" });
      try {
        const result = await client.queryEvents(queryParamsRef.current);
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

    const isNewQuery =
      lastQueryRef.current === null ||
      lastQueryRef.current.client !== client ||
      lastQueryRef.current.paramsKey !== paramsKey;
    const isManualRefresh = state.fetchKey !== lastFetchKeyRef.current;

    lastQueryRef.current = { client, paramsKey };
    lastFetchKeyRef.current = state.fetchKey;

    if (isNewQuery) {
      fetchEvents(false);
    } else if (isManualRefresh) {
      fetchEvents(true);
    }

    if (refreshInterval && refreshInterval > 0) {
      const timer = setInterval(() => {
        fetchEvents(true);
      }, refreshInterval);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }

    return () => {
      cancelled = true;
    };
  }, [client, paramsKey, refreshInterval, state.fetchKey]);

  return {
    events: state.events,
    cursor: state.cursor,
    hasMore: state.hasMore,
    isLoading: state.isLoading,
    isRefreshing: state.isRefreshing,
    error: state.error,
    refresh: () => dispatch({ type: "REFRESH" }),
  };
}
