"use client";

import { useCallback, useEffect, useState } from "react";

export interface Resource<T> {
  data: T | null;
  loading: boolean;
  error: boolean;
  reload: () => void;
}

/**
 * Fetch a stats endpoint with per-panel loading/error state and a retry. Re-runs
 * whenever the URL changes (site or range) or reload() is called.
 */
export function useResource<T>(url: string): Resource<T> {
  const [nonce, setNonce] = useState(0);
  // The last settled request. Loading is derived: the current request has not
  // settled yet. Data from the previous request stays visible meanwhile.
  const [settled, setSettled] = useState<{
    key: string | null;
    data: T | null;
    error: boolean;
  }>({ key: null, data: null, error: false });
  const key = `${nonce}:${url}`;

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let active = true;
    fetch(url, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`status ${res.status}`);
        return (await res.json()) as T;
      })
      .then((json) => {
        if (active) setSettled({ key, data: json, error: false });
      })
      .catch(() => {
        if (active)
          setSettled((prev) => ({ key, data: prev.data, error: true }));
      });
    return () => {
      active = false;
    };
  }, [url, key]);

  const loading = settled.key !== key;
  return {
    data: settled.data,
    loading,
    error: !loading && settled.error,
    reload,
  };
}
