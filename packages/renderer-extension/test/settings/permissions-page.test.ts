import { describe, expect, it, vi } from "vitest";

import {
  displayPermissionState,
  manualPermissionsSnapshot,
  type MacosPermissionsSnapshot,
} from "@codexhost/shared-contracts";
import { createDefaultRendererSettingsPages } from "../../src/settings/pages.js";
import { createMacosPermissionsPage } from "../../src/settings/permissions-page.js";

class FakeElement {
  readonly children: FakeElement[] = [];
  className = "";
  textContent = "";
  disabled = false;
  href = "";
  readonly #listeners = new Map<string, () => void>();
  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}
  set htmlFor(_value: string) {}
  set id(_value: string) {}
  setAttribute(name: string, value: string): void {
    if (name === "href") this.href = value;
    if (name === "class") this.className = value;
  }
  addEventListener(name: string, listener: () => void): void {
    this.#listeners.set(name, listener);
  }
  click(): void {
    this.#listeners.get("click")?.();
  }
  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        const text = new FakeElement("#text", this.ownerDocument);
        text.textContent = node;
        this.children.push(text);
        continue;
      }
      this.children.push(node);
    }
  }
  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children.splice(0, this.children.length);
    this.append(...nodes);
  }
}

class FakeDocument {
  constructor(readonly defaultView: unknown = {}) {}
  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
  createTextNode(value: string): FakeElement {
    const text = new FakeElement("#text", this);
    text.textContent = value;
    return text;
  }
}

function textOf(root: FakeElement): string {
  return [root.textContent, ...root.children.map((child) => textOf(child))]
    .filter(Boolean)
    .join(" ");
}

function buttons(root: FakeElement): FakeElement[] {
  return [
    ...(root.tagName === "button" ? [root] : []),
    ...root.children.flatMap((child) => buttons(child)),
  ];
}

function classNames(root: FakeElement): string[] {
  return [root.className, ...root.children.flatMap((child) => classNames(child))].filter(Boolean);
}

describe("macOS permissions page", () => {
  it("shows ChatGPT and Computer Use as manual and does not open settings on load", async () => {
    const snapshot: MacosPermissionsSnapshot = {
      ...manualPermissionsSnapshot({ platform: "macos", checkedAt: 1 }),
      probe: {
        responsible: "codexhost",
        observedBundleId: "com.codexhost.app",
        parentKind: "launchd",
        checkedAt: 1,
      },
      entries: manualPermissionsSnapshot({ platform: "macos", checkedAt: 1 }).entries.map(
        (entry) =>
          entry.subject === "chatgpt" && entry.service === "screen-recording"
            ? { ...entry, state: "granted", source: "self-preflight" }
            : entry.subject === "codexhost" && entry.service === "screen-recording"
              ? { ...entry, state: "not-granted", source: "self-preflight" }
              : entry,
      ),
    };
    const chatgptScreen = snapshot.entries.find(
      (entry) => entry.subject === "chatgpt" && entry.service === "screen-recording",
    );
    const hostScreen = snapshot.entries.find(
      (entry) => entry.subject === "codexhost" && entry.service === "screen-recording",
    );
    if (!chatgptScreen || !hostScreen) {
      throw new Error("screen-recording entries are missing from the fixture snapshot");
    }
    expect(displayPermissionState(chatgptScreen, snapshot.probe)).toBe("unknown");
    expect(displayPermissionState(hostScreen, snapshot.probe)).toBe("not-granted");

    const read = vi.fn(async () => snapshot);
    const openSettings = vi.fn(async (pane: string) => ({ pane, opened: true }));
    const page = createMacosPermissionsPage("en", { read, openSettings });
    const document = new FakeDocument();
    const content = new FakeElement("main", document);
    Object.defineProperty(content, "ownerDocument", { value: document });
    page.mount({
      content: content as unknown as HTMLElement,
      signal: new AbortController().signal,
      runLatest: async (operation, handlers) => {
        handlers.success(await operation(new AbortController().signal));
      },
    });
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(openSettings).not.toHaveBeenCalled();
    const rendered = textOf(content);
    expect(rendered).toContain("ChatGPT");
    expect(rendered).toContain("Codex Computer Use");
    expect(rendered).toContain("codexhost");
    expect(rendered).toContain("Check in System Settings");
    expect(rendered).toContain("Not granted for this checking process");
    expect(rendered).not.toContain("denied");
    expect(rendered).toContain("ChatGPT camera");
    expect(rendered).toContain("Automation (Apple Events)");
    expect(rendered).toContain("Files and Folders");
    expect(rendered).toContain("Full Disk Access is optional");
    expect(rendered).toContain("not a screen-capture fix");
    expect(rendered).not.toContain("System Settings was asked to open");
    expect(rendered).toContain("No sanitized last-observed voice-bridge failure");
    expect(rendered).not.toContain("pipe-closed");
    expect(
      classNames(content).some((value) => value.includes("codexhost-permissions-feature-row")),
    ).toBe(true);
    buttons(content)[0]?.click();
    await vi.waitFor(() => expect(openSettings).toHaveBeenCalled());
    expect(openSettings.mock.calls[0]?.[0]).toBe("microphone");
  });

  it("registers in Desktop Settings only when a Host client is supplied", () => {
    const client = {
      read: async () => manualPermissionsSnapshot({ platform: "macos", checkedAt: 1 }),
      openSettings: async (pane: "screen-recording") => ({ pane, opened: true }),
    };
    expect(
      createDefaultRendererSettingsPages().some((page) => page.id === "macos-permissions"),
    ).toBe(false);
    const pages = createDefaultRendererSettingsPages(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      client,
    );
    expect(pages.some((page) => page.id === "macos-permissions")).toBe(true);
    expect(pages.find((page) => page.id === "live-voice")).toBeUndefined();
    const voice = pages.find((page) => page.id === "voice");
    expect(voice).toBeDefined();
  });

  it("labels a recorded voice last-failure as historical, not permission state", async () => {
    const snapshot: MacosPermissionsSnapshot = {
      ...manualPermissionsSnapshot({ platform: "macos", checkedAt: 1 }),
      lastObservation: {
        kind: "voice-app-tools",
        status: "failed",
        reason: "pipe-closed",
        observedAt: 1,
      },
    };
    const page = createMacosPermissionsPage("en", {
      read: async () => snapshot,
      openSettings: async (pane) => ({ pane, opened: true }),
    });
    const document = new FakeDocument();
    const content = new FakeElement("main", document);
    Object.defineProperty(content, "ownerDocument", { value: document });
    page.mount({
      content: content as unknown as HTMLElement,
      signal: new AbortController().signal,
      runLatest: async (operation, handlers) => {
        handlers.success(await operation(new AbortController().signal));
      },
    });
    await vi.waitFor(() => expect(textOf(content)).toContain("pipe-closed"));
    const rendered = textOf(content);
    expect(rendered).toContain("historical observation, not current permission state");
    expect(rendered).toContain("Check in System Settings");
    expect(rendered).not.toContain("denied");
  });
});
