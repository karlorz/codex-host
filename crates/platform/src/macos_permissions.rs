//! Passive macOS permission summary. A summary never requests access or opens Settings.

#[cfg(any(test, target_os = "macos"))]
use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use super::PlatformError;

#[cfg(any(test, target_os = "macos"))]
pub const CODEXHOST_BUNDLE_IDENTIFIER: &str = "com.codexhost.app";
#[cfg(any(test, target_os = "macos"))]
pub const CHATGPT_BUNDLE_IDENTIFIER: &str = "com.openai.codex";

const PANE_URLS: &[(&str, &str)] = &[
    (
        "screen-recording",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    ),
    (
        "accessibility",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    ),
    (
        "microphone",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
    ),
    (
        "camera",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
    ),
    (
        "automation",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
    ),
    (
        "files-and-folders",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
    ),
    (
        "full-disk-access",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    ),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MacosPermissionResponsible {
    Codexhost,
    Other,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MacosPermissionParentKind {
    Launchd,
    Codexhost,
    DeveloperTool,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionsProbe {
    pub responsible: MacosPermissionResponsible,
    pub observed_bundle_id: Option<String>,
    pub parent_kind: MacosPermissionParentKind,
    pub checked_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionSubject {
    pub id: &'static str,
    pub bundle_id: Option<String>,
    pub version: Option<String>,
    pub team_id: Option<String>,
    pub signature: &'static str,
    pub location: &'static str,
    pub running: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionEntry {
    pub subject: &'static str,
    pub service: &'static str,
    pub state: &'static str,
    pub source: &'static str,
    pub features: &'static [&'static str],
    pub settings_pane: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionsSnapshot {
    pub schema_version: u32,
    pub platform: &'static str,
    pub probe: MacosPermissionsProbe,
    pub subjects: Vec<MacosPermissionSubject>,
    pub entries: Vec<MacosPermissionEntry>,
    /// Always JSON null. Console overlays a sanitized voice last-failure.
    pub last_observation: (),
}

#[cfg(any(test, target_os = "macos"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessAttribution<'a> {
    pub bundle_id: Option<&'a str>,
    pub parent_kind: MacosPermissionParentKind,
}

/// Maps observed identity to a TCC subject. Terminal-spawned helpers are never codexhost.
#[cfg(any(test, target_os = "macos"))]
pub fn responsible_subject(attribution: ProcessAttribution<'_>) -> MacosPermissionResponsible {
    match (attribution.bundle_id, attribution.parent_kind) {
        (Some(CODEXHOST_BUNDLE_IDENTIFIER), MacosPermissionParentKind::Launchd)
        | (Some(CODEXHOST_BUNDLE_IDENTIFIER), MacosPermissionParentKind::Codexhost) => {
            MacosPermissionResponsible::Codexhost
        }
        (Some(_), _) => MacosPermissionResponsible::Other,
        (None, _) => MacosPermissionResponsible::Unknown,
    }
}

pub fn privacy_pane_url(pane: &str) -> Result<&'static str, PlatformError> {
    PANE_URLS
        .iter()
        .find_map(|(name, url)| (*name == pane).then_some(*url))
        .ok_or_else(|| PlatformError::Invalid(format!("unsupported privacy pane '{pane}'")))
}

pub fn open_privacy_pane(pane: &str) -> Result<(), PlatformError> {
    open_privacy_pane_with(pane, super::open_external_url)
}

pub fn open_privacy_pane_with(
    pane: &str,
    open_url: impl FnOnce(&str) -> Result<(), PlatformError>,
) -> Result<(), PlatformError> {
    let url = privacy_pane_url(pane)?;
    #[cfg(target_os = "macos")]
    {
        open_url(url)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = open_url;
        let _ = url;
        Err(PlatformError::Unsupported(
            "opening macOS Privacy settings is supported on macOS only",
        ))
    }
}

pub fn permissions_snapshot() -> MacosPermissionsSnapshot {
    #[cfg(target_os = "macos")]
    {
        macos_permissions_snapshot()
    }
    #[cfg(not(target_os = "macos"))]
    {
        unsupported_permissions_snapshot(unix_millis())
    }
}

#[cfg(not(target_os = "macos"))]
fn unsupported_permissions_snapshot(checked_at: u64) -> MacosPermissionsSnapshot {
    let platform = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    };
    snapshot_from_parts(
        platform,
        MacosPermissionsProbe {
            responsible: MacosPermissionResponsible::Unknown,
            observed_bundle_id: None,
            parent_kind: MacosPermissionParentKind::Unknown,
            checked_at,
        },
        default_subjects(None, None, None),
        SelfPreflights {
            screen_recording: None,
            accessibility: None,
        },
    )
}

struct SelfPreflights {
    screen_recording: Option<bool>,
    accessibility: Option<bool>,
}

fn measured_state(
    macos: bool,
    attributed: bool,
    value: Option<bool>,
) -> (&'static str, &'static str) {
    if !macos {
        return ("not-applicable", "manual");
    }
    match (attributed, value) {
        (true, Some(granted)) => (
            if granted { "granted" } else { "not-granted" },
            "self-preflight",
        ),
        _ => ("unknown", "manual"),
    }
}

fn snapshot_from_parts(
    platform: &'static str,
    probe: MacosPermissionsProbe,
    subjects: Vec<MacosPermissionSubject>,
    preflights: SelfPreflights,
) -> MacosPermissionsSnapshot {
    let macos = platform == "macos";
    let attributed = macos && probe.responsible == MacosPermissionResponsible::Codexhost;
    let (screen_state, screen_source) =
        measured_state(macos, attributed, preflights.screen_recording);
    let (accessibility_state, accessibility_source) =
        measured_state(macos, attributed, preflights.accessibility);
    let unknown = if macos { "unknown" } else { "not-applicable" };
    let pane = |name: &'static str| macos.then_some(name);
    MacosPermissionsSnapshot {
        schema_version: 1,
        platform,
        probe,
        subjects,
        last_observation: (),
        entries: vec![
            MacosPermissionEntry {
                subject: "chatgpt",
                service: "microphone",
                state: unknown,
                source: "manual",
                features: &["voice-audio"],
                settings_pane: pane("microphone"),
            },
            MacosPermissionEntry {
                subject: "chatgpt",
                service: "screen-recording",
                state: unknown,
                source: "manual",
                features: &["voice-screen-context"],
                settings_pane: pane("screen-recording"),
            },
            MacosPermissionEntry {
                subject: "chatgpt",
                service: "notifications",
                state: unknown,
                source: "manual",
                features: &["notifications"],
                settings_pane: None,
            },
            MacosPermissionEntry {
                subject: "chatgpt",
                service: "camera",
                state: unknown,
                source: "manual",
                features: &["camera"],
                settings_pane: pane("camera"),
            },
            MacosPermissionEntry {
                subject: "chatgpt",
                service: "automation",
                state: unknown,
                source: "manual",
                features: &["automation"],
                settings_pane: pane("automation"),
            },
            MacosPermissionEntry {
                subject: "chatgpt",
                service: "files-and-folders",
                state: unknown,
                source: "manual",
                features: &["files-and-folders"],
                settings_pane: pane("files-and-folders"),
            },
            MacosPermissionEntry {
                subject: "computer-use",
                service: "screen-recording",
                state: unknown,
                source: "manual",
                features: &["computer-use"],
                settings_pane: pane("screen-recording"),
            },
            MacosPermissionEntry {
                subject: "computer-use",
                service: "accessibility",
                state: unknown,
                source: "manual",
                features: &["computer-use"],
                settings_pane: pane("accessibility"),
            },
            MacosPermissionEntry {
                subject: "computer-use",
                service: "automation",
                state: unknown,
                source: "manual",
                features: &["automation"],
                settings_pane: pane("automation"),
            },
            MacosPermissionEntry {
                subject: "computer-use",
                service: "files-and-folders",
                state: unknown,
                source: "manual",
                features: &["files-and-folders"],
                settings_pane: pane("files-and-folders"),
            },
            MacosPermissionEntry {
                subject: "codexhost",
                service: "screen-recording",
                state: screen_state,
                source: screen_source,
                features: &["web-screenshot"],
                settings_pane: pane("screen-recording"),
            },
            MacosPermissionEntry {
                subject: "codexhost",
                service: "accessibility",
                state: accessibility_state,
                source: accessibility_source,
                features: &["host-accessibility"],
                settings_pane: pane("accessibility"),
            },
            MacosPermissionEntry {
                subject: "codexhost",
                service: "full-disk-access",
                state: unknown,
                source: "manual",
                features: &["harness-files"],
                settings_pane: pane("full-disk-access"),
            },
            MacosPermissionEntry {
                subject: "codexhost",
                service: "local-network",
                state: unknown,
                source: "manual",
                features: &["web-lan"],
                settings_pane: None,
            },
        ],
    }
}

fn default_subjects(
    chatgpt: Option<MacosPermissionSubject>,
    codexhost: Option<MacosPermissionSubject>,
    computer_use: Option<MacosPermissionSubject>,
) -> Vec<MacosPermissionSubject> {
    vec![
        chatgpt.unwrap_or_else(|| empty_subject("chatgpt")),
        codexhost.unwrap_or_else(|| empty_subject("codexhost")),
        computer_use.unwrap_or_else(|| empty_subject("computer-use")),
    ]
}

fn empty_subject(id: &'static str) -> MacosPermissionSubject {
    MacosPermissionSubject {
        id,
        bundle_id: None,
        version: None,
        team_id: None,
        signature: "unknown",
        location: "missing",
        running: None,
    }
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(any(test, target_os = "macos"))]
pub fn classify_parent_kind(
    parent_id: u32,
    parent_path: Option<&Path>,
) -> MacosPermissionParentKind {
    if parent_id <= 1 {
        return MacosPermissionParentKind::Launchd;
    }
    let Some(path) = parent_path else {
        return MacosPermissionParentKind::Unknown;
    };
    if bundle_identifier(path).as_deref() == Some(CODEXHOST_BUNDLE_IDENTIFIER) {
        return MacosPermissionParentKind::Codexhost;
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if name == "launchd" {
        return MacosPermissionParentKind::Launchd;
    }
    const DEVELOPER_TOOLS: &[&str] = &[
        "node",
        "npm",
        "npx",
        "pnpm",
        "yarn",
        "bun",
        "cargo",
        "rustc",
        "zsh",
        "bash",
        "sh",
        "fish",
        "dash",
        "csh",
        "tcsh",
        "python",
        "python3",
        "login",
        "sshd",
        "ssh",
        "terminal",
        "iterm2",
        "iterm",
        "ghostty",
        "kitty",
        "alacritty",
        "warp",
        "cursor",
        "code",
        "windsurf",
        "electron",
    ];
    if DEVELOPER_TOOLS.contains(&name.as_str()) {
        MacosPermissionParentKind::DeveloperTool
    } else {
        MacosPermissionParentKind::Unknown
    }
}

#[cfg(any(test, target_os = "macos"))]
pub fn location_class(path: &Path, home: Option<&Path>) -> &'static str {
    if path.starts_with("/Applications") {
        return "applications";
    }
    if home.is_some_and(|home| path.starts_with(home.join("Applications"))) {
        return "applications";
    }
    "other"
}

#[cfg(target_os = "macos")]
fn enclosing_app_bundle(path: &Path) -> Option<&Path> {
    path.ancestors().find(|ancestor| {
        ancestor
            .extension()
            .and_then(|extension| extension.to_str())
            == Some("app")
    })
}

#[cfg(any(test, target_os = "macos"))]
fn bundle_identifier(path: &Path) -> Option<String> {
    read_bundle_string(path, "CFBundleIdentifier")
}

#[cfg(any(test, target_os = "macos"))]
fn read_bundle_string(path: &Path, key: &str) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let bundle = enclosing_app_bundle(path)?;
        let value = plist::Value::from_file(bundle.join("Contents/Info.plist")).ok()?;
        value
            .as_dictionary()?
            .get(key)?
            .as_string()
            .filter(|text| !text.is_empty())
            .map(ToOwned::to_owned)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, key);
        None
    }
}

#[cfg(target_os = "macos")]
fn macos_permissions_snapshot() -> MacosPermissionsSnapshot {
    let executable = std::env::current_exe().ok();
    let bundle_id = executable
        .as_deref()
        .and_then(bundle_identifier)
        .filter(|id| id.len() <= 128);
    let parent_id = super::process_identity(std::process::id())
        .map(|identity| identity.parent_id)
        .unwrap_or(0);
    let parent_path = super::process_executable_path(parent_id).ok();
    let parent_kind = classify_parent_kind(parent_id, parent_path.as_deref());
    let stored_bundle = bundle_id.clone();
    let responsible = responsible_subject(ProcessAttribution {
        bundle_id: stored_bundle.as_deref(),
        parent_kind,
    });
    let attributed = responsible == MacosPermissionResponsible::Codexhost;
    let screen_recording =
        attributed.then(|| objc2_core_graphics::CGPreflightScreenCaptureAccess());
    let accessibility = attributed.then(ax_is_process_trusted);
    let chatgpt = discover_chatgpt_subject();
    let computer_use = discover_computer_use_subject();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let codexhost = MacosPermissionSubject {
        id: "codexhost",
        bundle_id: stored_bundle.clone(),
        version: Some(env!("CARGO_PKG_VERSION").to_string()),
        team_id: None,
        signature: "unknown",
        location: executable
            .as_deref()
            .map(|path| location_class(path, home.as_deref()))
            .unwrap_or("other"),
        running: None,
    };
    snapshot_from_parts(
        "macos",
        MacosPermissionsProbe {
            responsible,
            observed_bundle_id: stored_bundle,
            parent_kind,
            checked_at: unix_millis(),
        },
        default_subjects(chatgpt, Some(codexhost), computer_use),
        SelfPreflights {
            screen_recording,
            accessibility,
        },
    )
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn ax_is_process_trusted() -> bool {
    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }
    // AXIsProcessTrusted does not prompt. AXIsProcessTrustedWithOptions can.
    unsafe { AXIsProcessTrusted() != 0 }
}

#[cfg(target_os = "macos")]
fn discover_chatgpt_subject() -> Option<MacosPermissionSubject> {
    let installation = super::discover_codex_desktop().ok()?;
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let running = super::desktop_process_ids_for_installation(&installation)
        .ok()
        .map(|ids| !ids.is_empty());
    Some(MacosPermissionSubject {
        id: "chatgpt",
        bundle_id: Some(CHATGPT_BUNDLE_IDENTIFIER.to_string()),
        version: Some(installation.version),
        team_id: None,
        signature: "unknown",
        location: location_class(&installation.install_root, home.as_deref()),
        running,
    })
}

#[cfg(target_os = "macos")]
fn discover_computer_use_subject() -> Option<MacosPermissionSubject> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let bundle = home.join(".codex/computer-use/Codex Computer Use.app");
    if !bundle.exists() {
        return Some(empty_subject("computer-use"));
    }
    Some(MacosPermissionSubject {
        id: "computer-use",
        bundle_id: bundle_identifier(&bundle),
        version: read_bundle_string(&bundle, "CFBundleShortVersionString"),
        team_id: None,
        signature: "unknown",
        location: "other",
        running: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attributed_codexhost_helpers_are_the_only_trusted_subject() {
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
                parent_kind: MacosPermissionParentKind::Launchd,
            }),
            MacosPermissionResponsible::Codexhost
        );
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
                parent_kind: MacosPermissionParentKind::Codexhost,
            }),
            MacosPermissionResponsible::Codexhost
        );
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
                parent_kind: MacosPermissionParentKind::DeveloperTool,
            }),
            MacosPermissionResponsible::Other
        );
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: Some(CHATGPT_BUNDLE_IDENTIFIER),
                parent_kind: MacosPermissionParentKind::Launchd,
            }),
            MacosPermissionResponsible::Other
        );
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: None,
                parent_kind: MacosPermissionParentKind::Launchd,
            }),
            MacosPermissionResponsible::Unknown
        );
    }

    #[test]
    fn developer_tool_parents_are_not_the_packaged_app() {
        assert_eq!(
            classify_parent_kind(1, Some(Path::new("/sbin/launchd"))),
            MacosPermissionParentKind::Launchd
        );
        assert_eq!(
            classify_parent_kind(42, Some(Path::new("/usr/local/bin/node"))),
            MacosPermissionParentKind::DeveloperTool
        );
        assert_eq!(
            classify_parent_kind(42, Some(Path::new("/bin/zsh"))),
            MacosPermissionParentKind::DeveloperTool
        );
        assert_eq!(
            classify_parent_kind(
                42,
                Some(Path::new("/Applications/Notes.app/Contents/MacOS/Notes"))
            ),
            MacosPermissionParentKind::Unknown
        );
    }

    #[test]
    fn location_class_never_returns_a_path() {
        assert_eq!(
            location_class(Path::new("/Applications/ChatGPT.app"), None),
            "applications"
        );
        assert_eq!(
            location_class(
                Path::new("/Users/example/Applications/ChatGPT.app"),
                Some(Path::new("/Users/example")),
            ),
            "applications"
        );
        assert_eq!(
            location_class(Path::new("/tmp/scratch/ChatGPT.app"), None),
            "other"
        );
    }

    #[test]
    fn pane_allowlist_rejects_arbitrary_urls() {
        assert!(
            privacy_pane_url("screen-recording")
                .unwrap()
                .contains("Privacy_ScreenCapture")
        );
        assert!(privacy_pane_url("javascript:alert(1)").is_err());
        assert!(privacy_pane_url("full-disk-access").is_ok());
        assert!(privacy_pane_url("local-network").is_err());
    }

    #[test]
    fn unattributed_snapshot_does_not_publish_a_boolean_screen_grant() {
        let snapshot = snapshot_from_parts(
            "macos",
            MacosPermissionsProbe {
                responsible: MacosPermissionResponsible::Other,
                observed_bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER.to_string()),
                parent_kind: MacosPermissionParentKind::DeveloperTool,
                checked_at: 1,
            },
            default_subjects(None, None, None),
            SelfPreflights {
                screen_recording: Some(true),
                accessibility: Some(true),
            },
        );
        let screen = snapshot
            .entries
            .iter()
            .find(|entry| entry.subject == "codexhost" && entry.service == "screen-recording")
            .unwrap();
        assert_eq!(screen.state, "unknown");
        assert_eq!(screen.source, "manual");
        let accessibility = snapshot
            .entries
            .iter()
            .find(|entry| entry.subject == "codexhost" && entry.service == "accessibility")
            .unwrap();
        assert_eq!(accessibility.state, "unknown");
        assert_eq!(accessibility.source, "manual");
        assert!(
            snapshot
                .entries
                .iter()
                .filter(|entry| entry.subject != "codexhost")
                .all(|entry| entry.source == "manual" && entry.state == "unknown")
        );
        let encoded = serde_json::to_string(&snapshot).unwrap();
        assert!(encoded.contains("\"lastObservation\":null"));
        assert!(!encoded.contains("Users"));
        assert!(!encoded.contains("/Applications"));
        assert!(!encoded.contains("denied"));
    }

    #[test]
    fn attributed_preflight_is_granted_or_not_granted_never_denied() {
        let snapshot = snapshot_from_parts(
            "macos",
            MacosPermissionsProbe {
                responsible: MacosPermissionResponsible::Codexhost,
                observed_bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER.to_string()),
                parent_kind: MacosPermissionParentKind::Launchd,
                checked_at: 1,
            },
            default_subjects(None, None, None),
            SelfPreflights {
                screen_recording: Some(false),
                accessibility: Some(false),
            },
        );
        let screen = snapshot
            .entries
            .iter()
            .find(|entry| entry.subject == "codexhost" && entry.service == "screen-recording")
            .unwrap();
        assert_eq!(screen.state, "not-granted");
        assert_eq!(screen.source, "self-preflight");
        let accessibility = snapshot
            .entries
            .iter()
            .find(|entry| entry.subject == "codexhost" && entry.service == "accessibility")
            .unwrap();
        assert_eq!(accessibility.state, "not-granted");
        assert_eq!(accessibility.source, "self-preflight");
    }

    #[test]
    fn open_settings_is_not_invoked_for_unknown_panes() {
        let mut opened = false;
        let result = open_privacy_pane_with("not-a-pane", |_| {
            opened = true;
            Ok(())
        });
        assert!(result.is_err());
        assert!(!opened);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_macos_open_does_not_call_the_url_opener() {
        let mut opened = false;
        let result = open_privacy_pane_with("screen-recording", |_| {
            opened = true;
            Ok(())
        });
        assert!(result.is_err());
        assert!(!opened);
    }
}
