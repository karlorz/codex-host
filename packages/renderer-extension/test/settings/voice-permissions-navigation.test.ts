// @vitest-environment jsdom
import { manualPermissionsSnapshot } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { rendererSettingsMessages } from "../../src/settings/localization.js";
import { createDefaultRendererSettingsPages } from "../../src/settings/pages.js";
import { installRendererSettingsShell } from "../../src/settings/shell.js";

const messages = rendererSettingsMessages("en");
const cleanups: (() => void)[] = [];

function voiceState() {
  return {
    settings: {
      chatExperience: "chatgpt" as const,
      chatConnection: "desktop" as const,
      workConnection: "gateway" as const,
      inject: true,
    },
    initialized: true,
    revision: "1",
    activeInject: true,
    envOverride: null,
    activeEnvOverride: null,
    routesActive: true,
    activeCall: false,
    gatewayReady: false,
    restartAvailable: true,
    restart: { phase: "idle" as const, error: null },
  };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete (window as unknown as { __codexhostSettingsShellV1?: unknown }).__codexhostSettingsShellV1;
});

describe("voice macOS permissions shortcut", () => {
  it("navigates the open settings shell without changing the native URL", async () => {
    const request = vi.fn(async (input?: { operation?: string }) =>
      input?.operation === "diagnostics"
        ? { availability: "missing", observation: null, lastFailure: null }
        : voiceState(),
    );
    const permissions = {
      read: vi.fn(async () => manualPermissionsSnapshot({ platform: "macos", checkedAt: 1 })),
      openSettings: vi.fn(async (pane: string) => ({ pane, opened: true })),
    };
    const pages = createDefaultRendererSettingsPages(
      messages,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      request,
      undefined,
      undefined,
      undefined,
      permissions,
    );
    const shell = installRendererSettingsShell(pages, messages, document);
    cleanups.push(() => shell.dispose());
    const href = window.location.href;
    const hash = window.location.hash;

    expect(shell.openSettings(undefined, "voice")).toBe(true);
    expect(shell.activePageId).toBe("voice");
    const content = () => shell.surface.querySelector<HTMLElement>(".settings-page__content");
    await vi.waitFor(() => expect(content()?.textContent).toContain("Voice"));

    const advanced = [...shell.surface.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Advanced",
    );
    expect(advanced).toBeDefined();
    advanced?.click();

    const shortcut = [...shell.surface.querySelectorAll("button")].find(
      (button) => button.textContent === "macOS permissions and setup",
    );
    expect(shortcut).toBeDefined();
    shortcut?.click();

    await vi.waitFor(() => expect(shell.activePageId).toBe("macos-permissions"));
    expect(shell.open).toBe(true);
    expect(window.location.href).toBe(href);
    expect(window.location.hash).toBe(hash);
    await vi.waitFor(() =>
      expect(content()?.textContent).toContain("Status is for the Mac running this page"),
    );
    expect(permissions.read).toHaveBeenCalledOnce();
  });
});
