// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOT_URL_STORAGE_KEY,
  clearDotUrl,
  dotUrlStore,
  reloadDotUrl,
  resolveDotUrl,
  saveDotUrl,
  validateDotUrl,
  watchDotUrlStorage,
} from "../src/client/dot-entry.ts";

const VALID_URL = "https://chatgpt.com/dots/example";

beforeEach(() => {
  window.localStorage.clear();
  reloadDotUrl();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("validateDotUrl", () => {
  it("accepts a canonical link and trims only surrounding whitespace", () => {
    expect(validateDotUrl(VALID_URL)).toEqual({ ok: true, url: VALID_URL });
    expect(validateDotUrl(`  ${VALID_URL}\n`)).toEqual({ ok: true, url: VALID_URL });
    expect(validateDotUrl("https://chatgpt.com:443/dots/example")).toEqual({
      ok: true,
      url: "https://chatgpt.com:443/dots/example",
    });
  });

  it.each([
    ["empty", ""],
    ["plain http", "http://chatgpt.com/dots/example"],
    ["subdomain", "https://www.chatgpt.com/dots/example"],
    ["host lookalike", "https://chatgpt.com.evil.test/dots/example"],
    ["userinfo trick", "https://chatgpt.com@evil.test/dots/example"],
    ["credentials", "https://user:pass@chatgpt.com/dots/example"],
    ["non-default port", "https://chatgpt.com:8443/dots/example"],
    ["missing id", "https://chatgpt.com/dots/"],
    ["extra segment", "https://chatgpt.com/dots/a/b"],
    ["control character", "https://chatgpt.com/dots/a\tb"],
    ["backslash", "https://chatgpt.com\\dots\\example"],
    ["foreign scheme", "javascript:alert(1)"],
    ["relative", "/dots/example"],
    ["single slash", "https:/chatgpt.com/dots/example"],
    ["empty query delimiter", "https://chatgpt.com/dots/example?"],
    ["empty fragment delimiter", "https://chatgpt.com/dots/example#"],
    ["query", "https://chatgpt.com/dots/example?x=1"],
    ["fragment", "https://chatgpt.com/dots/example#section"],
    ["query and fragment", "https://chatgpt.com/dots/example?x=1#section"],
  ])("rejects %s", (_name, value) => {
    expect(validateDotUrl(value).ok).toBe(false);
    expect(resolveDotUrl(value)).toBeNull();
  });
});

describe("dot URL storage", () => {
  it("saves and clears only the exact key", () => {
    window.localStorage.setItem("codexhost.other", "keep");
    expect(saveDotUrl(VALID_URL)).toBe("saved");
    expect(window.localStorage.getItem(DOT_URL_STORAGE_KEY)).toBe(VALID_URL);
    expect(dotUrlStore.getSnapshot()).toEqual({ url: VALID_URL, storageUnavailable: false });

    expect(clearDotUrl()).toBe("cleared");
    expect(window.localStorage.getItem(DOT_URL_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem("codexhost.other")).toBe("keep");
    expect(dotUrlStore.getSnapshot()).toEqual({ url: null, storageUnavailable: false });
  });

  it("never persists an invalid URL over a saved one", () => {
    expect(saveDotUrl(VALID_URL)).toBe("saved");
    expect(saveDotUrl("https://evil.test/dots/example")).toBe("invalid");
    expect(window.localStorage.getItem(DOT_URL_STORAGE_KEY)).toBe(VALID_URL);
    expect(dotUrlStore.getSnapshot().url).toBe(VALID_URL);
  });

  it("leaves the previous value intact when writing fails", () => {
    expect(saveDotUrl(VALID_URL)).toBe("saved");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(saveDotUrl("https://chatgpt.com/dots/other")).toBe("storage-error");
    expect(window.localStorage.getItem(DOT_URL_STORAGE_KEY)).toBe(VALID_URL);
    expect(dotUrlStore.getSnapshot().url).toBe(VALID_URL);
  });

  it("leaves the previous value intact when clearing fails", () => {
    expect(saveDotUrl(VALID_URL)).toBe("saved");
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(clearDotUrl()).toBe("storage-error");
    expect(window.localStorage.getItem(DOT_URL_STORAGE_KEY)).toBe(VALID_URL);
    expect(dotUrlStore.getSnapshot().url).toBe(VALID_URL);
  });

  it("keeps invalid persisted values non-clickable and unchanged", () => {
    const invalid = "https://example.test/dots/example";
    window.localStorage.setItem(DOT_URL_STORAGE_KEY, invalid);
    reloadDotUrl();
    expect(resolveDotUrl(dotUrlStore.getSnapshot().url)).toBeNull();
    expect(dotUrlStore.getSnapshot().url).toBe(invalid);
    expect(window.localStorage.getItem(DOT_URL_STORAGE_KEY)).toBe(invalid);
  });

  it("reports unreadable storage instead of treating it as unset", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    reloadDotUrl();
    expect(dotUrlStore.getSnapshot()).toEqual({ url: null, storageUnavailable: true });
  });

  it("follows cross-tab changes and removes the listener on cleanup", () => {
    const stop = watchDotUrlStorage();
    window.localStorage.setItem(DOT_URL_STORAGE_KEY, VALID_URL);
    window.dispatchEvent(new StorageEvent("storage", { key: DOT_URL_STORAGE_KEY }));
    expect(dotUrlStore.getSnapshot().url).toBe(VALID_URL);

    stop();
    window.localStorage.removeItem(DOT_URL_STORAGE_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: DOT_URL_STORAGE_KEY }));
    expect(dotUrlStore.getSnapshot().url).toBe(VALID_URL);
  });
});
