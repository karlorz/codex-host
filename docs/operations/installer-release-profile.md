# GitHub installer-only fork release profile

The owner-approved `github-installers` profile is an explicit exception to the
normal paired npm + GitHub fork release. It publishes Windows x64/arm64 and Linux
x64/arm64 installers, a signed Android APK and both Relay v2 Linux binaries.
Android and Relay remain required. It does not publish npm packages or sync CNB,
npmmirror, Relay CDN or Cloudflare R2 assets. It does not promote GitHub latest: npm-installed
clients use GitHub latest to choose an npm version, and no new npm version is
published by this profile. A GitHub installer release is not a completed paired
npm/latest rollout. Production installation is operator-owned and separately gated.

Both macOS architectures are off by default. A tag push uses that fixed default.
Manual dispatch from the default branch may set `include_macos=true` to build BOTH
DMGs. The effective profile is recorded in release evidence and the integrity
manifest; recovery/publication must agree with it. Every selected job must succeed,
and every selected asset must occur exactly once and be nonempty. Downloaded
artifacts retain separate directories so duplicate basenames cannot be overwritten
before validation. Missing/failed Android, Relay or desktop builds remain blockers.

Manual inputs: `release_profile=github-installers`, `include_macos=false` (or true),
`skip_ci=false`, `skip_npm=true`. The installer profile refuses CI skipping or npm
publication, despite older generic guidance describing those combinations. Exact
annotated tag/source, main-push CI and approved notes checks remain in force.
This source profile does not itself authorize a tag push or dispatch. Do not push a
new tag then duplicate-dispatch it to opt into Mac: push already triggers a release.
Choose the exact single execution path with the owner before touching remote refs.

Recovery is restricted to a completed original tag-push run at the exact tag/SHA,
with retained successful desktop, Android and Relay jobs/artifacts. It reuses those
artifacts without rebuilding them. The original evidence must contain the same
profile and CI/notes; legacy evidence without a profile is not reinterpreted.
Mac-opted manual runs are not accepted by this original-tag recovery mechanism.
An existing published Release is refused; overwrite/repair needs a separate owner
decision. No tag movement, clobber or automatic retry is permitted by the profile.

Android needs `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. A locally generated development
key is not automatically adopted as the distribution signing identity and does
not set any GitHub secrets. Key adoption/update compatibility, remote provisioning
and any signing-service approvals are separate explicit gates. Never put signing
values in source, fixtures, logs or release evidence.

Mac local build from a qualified prod tag remains separate from packaging opt-in;
no source check, accepted voice path, install/restart boundary or release CI failure
is waived merely because hosted Mac packaging is omitted.

Shared-JS assembly, accepted voice preservation, macOS signing/notarization and
rendered GitHub notes retain the newer source implementation. Optional Mac jobs
keep the retained source runner labels; hosted availability still needs qualification.

## Qualification and release job limits

CI uses explicit job limits: Detect changes 5 minutes, Static checks 30, Vitest 40,
Web Host tests 40, Web UI distribution 30, and each native platform/ARM64 check 90.
The default nine-job expansion totals at most 505 configured job-minutes. A manual
single-platform selection can run fewer jobs. These are failure limits, not expected
durations or evidence that cold builds will finish within them.

Installer packaging is limited to 90 minutes per selected target and GitHub
publication to 20 minutes. Existing preparation/shared-JS/Android/Relay limits
remain 35/25/25/10 minutes. The selected installer-only jobs therefore total 475
configured job-minutes without Macs or 655 with both Macs. npm/mirror jobs remain
unreachable in this profile. Cancellation or a publication timeout can leave a
partial remote result; reconcile it before considering any separately approved retry.

Job limits do not include queue time and do not bound all incidental workflows.
Android APK, Compat Daily, iOS validation and repository-maintenance can also run
for a replacement PR or main merge; maintenance may write labels/comments and
Compat may manage drift issues. A hosted GO must identify those effects and an
independent queue-inclusive wall cap/observer. No run, spending or retry authority
is granted by these limits.

## iOS workflow publishing boundary

The inherited iOS TestFlight workflow keeps PR/main-push simulator builds and
unit tests. Its automatic renewal schedule is removed. Manual dispatch defaults
`upload_testflight=false`; only an explicitly approved manual dispatch with that
input true receives planning credentials and may archive/upload or distribute.
Both publication gates also require the planner's upload decision; distribution
requires a successful iOS build. Build-only planning receives no App Store Connect
credentials and makes no App Store Connect query. This changes workflow routing,
not the generic helper's standalone CLI policy for separately invoked operations.

Installing this workflow source on main does not authorize an iOS upload. Any
manual upload/distribution, secret provisioning or later renewal-policy change
requires its own owner decision. Mac installer opt-out does not skip macOS CI or
these iOS build-only checks.
