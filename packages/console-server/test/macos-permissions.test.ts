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
