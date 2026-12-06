import { describe, expect, it } from "vitest";

import { manualPermissionsSnapshot } from "@codexhost/shared-contracts";

import {
  InvalidPrivacyPaneError,
  openPrivacyPane,
  platformName,
  readPermissionsSnapshot,
} from "../src/macos-permissions.ts";

describe("console macOS permissions helper", () => {
  it("falls back to a manual snapshot when the native helper is missing", async () => {
    const snapshot = await readPermissionsSnapshot({
      platform: "darwin",
      launcherExecutable: null,
      now: () => 9,
    });
    expect(snapshot).toEqual(manualPermissionsSnapshot({ platform: "macos", checkedAt: 9 }));
    expect(platformName("linux")).toBe("linux");
  });

  it("overlays a sanitized voice last-failure without treating it as permission state", async () => {
    const snapshot = await readPermissionsSnapshot({
      platform: "darwin",
      launcherExecutable: null,
      now: () => 9,
      lastFailure: { status: "failed", reason: "pipe-closed", observedAt: 3 },
    });
    expect(snapshot.lastObservation).toEqual({
      kind: "voice-app-tools",
      status: "failed",
      reason: "pipe-closed",
      observedAt: 3,
    });
    expect(snapshot.entries.every((row) => row.state === "unknown")).toBe(true);
    expect(JSON.stringify(snapshot)).not.toMatch(/Users|transcript|session/u);
  });

  it("rejects unknown panes before opening anything", async () => {
    const open = async () => true;
    await expect(
      openPrivacyPane({
        launcherExecutable: null,
        pane: "javascript:alert(1)",
        open,
      }),
    ).rejects.toBeInstanceOf(InvalidPrivacyPaneError);
    await expect(
      openPrivacyPane({
        platform: "linux",
        launcherExecutable: null,
        pane: "screen-recording",
      }),
    ).resolves.toEqual({ pane: "screen-recording", opened: false });
  });
});
