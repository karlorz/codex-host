import {
  displayPermissionState,
  macosPermissionsSnapshotSchema,
  type MacosPermissionEntry,
  type MacosPermissionSubject,
  type MacosPermissionsOpenSettingsResult,
  type MacosPermissionsSnapshot,
  type MacosPrivacyPane,
} from "@codexhost/shared-contracts";
import { h, button } from "../console/dom.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { permissionsMessages } from "./permissions-messages.js";
import { createPreferenceGroup, createPreferenceItem, preferenceId } from "./preference-ui.js";

export interface MacosPermissionsClient {
  read(): Promise<unknown>;
  openSettings(pane: MacosPrivacyPane): Promise<unknown>;
}

function featureTitle(
  feature: MacosPermissionEntry["features"][number] | undefined,
  m: ReturnType<typeof permissionsMessages>,
): string {
  if (feature === "voice-audio") return m.voiceAudio;
  if (feature === "voice-screen-context") return m.voiceScreen;
  if (feature === "web-screenshot") return m.webScreenshot;
  if (feature === "computer-use") return m.computerUse;
  if (feature === "harness-files") return m.harnessFiles;
  if (feature === "host-accessibility") return m.hostAccessibility;
  if (feature === "web-lan") return m.webLan;
  if (feature === "notifications") return m.notifications;
  if (feature === "camera") return m.camera;
  if (feature === "automation") return m.automation;
  if (feature === "files-and-folders") return m.filesAndFolders;
  return m.features;
}

function locationLabel(
  location: MacosPermissionSubject["location"],
  m: ReturnType<typeof permissionsMessages>,
): string {
  if (location === "applications") return m.locationApplications;
  if (location === "embedded") return m.locationEmbedded;
  if (location === "scratch") return m.locationScratch;
  if (location === "other") return m.locationOther;
  return m.locationMissing;
}

export function createMacosPermissionsPage(
  locale: string,
  client: MacosPermissionsClient,
): RendererSettingsPageDefinition {
  const m = permissionsMessages(locale);
  return Object.freeze({
    id: "macos-permissions",
    label: m.title,
    icon: "diagnose" as const,
    mount(context: RendererSettingsPageMountContext) {
      const doc = context.content.ownerDocument;
      let snapshot: MacosPermissionsSnapshot | null = null;
      let error: string | null = null;
      let busy = false;
      let opening: MacosPrivacyPane | null = null;
      let opened: MacosPrivacyPane | null = null;
      let openFailed: MacosPrivacyPane | null = null;
      let disposed = false;

      const load = async () => {
        busy = true;
        error = null;
        render();
        try {
          snapshot = macosPermissionsSnapshotSchema.parse(await client.read());
        } catch {
          snapshot = null;
          error = m.unavailable;
        } finally {
          busy = false;
          if (!disposed) render();
        }
      };

      const open = async (pane: MacosPrivacyPane) => {
        if (opening) return;
        opening = pane;
        opened = null;
        openFailed = null;
        render();
        try {
          const result = macosOpenResult(await client.openSettings(pane));
          if (result.opened) opened = pane;
          else openFailed = pane;
        } catch {
          openFailed = pane;
        } finally {
          opening = null;
          if (!disposed) render();
        }
      };

      const render = () => {
        const root = h(doc, "div", { className: "codexhost-settings-page-body" });
        root.append(
          h(doc, "h1", { className: "settings-section-label" }, m.title),
          h(doc, "p", { className: "text-settings-muted mb-4" }, m.description),
          h(doc, "p", { className: "text-settings-muted mb-4" }, m.hostHint),
          h(doc, "p", { className: "text-settings-muted mb-4" }, m.noPrompt),
          h(doc, "p", { className: "text-settings-muted mb-4" }, m.relaunchWarning),
        );
        if (busy && !snapshot) {
          root.append(h(doc, "p", {}, m.loading));
          context.content.replaceChildren(root);
          return;
        }
        if (error) {
          root.append(h(doc, "p", { className: "text-settings-danger" }, error));
          root.append(button(doc, m.retry, () => void load()));
          context.content.replaceChildren(root);
          return;
        }
        if (!snapshot) {
          context.content.replaceChildren(root);
          return;
        }
        root.append(
          h(doc, "p", { className: "text-settings-muted mb-4" }, responsibleCopy(snapshot, m)),
        );
        root.append(
          h(
            doc,
            "p",
            { className: "text-settings-muted mb-4" },
            lastObservationCopy(snapshot, m, locale),
          ),
        );
        root.append(renderApps(doc, snapshot, m));
        root.append(renderFeatures(doc, snapshot, m, opening, opened, openFailed, open));
        root.append(h(doc, "p", { className: "text-settings-muted mt-4" }, m.bridgeHint));
        root.append(h(doc, "p", { className: "text-settings-muted" }, m.fullDiskAccess));
        root.append(h(doc, "p", { className: "text-settings-muted" }, m.localNetwork));
        root.append(h(doc, "p", { className: "text-settings-muted" }, m.refreshHint));
        root.append(button(doc, m.retry, () => void load()));
        context.content.replaceChildren(root);
      };

      void load();
      return () => {
        disposed = true;
      };
    },
  });
}

function macosOpenResult(value: unknown): MacosPermissionsOpenSettingsResult {
  if (
    typeof value === "object" &&
    value !== null &&
    "opened" in value &&
    typeof (value as { opened: unknown }).opened === "boolean" &&
    "pane" in value
  ) {
    return value as MacosPermissionsOpenSettingsResult;
  }
  return { pane: "screen-recording", opened: false };
}

function responsibleCopy(
  snapshot: MacosPermissionsSnapshot,
  m: ReturnType<typeof permissionsMessages>,
): string {
  if (snapshot.probe.responsible === "codexhost") return m.responsibleCodexhost;
  if (snapshot.probe.responsible === "other") return m.responsibleOther;
  return m.responsibleUnknown;
}

function lastObservationCopy(
  snapshot: MacosPermissionsSnapshot,
  m: ReturnType<typeof permissionsMessages>,
  locale: string,
): string {
  const observation = snapshot.lastObservation;
  if (!observation) return m.lastObservationNone;
  const detail = observation.reason
    ? `${observation.status} (${observation.reason})`
    : observation.status;
  return `${m.lastObservation}: ${detail} · ${new Date(observation.observedAt).toLocaleString(locale)}`;
}

function renderApps(
  doc: Document,
  snapshot: MacosPermissionsSnapshot,
  m: ReturnType<typeof permissionsMessages>,
): HTMLElement {
  const group = createPreferenceGroup(doc, m.apps);
  const copy: Record<MacosPermissionSubject["id"], { name: string; hint: string }> = {
    chatgpt: { name: m.chatgptName, hint: m.chatgptHint },
    codexhost: { name: m.codexhostName, hint: m.codexhostHint },
    "computer-use": { name: m.computerUseName, hint: m.computerUseHint },
  };
  for (const subject of snapshot.subjects) {
    const labels = copy[subject.id];
    const running =
      subject.running === true
        ? m.running
        : subject.running === false
          ? m.notRunning
          : m.runningUnknown;
    const item = createPreferenceItem(doc, {
      title: labels.name,
      description: [
        labels.hint,
        subject.bundleId ?? m.missing,
        locationLabel(subject.location, m),
        running,
        subject.version ? `v${subject.version}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      controlId: preferenceId(`permissions-${subject.id}`),
    });
    group.card.append(item.item);
  }
  return group.group;
}

function renderFeatures(
  doc: Document,
  snapshot: MacosPermissionsSnapshot,
  m: ReturnType<typeof permissionsMessages>,
  opening: MacosPrivacyPane | null,
  opened: MacosPrivacyPane | null,
  openFailed: MacosPrivacyPane | null,
  open: (pane: MacosPrivacyPane) => void,
): HTMLElement {
  const group = createPreferenceGroup(doc, m.features);
  for (const entry of snapshot.entries) {
    const display = displayPermissionState(entry, snapshot.probe);
    const title = featureTitle(entry.features[0], m);
    const stateLabel =
      display === "granted"
        ? m.stateGranted
        : display === "not-granted"
          ? m.stateNotGranted
          : display === "not-applicable"
            ? m.stateNotApplicable
            : m.stateUnknown;
    const fallback = entry.settingsPane ? `${m.fallbackPrefix} ${m.panes[entry.settingsPane]}` : "";
    const notice =
      opened != null && opened === entry.settingsPane
        ? m.opened
        : openFailed != null && openFailed === entry.settingsPane
          ? m.openFailed
          : "";
    const item = createPreferenceItem(doc, {
      title,
      description: [subjectName(entry.subject, m), stateLabel, notice, fallback]
        .filter(Boolean)
        .join(" · "),
      controlId: preferenceId(`permissions-feature-${entry.subject}-${entry.service}`),
    });
    item.item.className = `${item.item.className} codexhost-permissions-feature-row`;
    if (entry.settingsPane && snapshot.platform === "macos") {
      const pane = entry.settingsPane;
      const control = button(doc, opening === pane ? m.opening : m.open, () => open(pane));
      if (opening) control.disabled = true;
      item.item.append(control);
    }
    group.card.append(item.item);
  }
  return group.group;
}

function subjectName(
  subject: MacosPermissionEntry["subject"],
  m: ReturnType<typeof permissionsMessages>,
): string {
  if (subject === "chatgpt") return m.chatgptName;
  if (subject === "computer-use") return m.computerUseName;
  return m.codexhostName;
}
