import { describe, expect, it } from "vitest";

import {
  displayPermissionState,
  lastObservationFromVoiceAppTools,
  macosPermissionsOpenSettingsRequestSchema,
  macosPermissionsSnapshotSchema,
  MACOS_PRIVACY_PANE_URLS,
  manualPermissionsSnapshot,
  type MacosPermissionEntry,
  type MacosPermissionsProbe,
} from "@codexhost/shared-contracts";

function entry(
  override: Partial<MacosPermissionEntry> & Pick<MacosPermissionEntry, "subject" | "service">,
): MacosPermissionEntry {
  return {
    state: "unknown",
    source: "manual",
    features: [],
    settingsPane: null,
    ...override,
  };
}

const attributed: MacosPermissionsProbe = {
  responsible: "codexhost",
  observedBundleId: "com.codexhost.app",
  parentKind: "launchd",
  checkedAt: 1,
};

describe("macos permissions contract", () => {
  it("builds a path-free manual snapshot and rejects unknown panes", () => {
    const snapshot = manualPermissionsSnapshot({ platform: "macos", checkedAt: 7 });
    expect(macosPermissionsSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(JSON.stringify(snapshot)).not.toMatch(/[/\\]|Users|home/u);
    expect(snapshot.entries.every((row) => row.state === "unknown")).toBe(true);
    expect(snapshot.entries.some((row) => row.service === "accessibility")).toBe(true);
    expect(snapshot.entries.some((row) => row.service === "camera")).toBe(true);
    expect(snapshot.entries.some((row) => row.service === "automation")).toBe(true);
    expect(snapshot.entries.some((row) => row.service === "files-and-folders")).toBe(true);
    expect(snapshot.entries.some((row) => row.subject === "chatgpt")).toBe(true);
    expect(snapshot.entries.some((row) => row.subject === "computer-use")).toBe(true);
    expect(
      macosPermissionsOpenSettingsRequestSchema.safeParse({ pane: "screen-recording" }).success,
    ).toBe(true);
    expect(
      macosPermissionsOpenSettingsRequestSchema.safeParse({ pane: "local-network" }).success,
    ).toBe(false);
    expect(MACOS_PRIVACY_PANE_URLS["screen-recording"]).toContain("Privacy_ScreenCapture");
    expect(snapshot.lastObservation).toBeNull();
  });

  it("maps a voice last-failure as a historical observation, never as permission state", () => {
    expect(lastObservationFromVoiceAppTools(null)).toBeNull();
    const observation = lastObservationFromVoiceAppTools({
      status: "failed",
      reason: "pipe-closed",
      observedAt: 9,
    });
    expect(observation).toEqual({
      kind: "voice-app-tools",
      status: "failed",
      reason: "pipe-closed",
      observedAt: 9,
    });
    expect(JSON.stringify(observation)).not.toMatch(/[/\\]|Users|home|transcript|session/u);
  });

  it("marks non-macOS rows not-applicable", () => {
    const snapshot = manualPermissionsSnapshot({ platform: "linux", checkedAt: 1 });
    expect(snapshot.entries.every((row) => row.state === "not-applicable")).toBe(true);
    expect(snapshot.entries.every((row) => row.settingsPane === null)).toBe(true);
  });

  it("never displays ChatGPT or Computer Use preflight as granted or not-granted", () => {
    for (const subject of ["chatgpt", "computer-use"] as const) {
      expect(
        displayPermissionState(
          entry({
            subject,
            service: "screen-recording",
            state: "granted",
            source: "self-preflight",
          }),
          attributed,
        ),
      ).toBe("unknown");
    }
  });

  it("treats an unattributed or foreign-process preflight as unknown", () => {
    const measured = entry({
      subject: "codexhost",
      service: "screen-recording",
      state: "granted",
      source: "self-preflight",
    });
    expect(displayPermissionState(measured, { ...attributed, responsible: "other" })).toBe(
      "unknown",
    );
    expect(displayPermissionState(measured, { ...attributed, responsible: "unknown" })).toBe(
      "unknown",
    );
    expect(displayPermissionState({ ...measured, source: "manual" }, attributed)).toBe("unknown");
  });

  it("surfaces granted and not-granted only for attributed codexhost self-preflight", () => {
    expect(
      displayPermissionState(
        entry({
          subject: "codexhost",
          service: "screen-recording",
          state: "granted",
          source: "self-preflight",
        }),
        attributed,
      ),
    ).toBe("granted");
    expect(
      displayPermissionState(
        entry({
          subject: "codexhost",
          service: "accessibility",
          state: "not-granted",
          source: "self-preflight",
        }),
        attributed,
      ),
    ).toBe("not-granted");
  });
});
