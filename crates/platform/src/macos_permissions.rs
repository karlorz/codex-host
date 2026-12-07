//! Passive macOS permission summary. A summary never requests access or opens Settings.

#[cfg(any(test, target_os = "macos"))]
use std::path::Path;
#[cfg(any(test, target_os = "macos"))]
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
        // An unreadable chain proves nothing about the process macOS charges.
        (Some(_), MacosPermissionParentKind::Unknown) | (None, _) => {
            MacosPermissionResponsible::Unknown
        }
        (Some(_), _) => MacosPermissionResponsible::Other,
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

/// One process above the probe. `bundle_id` is read from the enclosing app
/// bundle when one exists, so a bundled helper keeps its app identity.
#[cfg(any(test, target_os = "macos"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessAncestor<'a> {
    pub id: u32,
    pub path: Option<&'a Path>,
    pub bundle_id: Option<&'a str>,
}

#[cfg(any(test, target_os = "macos"))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct OwnedProcessAncestor {
    id: u32,
    path: Option<PathBuf>,
    bundle_id: Option<String>,
}

/// Ancestors inspected before the launch chain counts as unknown.
#[cfg(any(test, target_os = "macos"))]
const MAX_ANCESTRY_DEPTH: usize = 8;

/// The Console server detaches from its launcher, so the probe cannot recover
/// the launch origin from its own parent chain. The launcher records the origin
/// it observed before spawning the Console in this environment variable.
pub const PERMISSIONS_LAUNCH_ORIGIN_ENV: &str = "CODEXHOST_PERMISSIONS_LAUNCH_ORIGIN";

#[cfg(any(test, target_os = "macos"))]
pub fn classify_ancestor(ancestor: ProcessAncestor<'_>) -> MacosPermissionParentKind {
    // A failed libproc lookup reports parent 0; only PID 1 is launchd.
    if ancestor.id == 0 {
        return MacosPermissionParentKind::Unknown;
    }
    if ancestor.id == 1 {
        return MacosPermissionParentKind::Launchd;
    }
    if ancestor.bundle_id == Some(CODEXHOST_BUNDLE_IDENTIFIER) {
        return MacosPermissionParentKind::Codexhost;
    }
    let Some(path) = ancestor.path else {
        return MacosPermissionParentKind::Unknown;
    };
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

/// Only a chain that reaches launchd through the packaged app's own processes
/// is codexhost. A terminal, developer tool, another app, or missing metadata
/// is never attributed from bundle placement alone.
#[cfg(any(test, target_os = "macos"))]
pub fn classify_ancestry(ancestors: &[ProcessAncestor<'_>]) -> MacosPermissionParentKind {
    for ancestor in ancestors {
        match classify_ancestor(*ancestor) {
            MacosPermissionParentKind::Codexhost => {}
            MacosPermissionParentKind::Launchd => return MacosPermissionParentKind::Launchd,
            MacosPermissionParentKind::DeveloperTool => {
                return MacosPermissionParentKind::DeveloperTool;
            }
            MacosPermissionParentKind::Unknown => return MacosPermissionParentKind::Unknown,
        }
    }
    // A chain that ends before launchd proves nothing about the launch source.
    MacosPermissionParentKind::Unknown
}

/// A detached Console server keeps its bundled Node as the probe parent, so a
/// missing origin record cannot be replaced by walking the chain.
#[cfg(any(test, target_os = "macos"))]
fn classify_probe_ancestry(ancestry: &[ProcessAncestor<'_>]) -> MacosPermissionParentKind {
    let console_server_parent = ancestry.first().is_some_and(|ancestor| {
        ancestor.bundle_id == Some(CODEXHOST_BUNDLE_IDENTIFIER)
            && ancestor
                .path
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                == Some("node")
    });
    if console_server_parent {
        return MacosPermissionParentKind::Unknown;
    }
    classify_ancestry(ancestry)
}

/// Reads a bounded parent chain. `inspect` returns the parent ID, executable
/// path, and enclosing bundle ID, or None when the identity cannot be read.
#[cfg(any(test, target_os = "macos"))]
fn collect_ancestry(
    start_id: u32,
    max_depth: usize,
    mut inspect: impl FnMut(u32) -> Option<(u32, Option<PathBuf>, Option<String>)>,
) -> Vec<OwnedProcessAncestor> {
    let mut ancestors = Vec::new();
    let mut current = start_id;
    let mut seen = std::collections::HashSet::from([start_id]);
    while ancestors.len() < max_depth {
        let Some((parent_id, path, bundle_id)) = inspect(current) else {
            break;
        };
        if parent_id == 0 {
            // Record the failed lookup so the classifier reports Unknown.
            ancestors.push(OwnedProcessAncestor {
                id: 0,
                path: None,
                bundle_id: None,
            });
            break;
        }
        if parent_id == current || !seen.insert(parent_id) {
            break;
        }
        ancestors.push(OwnedProcessAncestor {
            id: parent_id,
            path,
            bundle_id,
        });
        if parent_id == 1 {
            break;
        }
        current = parent_id;
    }
    ancestors
}

#[cfg(any(test, target_os = "macos"))]
fn launch_origin_name(kind: MacosPermissionParentKind) -> &'static str {
    match kind {
        MacosPermissionParentKind::Launchd => "launchd",
        MacosPermissionParentKind::Codexhost => "codexhost",
        MacosPermissionParentKind::DeveloperTool => "developer-tool",
        MacosPermissionParentKind::Unknown => "unknown",
    }
}

#[cfg(any(test, target_os = "macos"))]
fn parse_launch_origin(value: &str) -> Option<MacosPermissionParentKind> {
    match value {
        "launchd" => Some(MacosPermissionParentKind::Launchd),
        "codexhost" => Some(MacosPermissionParentKind::Codexhost),
        "developer-tool" => Some(MacosPermissionParentKind::DeveloperTool),
        "unknown" => Some(MacosPermissionParentKind::Unknown),
        _ => None,
    }
}

/// Resolves the launch origin the launcher recorded, falling back to the
/// probe's own bounded ancestry only when no valid origin was inherited.
#[cfg(any(test, target_os = "macos"))]
fn resolve_parent_kind(
    inherited: Option<&str>,
    ancestry: impl FnOnce() -> MacosPermissionParentKind,
) -> MacosPermissionParentKind {
    inherited
        .and_then(parse_launch_origin)
        .unwrap_or_else(ancestry)
}

/// Keeps an inherited origin across a launcher started by the Console server;
/// otherwise records the launcher's own observed ancestry.
#[cfg(any(test, target_os = "macos"))]
fn launch_origin_from(
    inherited: Option<&str>,
    ancestry: impl FnOnce() -> MacosPermissionParentKind,
) -> &'static str {
    inherited
        .and_then(parse_launch_origin)
        .map(launch_origin_name)
        .unwrap_or_else(|| launch_origin_name(ancestry()))
}

/// A `launchd` result reached through a codexhost process is ambiguous: that
/// process may be a detached Console or Host whose own launch source is no
/// longer visible. Only a chain whose first ancestor is `launchd` records it.
#[cfg(any(test, target_os = "macos"))]
fn classify_launch_origin_ancestry(ancestry: &[ProcessAncestor<'_>]) -> MacosPermissionParentKind {
    let kind = classify_ancestry(ancestry);
    if kind == MacosPermissionParentKind::Launchd
        && ancestry
            .iter()
            .any(|ancestor| ancestor.bundle_id == Some(CODEXHOST_BUNDLE_IDENTIFIER))
    {
        return MacosPermissionParentKind::Unknown;
    }
    kind
}

/// The launch origin recorded for the processes this launcher starts.
#[cfg(any(test, target_os = "macos"))]
fn launch_origin_from_ancestry(
    inherited: Option<&str>,
    ancestry: &[ProcessAncestor<'_>],
) -> &'static str {
    launch_origin_from(inherited, || classify_launch_origin_ancestry(ancestry))
}

/// Launch origin of the current process. The Console server detaches from its
/// launcher, so this must be recorded before the Console is spawned.
pub fn permissions_launch_origin() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        let inherited = std::env::var(PERMISSIONS_LAUNCH_ORIGIN_ENV).ok();
        let observed = observed_ancestry();
        let ancestry = borrow_ancestry(&observed);
        launch_origin_from_ancestry(inherited.as_deref(), &ancestry)
    }
    #[cfg(not(target_os = "macos"))]
    {
        "unknown"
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
fn observed_ancestry() -> Vec<OwnedProcessAncestor> {
    collect_ancestry(std::process::id(), MAX_ANCESTRY_DEPTH, |process_id| {
        let parent_id = super::process_identity(process_id).ok()?.parent_id;
        if parent_id == 0 {
            return Some((0, None, None));
        }
        let path = if parent_id == 1 {
            None
        } else {
            super::process_executable_path(parent_id).ok()
        };
        let bundle_id = path.as_deref().and_then(bundle_identifier);
        Some((parent_id, path, bundle_id))
    })
}

#[cfg(target_os = "macos")]
fn borrow_ancestry(ancestry: &[OwnedProcessAncestor]) -> Vec<ProcessAncestor<'_>> {
    ancestry
        .iter()
        .map(|ancestor| ProcessAncestor {
            id: ancestor.id,
            path: ancestor.path.as_deref(),
            bundle_id: ancestor.bundle_id.as_deref(),
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn classify_owned_probe_ancestry(ancestry: &[OwnedProcessAncestor]) -> MacosPermissionParentKind {
    classify_probe_ancestry(&borrow_ancestry(ancestry))
}

#[cfg(target_os = "macos")]
fn macos_permissions_snapshot() -> MacosPermissionsSnapshot {
    let executable = std::env::current_exe().ok();
    let bundle_id = executable
        .as_deref()
        .and_then(bundle_identifier)
        .filter(|id| id.len() <= 128);
    let inherited_origin = std::env::var(PERMISSIONS_LAUNCH_ORIGIN_ENV).ok();
    let parent_kind = resolve_parent_kind(inherited_origin.as_deref(), || {
        classify_owned_probe_ancestry(&observed_ancestry())
    });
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
                bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
                parent_kind: MacosPermissionParentKind::Unknown,
            }),
            MacosPermissionResponsible::Unknown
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
            classify_ancestor(ProcessAncestor {
                id: 1,
                path: Some(Path::new("/sbin/launchd")),
                bundle_id: None,
            }),
            MacosPermissionParentKind::Launchd
        );
        assert_eq!(
            classify_ancestor(ProcessAncestor {
                id: 42,
                path: Some(Path::new("/usr/local/bin/node")),
                bundle_id: None,
            }),
            MacosPermissionParentKind::DeveloperTool
        );
        assert_eq!(
            classify_ancestor(ProcessAncestor {
                id: 42,
                path: Some(Path::new("/bin/zsh")),
                bundle_id: None,
            }),
            MacosPermissionParentKind::DeveloperTool
        );
        assert_eq!(
            classify_ancestor(ProcessAncestor {
                id: 42,
                path: Some(Path::new("/Applications/Notes.app/Contents/MacOS/Notes")),
                bundle_id: Some("com.apple.Notes"),
            }),
            MacosPermissionParentKind::Unknown
        );
    }

    fn app_ancestor(id: u32, path: &'static str) -> ProcessAncestor<'static> {
        ProcessAncestor {
            id,
            path: Some(Path::new(path)),
            bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
        }
    }

    fn terminal_ancestor(id: u32, path: &'static str) -> ProcessAncestor<'static> {
        ProcessAncestor {
            id,
            path: Some(Path::new(path)),
            bundle_id: Some("com.apple.Terminal"),
        }
    }

    #[test]
    fn bundled_node_intermediary_does_not_hide_a_terminal_launch() {
        let ancestry = [
            app_ancestor(
                42,
                "/Applications/codexhost.app/Contents/Resources/runtime/node",
            ),
            app_ancestor(41, "/Applications/codexhost.app/Contents/MacOS/codexhost"),
            ProcessAncestor {
                id: 40,
                path: Some(Path::new("/bin/zsh")),
                bundle_id: None,
            },
            terminal_ancestor(
                39,
                "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
            ),
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        assert_eq!(
            classify_ancestry(&ancestry),
            MacosPermissionParentKind::DeveloperTool
        );
        assert_eq!(
            classify_probe_ancestry(&ancestry),
            MacosPermissionParentKind::Unknown
        );
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
                parent_kind: classify_probe_ancestry(&ancestry),
            }),
            MacosPermissionResponsible::Unknown
        );
    }

    #[test]
    fn recorded_launchd_origin_is_attributed_to_codexhost() {
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
                parent_kind: resolve_parent_kind(Some("launchd"), || {
                    panic!("the recorded origin must be used")
                }),
            }),
            MacosPermissionResponsible::Codexhost
        );
    }

    #[test]
    fn detached_console_chain_without_an_origin_record_is_unknown() {
        let detached = [
            app_ancestor(
                42,
                "/Applications/codexhost.app/Contents/Resources/runtime/node",
            ),
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        assert_eq!(
            classify_ancestry(&detached),
            MacosPermissionParentKind::Launchd
        );
        assert_eq!(
            classify_probe_ancestry(&detached),
            MacosPermissionParentKind::Unknown
        );
        let direct = [
            app_ancestor(41, "/Applications/codexhost.app/Contents/MacOS/codexhost"),
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        assert_eq!(
            classify_probe_ancestry(&direct),
            MacosPermissionParentKind::Launchd
        );
    }

    #[test]
    fn missing_process_metadata_leaves_attribution_unknown() {
        let ancestry = [
            app_ancestor(
                42,
                "/Applications/codexhost.app/Contents/Resources/runtime/node",
            ),
            ProcessAncestor {
                id: 41,
                path: None,
                bundle_id: None,
            },
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        assert_eq!(
            classify_ancestry(&ancestry),
            MacosPermissionParentKind::Unknown
        );
        assert_eq!(
            responsible_subject(ProcessAttribution {
                bundle_id: Some(CODEXHOST_BUNDLE_IDENTIFIER),
                parent_kind: classify_ancestry(&ancestry),
            }),
            MacosPermissionResponsible::Unknown
        );
    }

    #[test]
    fn parent_zero_is_a_failed_lookup_and_parent_one_is_launchd() {
        let failed = ProcessAncestor {
            id: 0,
            path: None,
            bundle_id: None,
        };
        let launchd = ProcessAncestor {
            id: 1,
            path: None,
            bundle_id: None,
        };
        assert_eq!(
            classify_ancestor(failed),
            MacosPermissionParentKind::Unknown
        );
        assert_eq!(
            classify_ancestor(launchd),
            MacosPermissionParentKind::Launchd
        );
        assert_eq!(
            classify_ancestry(&[failed]),
            MacosPermissionParentKind::Unknown
        );
        assert_eq!(
            classify_ancestry(&[launchd]),
            MacosPermissionParentKind::Launchd
        );
    }

    #[test]
    fn ancestry_walk_stops_at_launchd_and_records_failed_parents() {
        let ancestry = collect_ancestry(50, MAX_ANCESTRY_DEPTH, |process_id| match process_id {
            50 => Some((
                41,
                Some(PathBuf::from(
                    "/Applications/codexhost.app/Contents/MacOS/codexhost",
                )),
                Some(CODEXHOST_BUNDLE_IDENTIFIER.to_string()),
            )),
            41 => Some((1, None, None)),
            _ => None,
        });
        assert_eq!(
            ancestry
                .iter()
                .map(|ancestor| ancestor.id)
                .collect::<Vec<_>>(),
            vec![41, 1]
        );

        let failed = collect_ancestry(50, MAX_ANCESTRY_DEPTH, |_| Some((0, None, None)));
        assert_eq!(
            failed
                .iter()
                .map(|ancestor| ancestor.id)
                .collect::<Vec<_>>(),
            vec![0]
        );

        let unreadable = collect_ancestry(50, MAX_ANCESTRY_DEPTH, |_| None);
        assert!(unreadable.is_empty());
    }

    #[test]
    fn ancestry_walk_is_bounded_and_never_infers_codexhost() {
        let mut next = 100;
        let ancestry = collect_ancestry(50, 3, |_| {
            next += 1;
            Some((
                next,
                Some(PathBuf::from(
                    "/Applications/codexhost.app/Contents/Resources/runtime/node",
                )),
                Some(CODEXHOST_BUNDLE_IDENTIFIER.to_string()),
            ))
        });
        assert_eq!(ancestry.len(), 3);
        let borrowed: Vec<ProcessAncestor<'_>> = ancestry
            .iter()
            .map(|ancestor| ProcessAncestor {
                id: ancestor.id,
                path: ancestor.path.as_deref(),
                bundle_id: ancestor.bundle_id.as_deref(),
            })
            .collect();
        assert_eq!(
            classify_ancestry(&borrowed),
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
    fn inherited_launch_origin_wins_over_a_detached_probe_chain() {
        assert_eq!(
            resolve_parent_kind(Some("developer-tool"), || {
                MacosPermissionParentKind::Launchd
            }),
            MacosPermissionParentKind::DeveloperTool
        );
        assert_eq!(
            resolve_parent_kind(Some("launchd"), || MacosPermissionParentKind::DeveloperTool),
            MacosPermissionParentKind::Launchd
        );
        assert_eq!(
            resolve_parent_kind(Some("unknown"), || MacosPermissionParentKind::Launchd),
            MacosPermissionParentKind::Unknown
        );
        assert_eq!(
            resolve_parent_kind(Some("not-an-origin"), || MacosPermissionParentKind::Launchd),
            MacosPermissionParentKind::Launchd
        );
        assert_eq!(
            resolve_parent_kind(None, || MacosPermissionParentKind::DeveloperTool),
            MacosPermissionParentKind::DeveloperTool
        );
        for (name, expected) in [
            ("launchd", MacosPermissionParentKind::Launchd),
            ("codexhost", MacosPermissionParentKind::Codexhost),
            ("developer-tool", MacosPermissionParentKind::DeveloperTool),
            ("unknown", MacosPermissionParentKind::Unknown),
        ] {
            assert_eq!(parse_launch_origin(name), Some(expected));
            assert_eq!(launch_origin_name(expected), name);
        }
        assert_eq!(parse_launch_origin(""), None);
        assert_eq!(
            launch_origin_from(Some("developer-tool"), || {
                panic!("the inherited origin must win")
            }),
            "developer-tool"
        );
        assert_eq!(
            launch_origin_from(None, || MacosPermissionParentKind::Launchd),
            "launchd"
        );
        assert_eq!(
            launch_origin_from(Some("bogus"), || MacosPermissionParentKind::DeveloperTool),
            "developer-tool"
        );
    }

    #[test]
    fn launcher_records_unknown_for_launchd_behind_a_codexhost_ancestor() {
        let detached_console = [
            app_ancestor(
                42,
                "/Applications/codexhost.app/Contents/Resources/runtime/node",
            ),
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        let host_binary = [
            app_ancestor(41, "/Applications/codexhost.app/Contents/MacOS/codexhost"),
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        for ancestry in [detached_console, host_binary] {
            assert_eq!(
                classify_ancestry(&ancestry),
                MacosPermissionParentKind::Launchd
            );
            assert_eq!(launch_origin_from_ancestry(None, &ancestry), "unknown");
            assert_eq!(
                launch_origin_from_ancestry(Some("bogus"), &ancestry),
                "unknown"
            );
        }
        let direct_launchd = [ProcessAncestor {
            id: 1,
            path: None,
            bundle_id: None,
        }];
        assert_eq!(
            launch_origin_from_ancestry(None, &direct_launchd),
            "launchd"
        );
    }

    #[test]
    fn launcher_preserves_valid_origins_and_developer_tool_chains() {
        let detached_console = [
            app_ancestor(
                42,
                "/Applications/codexhost.app/Contents/Resources/runtime/node",
            ),
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        for (inherited, expected) in [
            ("launchd", "launchd"),
            ("developer-tool", "developer-tool"),
            ("unknown", "unknown"),
        ] {
            assert_eq!(
                launch_origin_from_ancestry(Some(inherited), &detached_console),
                expected
            );
        }
        let terminal_chain = [
            app_ancestor(
                42,
                "/Applications/codexhost.app/Contents/Resources/runtime/node",
            ),
            app_ancestor(41, "/Applications/codexhost.app/Contents/MacOS/codexhost"),
            ProcessAncestor {
                id: 40,
                path: Some(Path::new("/bin/zsh")),
                bundle_id: None,
            },
            terminal_ancestor(
                39,
                "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
            ),
            ProcessAncestor {
                id: 1,
                path: None,
                bundle_id: None,
            },
        ];
        assert_eq!(
            launch_origin_from_ancestry(None, &terminal_chain),
            "developer-tool"
        );
    }

    #[test]
    fn native_snapshot_matches_the_shared_contract_fixture() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/macos-permissions/native-probe.fixture.json");
        let expected: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&path)
                .unwrap_or_else(|error| panic!("read {}: {error}", path.display())),
        )
        .expect("native probe fixture JSON");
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
                screen_recording: Some(true),
                accessibility: Some(false),
            },
        );
        assert_eq!(
            serde_json::to_value(&snapshot).expect("native snapshot JSON"),
            expected
        );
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
