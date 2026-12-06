import { z } from "zod";

import { voiceAppToolsEventSchema } from "./voice-settings.js";

/** Console / Host permission summary. Never includes paths, pixels, or transcripts. */
export const MACOS_PERMISSIONS_SCHEMA_VERSION = 1 as const;
export const MACOS_PERMISSIONS_METHOD = "codexhost/macos/permissions";
export const MACOS_OPEN_PRIVACY_PANE_METHOD = "codexhost/macos/open-privacy-pane";

export const MACOS_PERMISSION_SUBJECT_IDS = ["chatgpt", "codexhost", "computer-use"] as const;
export type MacosPermissionSubjectId = (typeof MACOS_PERMISSION_SUBJECT_IDS)[number];

export const MACOS_PERMISSION_SERVICES = [
  "screen-recording",
  "accessibility",
  "microphone",
  "camera",
  "automation",
  "files-and-folders",
  "full-disk-access",
  "local-network",
  "notifications",
] as const;
export type MacosPermissionService = (typeof MACOS_PERMISSION_SERVICES)[number];

export const MACOS_PERMISSION_STATES = [
  "granted",
  "not-granted",
  "unknown",
  "not-applicable",
] as const;
export type MacosPermissionState = (typeof MACOS_PERMISSION_STATES)[number];

export const MACOS_PERMISSION_SOURCES = ["self-preflight", "manual"] as const;
export type MacosPermissionSource = (typeof MACOS_PERMISSION_SOURCES)[number];

export const MACOS_PERMISSION_FEATURES = [
  "voice-audio",
  "voice-screen-context",
  "web-screenshot",
  "computer-use",
  "harness-files",
  "host-accessibility",
  "web-lan",
  "notifications",
  "camera",
  "automation",
  "files-and-folders",
] as const;
export type MacosPermissionFeature = (typeof MACOS_PERMISSION_FEATURES)[number];

export const MACOS_PRIVACY_PANES = [
  "screen-recording",
  "accessibility",
  "microphone",
  "camera",
  "automation",
  "files-and-folders",
  "full-disk-access",
] as const;
export type MacosPrivacyPane = (typeof MACOS_PRIVACY_PANES)[number];

/**
 * System Settings URLs opened only after a user click. Screen Recording is the
 * production screenshot URL. The others are widely used and not Apple-documented.
 */
export const MACOS_PRIVACY_PANE_URLS = {
  "screen-recording":
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  camera: "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  "files-and-folders":
    "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
  "full-disk-access": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
} as const satisfies Record<MacosPrivacyPane, string>;

export const macosPrivacyPaneSchema = z.enum(MACOS_PRIVACY_PANES);
export const macosPermissionsOpenSettingsRequestSchema = z.strictObject({
  pane: macosPrivacyPaneSchema,
});
export type MacosPermissionsOpenSettingsRequest = z.infer<
  typeof macosPermissionsOpenSettingsRequestSchema
>;
export const macosPermissionsOpenSettingsResultSchema = z.strictObject({
  pane: macosPrivacyPaneSchema,
  opened: z.boolean(),
});
export type MacosPermissionsOpenSettingsResult = z.infer<
  typeof macosPermissionsOpenSettingsResultSchema
>;

export const macosPermissionSubjectSchema = z.strictObject({
  id: z.enum(MACOS_PERMISSION_SUBJECT_IDS),
  bundleId: z.string().max(128).nullable(),
  version: z.string().max(64).nullable(),
  teamId: z.string().max(32).nullable(),
  signature: z.enum(["developer-id", "adhoc", "unknown"]),
  location: z.enum(["applications", "embedded", "scratch", "other", "missing"]),
  running: z.boolean().nullable(),
});
export type MacosPermissionSubject = z.infer<typeof macosPermissionSubjectSchema>;

export const macosPermissionEntrySchema = z.strictObject({
  subject: z.enum(MACOS_PERMISSION_SUBJECT_IDS),
  service: z.enum(MACOS_PERMISSION_SERVICES),
  state: z.enum(MACOS_PERMISSION_STATES),
  source: z.enum(MACOS_PERMISSION_SOURCES),
  features: z.array(z.enum(MACOS_PERMISSION_FEATURES)).max(8),
  settingsPane: macosPrivacyPaneSchema.nullable(),
});
export type MacosPermissionEntry = z.infer<typeof macosPermissionEntrySchema>;

export const macosPermissionsProbeSchema = z.strictObject({
  responsible: z.enum(["codexhost", "other", "unknown"]),
  observedBundleId: z.string().max(128).nullable(),
  parentKind: z.enum(["launchd", "codexhost", "developer-tool", "unknown"]),
  checkedAt: z.number().int().nonnegative(),
});
export type MacosPermissionsProbe = z.infer<typeof macosPermissionsProbeSchema>;

/** Historical voice-bridge failure. Never current permission state, paths, or pixels. */
export const macosPermissionsLastObservationSchema = voiceAppToolsEventSchema.extend({
  kind: z.literal("voice-app-tools"),
});
export type MacosPermissionsLastObservation = z.infer<typeof macosPermissionsLastObservationSchema>;

export function lastObservationFromVoiceAppTools(
  lastFailure: z.infer<typeof voiceAppToolsEventSchema> | null | undefined,
): MacosPermissionsLastObservation | null {
  if (!lastFailure) return null;
  return {
    kind: "voice-app-tools",
    status: lastFailure.status,
    reason: lastFailure.reason,
    observedAt: lastFailure.observedAt,
  };
}

export const macosPermissionsSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(MACOS_PERMISSIONS_SCHEMA_VERSION),
  platform: z.enum(["macos", "windows", "linux", "unknown"]),
  probe: macosPermissionsProbeSchema,
  subjects: z.array(macosPermissionSubjectSchema).max(3),
  entries: z.array(macosPermissionEntrySchema).max(32),
  lastObservation: macosPermissionsLastObservationSchema.nullable().default(null),
});
export type MacosPermissionsSnapshot = z.infer<typeof macosPermissionsSnapshotSchema>;

const MANUAL_ROWS: ReadonlyArray<{
  subject: MacosPermissionSubjectId;
  service: MacosPermissionService;
  features: MacosPermissionFeature[];
  settingsPane: MacosPrivacyPane | null;
  macosOnly: boolean;
}> = [
  {
    subject: "chatgpt",
    service: "microphone",
    features: ["voice-audio"],
    settingsPane: "microphone",
    macosOnly: true,
  },
  {
    subject: "chatgpt",
    service: "screen-recording",
    features: ["voice-screen-context"],
    settingsPane: "screen-recording",
    macosOnly: true,
  },
  {
    subject: "chatgpt",
    service: "notifications",
    features: ["notifications"],
    settingsPane: null,
    macosOnly: true,
  },
  {
    subject: "chatgpt",
    service: "camera",
    features: ["camera"],
    settingsPane: "camera",
    macosOnly: true,
  },
  {
    subject: "chatgpt",
    service: "automation",
    features: ["automation"],
    settingsPane: "automation",
    macosOnly: true,
  },
  {
    subject: "chatgpt",
    service: "files-and-folders",
    features: ["files-and-folders"],
    settingsPane: "files-and-folders",
    macosOnly: true,
  },
  {
    subject: "computer-use",
    service: "screen-recording",
    features: ["computer-use"],
    settingsPane: "screen-recording",
    macosOnly: true,
  },
  {
    subject: "computer-use",
    service: "accessibility",
    features: ["computer-use"],
    settingsPane: "accessibility",
    macosOnly: true,
  },
  {
    subject: "computer-use",
    service: "automation",
    features: ["automation"],
    settingsPane: "automation",
    macosOnly: true,
  },
  {
    subject: "computer-use",
    service: "files-and-folders",
    features: ["files-and-folders"],
    settingsPane: "files-and-folders",
    macosOnly: true,
  },
  {
    subject: "codexhost",
    service: "screen-recording",
    features: ["web-screenshot"],
    settingsPane: "screen-recording",
    macosOnly: true,
  },
  {
    subject: "codexhost",
    service: "accessibility",
    features: ["host-accessibility"],
    settingsPane: "accessibility",
    macosOnly: true,
  },
  {
    subject: "codexhost",
    service: "full-disk-access",
    features: ["harness-files"],
    settingsPane: "full-disk-access",
    macosOnly: true,
  },
  {
    subject: "codexhost",
    service: "local-network",
    features: ["web-lan"],
    settingsPane: null,
    macosOnly: true,
  },
];

function emptySubject(id: MacosPermissionSubjectId): MacosPermissionSubject {
  return {
    id,
    bundleId: null,
    version: null,
    teamId: null,
    signature: "unknown",
    location: "missing",
    running: null,
  };
}

/** Snapshot with no OS probe. Used when the native helper is missing or not macOS. */
export function manualPermissionsSnapshot(input: {
  platform: MacosPermissionsSnapshot["platform"];
  checkedAt: number;
}): MacosPermissionsSnapshot {
  const macos = input.platform === "macos";
  return {
    schemaVersion: MACOS_PERMISSIONS_SCHEMA_VERSION,
    platform: input.platform,
    probe: {
      responsible: "unknown",
      observedBundleId: null,
      parentKind: "unknown",
      checkedAt: input.checkedAt,
    },
    subjects: [emptySubject("chatgpt"), emptySubject("codexhost"), emptySubject("computer-use")],
    lastObservation: null,
    entries: MANUAL_ROWS.map((row) => ({
      subject: row.subject,
      service: row.service,
      state: macos && row.macosOnly ? "unknown" : "not-applicable",
      source: "manual",
      features: [...row.features],
      settingsPane: macos ? row.settingsPane : null,
    })),
  };
}

/**
 * UI/export display state. ChatGPT and Computer Use stay unknown. A self-preflight
 * counts only when this checking process is attributed to codexhost.
 */
export function displayPermissionState(
  entry: MacosPermissionEntry,
  probe: MacosPermissionsProbe,
): MacosPermissionState {
  if (entry.state === "not-applicable") return "not-applicable";
  if (entry.subject !== "codexhost") return "unknown";
  if (entry.source !== "self-preflight") return "unknown";
  if (probe.responsible !== "codexhost") return "unknown";
  if (entry.state === "granted" || entry.state === "not-granted") return entry.state;
  return "unknown";
}

export function isMacosPrivacyPane(value: string): value is MacosPrivacyPane {
  return (MACOS_PRIVACY_PANES as readonly string[]).includes(value);
}
