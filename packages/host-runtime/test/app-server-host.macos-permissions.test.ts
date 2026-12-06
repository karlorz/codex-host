import { expect, it, vi } from "vitest";
import {
  MACOS_OPEN_PRIVACY_PANE_METHOD,
  MACOS_PERMISSIONS_METHOD,
} from "@codexhost/shared-contracts";
import { createFixture, stopFixture, writeRequest, requestId } from "./app-server-host-fixture.js";

it("proxies macOS permission summary and click-gated pane opens through the local console", async () => {
  const macosPermissions = vi.fn(async () => ({ schemaVersion: 1, platform: "macos" }));
  const openPrivacyPane = vi.fn(async (pane: string) => ({ pane, opened: true }));
  const fixture = createFixture({
    consoleOpener: { open: vi.fn(), macosPermissions, openPrivacyPane },
  });
  try {
    writeRequest(fixture.desktopInput, { id: 901, method: MACOS_PERMISSIONS_METHOD, params: {} });
    expect(await fixture.collector.waitFor((message) => requestId(message, 901))).toMatchObject({
      result: { schemaVersion: 1, platform: "macos" },
    });
    expect(macosPermissions).toHaveBeenCalledOnce();
    expect(openPrivacyPane).not.toHaveBeenCalled();
    writeRequest(fixture.desktopInput, {
      id: 902,
      method: MACOS_OPEN_PRIVACY_PANE_METHOD,
      params: { pane: "javascript:alert(1)" },
    });
    expect(await fixture.collector.waitFor((message) => requestId(message, 902))).toMatchObject({
      error: { code: -32602 },
    });
    expect(openPrivacyPane).not.toHaveBeenCalled();
    expect(
      await fixture.host.handleClientRequest(MACOS_OPEN_PRIVACY_PANE_METHOD, {
        pane: "screen-recording",
      }),
    ).toEqual({ result: { pane: "screen-recording", opened: true } });
    expect(openPrivacyPane).toHaveBeenCalledWith("screen-recording");
    expect(await fixture.host.handleConsoleRequest(MACOS_PERMISSIONS_METHOD, {})).toMatchObject({
      error: { code: -32601 },
    });
  } finally {
    await stopFixture(fixture);
  }
});

it("does not expose macOS permissions on the shared Thread service", async () => {
  const fixture = createFixture({
    externalOnly: true,
    consoleOpener: {
      open: vi.fn(),
      macosPermissions: vi.fn(async () => ({ schemaVersion: 1 })),
      openPrivacyPane: vi.fn(async () => ({ pane: "screen-recording", opened: true })),
    },
  });
  try {
    expect(await fixture.host.handleClientRequest(MACOS_PERMISSIONS_METHOD, {})).toMatchObject({
      error: { code: -32601 },
    });
  } finally {
    await stopFixture(fixture);
  }
});
