/**
 * localStorage that never throws. Browsers refuse it in some private windows, in sandboxed frames and when the
 * visitor blocks cookies; the chat then works as usual but is forgotten when the page closes.
 */
export const storage = {
  get(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      /* not remembered */
    }
  },
};
