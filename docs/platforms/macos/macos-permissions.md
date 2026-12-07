# macOS permissions summary and setup

Console → Settings → **macOS permissions**, and Desktop Settings when the local
Host is connected, help an operator identify which app macOS holds responsible
for a feature, and open the matching System Settings pane. The page does not
grant, reset, or request permission. Phone and remote Web settings do not show
this Mac's status.

## Apps

System Settings lists the official desktop app as **ChatGPT**
(`com.openai.codex`). Do not match on the word “Codex”.

| App shown in System Settings | Bundle ID | Features that use it |
| --- | --- | --- |
| ChatGPT | `com.openai.codex` | Chat/Work voice microphone, voice Screen Context, optional notifications |
| codexhost | `com.codexhost.app` | Web desktop screenshot, Host/Harness file access, Web LAN |
| Codex Computer Use | the Computer Use / Sky app, typically under `~/.codex/computer-use/` | Official and Grok Computer Use (Accessibility, Screen Recording) |

Installed vs scratch copies can share a bundle ID. A shared bundle ID is not
proof that two copies share every grant after an ad-hoc resign.

## What this page can observe

A process can only preflight **its own** Screen Recording and Accessibility
state, and only when the checking process is attributed to the packaged
`com.codexhost.app`. The packaged launcher records its own launch origin for
the processes it starts, and the probe uses that record. The launcher keeps a
valid inherited origin. Otherwise a `launchd` result reached through a
codexhost process is recorded as **unknown**, because that process may be a
detached Console or Host whose own launch source is no longer visible; a
direct `launchd` parent stays `launchd`, and a Terminal, IDE, or Node ancestor
stays `developer-tool`. Without a recorded origin, the probe reads a bounded
chain of parent processes. A probe started by the detached Console Node, a
chain that does not reach `launchd` through the app's own processes, a
Terminal, IDE, Node, or other app ancestor, or a recorded developer-tool
origin makes the check **not attributed**, even when the probe executable sits
inside the app bundle. Missing or unreadable process metadata makes the
responsible process **unknown**.
`CGPreflightScreenCaptureAccess` and `AXIsProcessTrusted` do not prompt.
`CGRequestScreenCaptureAccess` and `AXIsProcessTrustedWithOptions` are never
used by this summary.

There is no supported public API to read another app’s TCC state or to learn
the responsible process when Console was started from Terminal or Node. The
probe uses only the parent process metadata it can read; it does not call an
undocumented responsible-process API. When that metadata is missing or the
chain is ambiguous, Screen Recording and Accessibility for codexhost are
**unknown**, not granted or denied. ChatGPT and Computer Use rows are always
**Check in System Settings**. Desktop Settings uses the local Host methods
`codexhost/macos/permissions` and `codexhost/macos/open-privacy-pane`, which
call the same Console endpoints.

A false preflight is **not granted**. Denied and never-asked look the same.
Bridge `ready`, a successful handshake, or a microphone indicator is not a
permission grant or a capture.

Full Disk Access is optional and broad. It is never offered as a screen-capture
fix.

## Opening System Settings

A button opens a pane only after a click. Known URLs:

| Pane | URL | Documented in this repo |
| --- | --- | --- |
| Screen Recording | `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture` | Yes, Web screenshot |
| Accessibility, Microphone, Camera, Automation, Files and Folders, Full Disk Access | the same scheme with `Privacy_*` query values | Commonly used, not Apple-documented |

Camera, Automation, and Files and Folders rows are manual. Their buttons
use the same allowlisted URLs as the other panes.

Local Network has no verified deep link here. Use
**System Settings → Privacy & Security → Local Network**.

Opening a pane does not grant access and does not guarantee a new prompt. After
a denial, change the toggle in System Settings. Screen Recording may apply only
after the listed app is quit and reopened. This page never quits or relaunches
anything.

## Diagnostics export

`GET /api/permissions` and the Console diagnostics export may include the same
enums, bundle IDs, versions, and location classes. They do not include paths,
credentials, pixels, window titles, transcripts, or session IDs. The GitHub
issue URL is unchanged and still has no logs.

An optional `lastObservation` is the sanitized last voice-bridge failure from
this Host data directory (`kind`, `status`, `reason`, `observedAt`). It is a
historical observation, not proof of the current permission state. Native
`permissions-probe` always reports `lastObservation: null`.

## Out of scope

- Reading `TCC.db`
- Automation, Files & Folders, or Local Network preflights
- Claiming ChatGPT or Computer Use permission from a Host/Console result
- Production install, stop, restart, or in-app upgrade
