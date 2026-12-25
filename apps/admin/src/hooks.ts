import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "./api";

interface Loaded<T> {
  data: T | null;
  error: string | null;
  /** True until the answer for the current address is in; `data` may still be the previous one. */
  loading: boolean;
  reload: () => void;
}

/** Loads a GET address, again whenever it changes. Answers that arrive late, for an earlier address, are ignored. */
export function useApi<T>(path: string | null): Loaded<T> {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null }>({ path: null, data: null, error: null });
  const newest = useRef(0);

  const load = useCallback(async () => {
    if (!path) return;
    const mine = ++newest.current;
    try {
      const data = await api<T>(path);
      if (mine === newest.current) setState({ path, data, error: null });
    } catch (err) {
      if (mine === newest.current) setState((s) => ({ path, data: s.data, error: errorText(err) }));
    }
  }, [path]);

  useEffect(() => {
    void load();
    const requests = newest;
    return () => {
      requests.current++; // whatever is still on its way came too late
    };
  }, [load]);

  const reload = useCallback(() => void load(), [load]);
  return { data: state.data, error: state.error, loading: state.path !== path, reload };
}

/** Runs what a button does. The text the job returns, or what went wrong, becomes the message shown next to it. */
export function useAction() {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (job: () => Promise<string | null | void>) => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage((await job()) || null);
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return { message, setMessage, busy, run };
}
