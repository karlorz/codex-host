/** Browser-local Dot settings with destination validation for user-initiated navigation. */
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";

/** Exact localStorage key owned by this feature. */
export const DOT_URL_STORAGE_KEY = "codexhost.dot.url";

export interface DotUrlSnapshot {
  /** Raw persisted string, or null when unset. */
  readonly url: string | null;
  /** True when storage is unavailable or its last read failed. */
  readonly storageUnavailable: boolean;
}

export type DotUrlValidation = { readonly ok: true; readonly url: string } | { readonly ok: false };

export type DotUrlSaveResult = "saved" | "invalid" | "storage-error";
export type DotUrlClearResult = "cleared" | "storage-error";

const CONTROL_OR_BACKSLASH = /[\u0000-\u001f\u007f\\]/;
const HTTPS_PREFIX = /^https:\/\//i;
const DOT_PATH = /^\/dots\/[^/]+\/?$/;

/**
 * Validate an absolute ChatGPT Dot link.
 * Surrounding whitespace is trimmed and the trimmed string is preserved on
 * success; the URL is not re-serialized.
 */
export function validateDotUrl(value: string): DotUrlValidation {
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: false };
  if (CONTROL_OR_BACKSLASH.test(trimmed)) return { ok: false };
  if (trimmed.includes("?") || trimmed.includes("#")) return { ok: false };
  if (!HTTPS_PREFIX.test(trimmed)) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "https:") return { ok: false };
  if (parsed.hostname !== "chatgpt.com") return { ok: false };
  if (parsed.port !== "") return { ok: false };
  if (parsed.username !== "" || parsed.password !== "") return { ok: false };
  if (!DOT_PATH.test(parsed.pathname)) return { ok: false };
  return { ok: true, url: trimmed };
}

/** Resolve a stored string to a clickable URL, or null when it is absent or invalid. */
export function resolveDotUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const result = validateDotUrl(raw);
  return result.ok ? result.url : null;
}

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function readSnapshot(): DotUrlSnapshot {
  const storage = getStorage();
  if (storage === null) return { url: null, storageUnavailable: true };
  try {
    const raw = storage.getItem(DOT_URL_STORAGE_KEY);
    return { url: raw !== null && raw.length > 0 ? raw : null, storageUnavailable: false };
  } catch {
    return { url: null, storageUnavailable: true };
  }
}

let snapshot: DotUrlSnapshot = readSnapshot();
const listeners = new Set<() => void>();

function setSnapshot(next: DotUrlSnapshot): void {
  if (next.url === snapshot.url && next.storageUnavailable === snapshot.storageUnavailable) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

/** Reactive browser-local Dot link state. */
export const dotUrlStore: HostObservable<DotUrlSnapshot> = {
  getSnapshot: () => snapshot,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** Re-read the persisted link, for example after another tab changed it. */
export function reloadDotUrl(): void {
  setSnapshot(readSnapshot());
}

/** Validate and persist the link. A storage failure leaves the previous value intact. */
export function saveDotUrl(value: string): DotUrlSaveResult {
  const validation = validateDotUrl(value);
  if (!validation.ok) return "invalid";
  const storage = getStorage();
  if (storage === null) return "storage-error";
  try {
    storage.setItem(DOT_URL_STORAGE_KEY, validation.url);
  } catch {
    return "storage-error";
  }
  setSnapshot({ url: validation.url, storageUnavailable: false });
  return "saved";
}

/** Remove only this feature's key. A storage failure leaves the previous value intact. */
export function clearDotUrl(): DotUrlClearResult {
  const storage = getStorage();
  if (storage === null) return "storage-error";
  try {
    storage.removeItem(DOT_URL_STORAGE_KEY);
  } catch {
    return "storage-error";
  }
  setSnapshot({ url: null, storageUnavailable: false });
  return "cleared";
}

/** Follow cross-tab changes to the exact key; returns the cleanup for ctx.effect. */
export function watchDotUrlStorage(): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== DOT_URL_STORAGE_KEY && event.key !== null) return;
    reloadDotUrl();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
