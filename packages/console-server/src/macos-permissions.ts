import { spawn } from "node:child_process";

import {
  isMacosPrivacyPane,
  lastObservationFromVoiceAppTools,
  macosPermissionsSnapshotSchema,
  MACOS_PRIVACY_PANE_URLS,
  manualPermissionsSnapshot,
  type MacosPermissionsSnapshot,
  type MacosPrivacyPane,
  type VoiceAppToolsDiagnostics,
} from "@codexhost/shared-contracts";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BYTES = 64 * 1024;

export function platformName(
  platform: NodeJS.Platform = process.platform,
): MacosPermissionsSnapshot["platform"] {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "unknown";
}

export async function readPermissionsSnapshot(input: {
  platform?: NodeJS.Platform;
  launcherExecutable: string | null;
  probe?: () => Promise<unknown>;
  now?: () => number;
  lastFailure?: VoiceAppToolsDiagnostics["lastFailure"];
}): Promise<MacosPermissionsSnapshot> {
  const platform = platformName(input.platform);
  const checkedAt = input.now?.() ?? Date.now();
  const fallback = () => manualPermissionsSnapshot({ platform, checkedAt });
  let snapshot: MacosPermissionsSnapshot;
  try {
    const raw = input.probe
      ? await input.probe()
      : input.launcherExecutable
        ? JSON.parse(await runLauncher(input.launcherExecutable, ["permissions-probe"]))
        : fallback();
    snapshot = macosPermissionsSnapshotSchema.parse(raw);
  } catch {
    snapshot = fallback();
  }
  if (input.lastFailure === undefined) return snapshot;
  return {
    ...snapshot,
    lastObservation: lastObservationFromVoiceAppTools(input.lastFailure),
  };
}

export async function openPrivacyPane(input: {
  platform?: NodeJS.Platform;
  launcherExecutable: string | null;
  pane: string;
  open?: (pane: MacosPrivacyPane) => Promise<boolean>;
}): Promise<{ pane: MacosPrivacyPane; opened: boolean }> {
  if (!isMacosPrivacyPane(input.pane)) {
    throw new InvalidPrivacyPaneError(input.pane);
  }
  const pane = input.pane;
  if (input.open) return { pane, opened: await input.open(pane) };
  if (input.launcherExecutable) {
    try {
      await runLauncher(input.launcherExecutable, ["open-privacy-pane", pane]);
      return { pane, opened: true };
    } catch {
      return { pane, opened: false };
    }
  }
  if ((input.platform ?? process.platform) === "darwin") {
    try {
      await runCommand("/usr/bin/open", [MACOS_PRIVACY_PANE_URLS[pane]]);
      return { pane, opened: true };
    } catch {
      return { pane, opened: false };
    }
  }
  return { pane, opened: false };
}

export class InvalidPrivacyPaneError extends Error {
  constructor(pane: string) {
    super("Unsupported privacy pane");
    this.name = "InvalidPrivacyPaneError";
    this.pane = pane;
  }
  readonly pane: string;
}

function runLauncher(executable: string, args: readonly string[]): Promise<string> {
  return runCommand(executable, args);
}

function runCommand(executable: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    const stop = (error: Error) => {
      child.kill("SIGKILL");
      reject(error);
    };
    const timeout = setTimeout(
      () => stop(new Error("native permissions helper timed out")),
      PROBE_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > PROBE_MAX_BYTES)
        stop(new Error("native permissions helper output is too large"));
    });
    child.stderr.resume();
    child.once("error", () => {
      clearTimeout(timeout);
      reject(new Error("native permissions helper is unavailable"));
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error("native permissions helper failed"));
    });
  });
}
