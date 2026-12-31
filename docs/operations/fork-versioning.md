# Fork versioning (`karlorz/codex-host`)

This checkout tracks [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host) as `upstream` and publishes only to the fork [karlorz/codex-host](https://github.com/karlorz/codex-host). It does not define upstream BytePioneer release policy.

Package identity follows the same fork-scope rule as other karlorz forks: a permanent `@karlorz/` rename, not a publish-time override, and not `@codexhost/*`.

## Preserve Live Voice when syncing upstream

This is the operational runbook for upstream syncs. Preserve fork patches, merge
upstream on a branch from fork `main`, then verify the fork behavior and Desktop
pins separately. The fork's [Live Voice integration](cpa-live-voice-desktop-hook.md)
and [Grok Computer Use / IAB settings](../harnesses/grok/computer-use-settings.md)
remain fork responsibilities.

An upstream merge cannot by itself qualify Desktop voice. Recheck the live
appcast and exact source pins at each sync. Shipping a fork tag does not
re-pin or qualify a newer Desktop.

The accepted macOS daily driver is **26.1106.51428**, build **26605**, with
reviewed Chat, Work/Codex and Work/Grok activation. Preserve those accepted
paths across fork builds; a version bump or incomplete later run does not
revoke acceptance. The retained named profile is **26.1027.61615**. Do not
replace the daily driver with an unqualified newer Sparkle Desktop. Windows Store daily driver
is product **26.1106.51428** (MSIX **26.1106.6628.0**); see
[windows-desktop-pin-daily-driver.md](windows-desktop-pin-daily-driver.md).
Public Sparkle latest checked on 2026-11-17 is
**26.1111.21308** build **27194**. Compat Daily reports drift from the retained
26.1027 named-profile pins. The accepted 26.1106 Chat and Work paths retain their
reviewed activation. [#37](https://github.com/karlorz/codex-host/issues/37) /
[#38](https://github.com/karlorz/codex-host/issues/38) track the earlier
26.1106 Sparkle snapshot; later public Desktop versions open a new pair and
close the previous trackers as superseded. They are alerts, not a
qualification queue. Upstream `v0.18.0` #811 only accepts 24- and 25-slot
scoped-draft Model memo layouts on Desktop 26.1106; taking that Host/Renderer
change does not qualify Live Voice on 26.1106 and does not authorize replacing
`/Applications/ChatGPT.app`.

A scratch copy of skipped **26.1103.41825** (build 25679) lives under ignored
`.codexhost/update-impact/26.1103.41825/`; named 26.1027.61615 voice assets
are absent, and its Chromium product is 157.0.8103.39 versus production
156.0.8078.79. Upstream `BytePioneer-AI/codex-host` `v0.18.0` adds the Web app
(`apps/web-ui/`) and does not ship this fork's Live Voice pin files.

Historical Sparkle snapshots
[#25](https://github.com/karlorz/codex-host/issues/25)–[#36](https://github.com/karlorz/codex-host/issues/36)
are closed as superseded.
[#4](https://github.com/karlorz/codex-host/issues/4) stays open as opportunistic
dogfood for microphone release, interruption/mute, and spontaneous-close
recovery. It is not a release gate for a fork tag.

### Protect the dirty tree and authorize the merge

Documentation updates can proceed independently. Before an actual merge, settle
both attended decisions: how to preserve dirty work, and whether to merge now.
The recommended preservation is a named backup branch with a WIP commit after
reviewing the file inventory; do not put an unreviewed bulk feature commit on
fork `main`. Merely creating a branch does not save dirty files.

1. Record `git status --short --branch`, the fork-main OID, staged changes and
   untracked files. Inventory the voice overlay/projection and IAB work as well
   as other local changes. Keep secrets, ignored build outputs and local
   environment files out of commits.
2. On the approved backup branch, explicitly stage the intended tracked and
   untracked source files and create the WIP snapshot. Record its branch and
   commit OID. Alternatively, park tracked and untracked work in an explicitly
   named `git stash push --include-untracked` entry, record its OID, and inspect
   its inventory. Verify that the recovery copy contains the intended files.
3. Return to fork `main` with a clean tracked/untracked source tree before
   creating the sync branch. Approved feature work may instead be reviewed and
   integrated into fork `main` first. Do not discard remaining dirty changes to
   make this precondition pass.
4. Obtain Karl's explicit **merge now** decision. A recommendation to document
   the process, silence, or a saved backup does not authorize the merge.

On a disk-constrained checkout, use Git snapshots and targeted asset reads. Do
not run Docker or extract the full Desktop ASAR. Run Rust validation only when
an approved merge affects Rust and the selected checks require it.

### Merge on a fork sync branch

Before an upstream sync:

1. Verify `origin` is `karlorz/codex-host` and `upstream` is
   `BytePioneer-AI/codex-host`, including push URLs. Fetch both. Compare fork
   `main` with `origin/main`; reconcile unexpected divergence before continuing.
   Record the fork and upstream OIDs used for this sync.
2. Create a uniquely named `sync/upstream-YYYY-MM-DD` branch from fork `main`,
   then merge the recorded upstream OID there (the released tag commit when
   targeting a specific release). Never reset or replace fork
   `main` with upstream. A conflict-free merge still needs behavioral verification.
3. Resolve conflicts and inspect overlapping changes by responsibility. Do not
   apply a blanket choice of either side. Preserve the contracts below, or use
   an upstream implementation only after equivalent behavior is verified.
4. Restore the intended fork voice, overlay/projection and IAB changes from the
   backup, reviewed commits or stash as needed. For a stash, apply the saved OID
   and keep the recovery entry until verification finishes. Inspect each diff;
   do not blindly replay a mixed WIP snapshot or restore whole upstream files.
   Preserve fork package/update identity, `tools/compat-daily/`, the
   `compat:daily` / `compat:daily:test` scripts and
   `.github/workflows/compat-daily.yml`. IAB preferences must retain their real
   supported/unsupported binding semantics.

If resolution cannot preserve a contract, stop and record the unresolved
ownership or behavior. An in-progress merge can be aborted with `git merge --abort`
before applying saved WIP. Keep the backup/stash; do not use a destructive reset
on fork `main` as recovery.

### Required fork contracts

The fork also retains communication features during upstream syncs:

- **Host A2A:** delegation, Thread send/read/wait/watch, mailbox delivery and Group Rooms keep their Host-owned contracts. Upstream mailbox extraction and schedule activity must retain enrollment callbacks and cancellation/close cleanup.
- **Enrolled clients:** preserve Settings enrollment, the CLI enrollment verbs and the enrolled MCP relay. Read-only clients remain read-only; the public Muse hop does not gain full dispatch or unwatch as a consequence of a sync.
- **Dot:** retain the Web navigation entry and offline CLI/prototype. Navigation and synthetic receipts do not establish an authenticated exact-room connection. A live Dot adapter remains a separate integration and acceptance task.
- **Release assembly:** direct builds and prebuilt shared-JS reuse must carry the accepted voice hooks, profile pins and qualification artifact. Packaging rejects a missing accepted Chat, Work Codex or Work Grok path. Shared-JS assembly must continue to work without installing source build dependencies on target runners.
- **Fork updates:** release history, manual npm commands and platform installer links use the fork identity, including when upstream moves their implementation into a new module.

Required voice contracts:

- **Existing switches:** Console **Inject live-voice hook** (default on, relaunch)
  is the process-lifetime wrap. Desktop **Work voice** defaults to **Configured gateway**
  and **Chat voice** defaults to **ChatGPT**. Chat Instant Connect on
  `https://chatgpt.com/realtime/wm` keeps
  Desktop ChatGPT login. Work uses Host → gateway. A disabled Work switch calls
  the original `/wham` WebFetch. The usage-warning switch does not route calls.
- **Native call creation:** On the audited client-owned Desktop flow,
  `renderer-client-owned-voice.ts` forwards the native call-create request through
  `codexhost/realtime/call` to `native-voice-gateway.ts`. Preserve the Host RPC
  dispatch, Renderer entry points, shared `realtime-call.ts` contracts and
  `realtime-gateway-config.ts`; gateway credentials stay in the Host, request
  headers remain allowlisted, and gateway failures do not fall back to Desktop
  OAuth.
- **CSP:** `production-controller.ts` sets Zod `jitless` before both the primary
  Renderer and overlay bundles are evaluated. Preserve strict CSP without adding
  `unsafe-eval`.
- **Lifecycle and Harness:** Preserve cancellation/hangup cleanup, external
  existing-call attachment without duplicate creation, and the selected Harness
  for new-chat launches. Official Codex realtime handling continues through its
  native app-server path.
- **Version boundary:** Preserve exact audited asset checks. After a Desktop
  update, re-audit its native exports and call ownership before enabling another
  build; a passing source merge does not qualify new Desktop assets.
- **Rollout and scope:** Keep the working native profile’s `model_provider = "custom"`
  (HTTPS inference `base_url`, `requires_openai_auth = true`, and the matching
  realtime URL pair). That is the production Codex profile, not an isolated
  name/`env_key`-only gateway home. Do not globally override Statsig
  `3683713372`. Work capability/start projection must remain scoped to its
  audited owner and assets. Chat voice qualification for 26.1016 stays deferred;
  preserve the existing qualified Chat path and fail closed on unqualified builds.
- **Gateway boundary:** Disabled-account selection and any future automatic
  quota retry belong to CPA. This fork's voice override does not implement
  account failover. Do not edit CPA core or deploy a gateway as part of a routine
  codex-host sync.

### Re-audit pins and verify the sync

Run `npm run compat:daily` from the candidate tree and record the report. This
fetches only the public Sparkle appcast, reads the local pins and exits nonzero
on drift; it neither updates pins nor qualifies Desktop behavior. Follow
[the compat-daily audit procedure](../../tools/compat-daily/README.md) to inspect
the exact assets/exports and change pins only with matching qualification
evidence. Keep the qualified daily `/Applications/ChatGPT.app` until that
evidence exists; see
[macos-desktop-pin-daily-driver.md](macos-desktop-pin-daily-driver.md).
Keep Work and Chat qualification separate. Deferred Chat may continue
to report drift; record that limitation rather than changing its pin to make
the check green.

After resolving the sync, select checks for the actual merged diff using the
repository pre-push guidance. For voice changes, build the TypeScript packages
before dependent tests:

```bash
npm run build:typescript
npm run typecheck
npm run lint
npm run build:renderer
npx vitest run --config tests/vitest.config.js \
  packages/desktop-control/test/production-controller.test.ts \
  packages/shared-contracts/test/realtime-call.test.ts \
  packages/renderer-extension/test/renderer-client-owned-voice.test.ts \
  packages/renderer-extension/test/renderer-external-voice-launch.test.ts \
  packages/renderer-extension/test/renderer-cpa-live-voice-hook.test.ts \
  packages/renderer-extension/test/renderer-cpa-live-voice-preference.test.ts \
  packages/host-runtime/test/native-voice-gateway.test.ts \
  packages/host-runtime/test/external-voice-gateway.test.ts \
  packages/host-runtime/test/external-voice-lifecycle.test.ts \
  packages/host-runtime/test/app-server-host.external-voice.test.ts
npm run test:e2e -- renderer-voice-csp.spec.ts
npm run compat:daily:test
npm run compat:daily
git diff --check
```

The browser regression requires an installed Playwright browser. If using an
installed Chrome executable, set `CODEXHOST_PLAYWRIGHT_EXECUTABLE_PATH` for that
test command. Broaden checks for any additional packages or Rust code affected by
the sync; the voice set is not a substitute for those checks.

With restart and live testing authorized, use `npm start` to rebuild and launch
the sync result. Confirm the running overlay hook is active on audited assets,
call creation reaches the configured gateway, WebRTC connects, and hangup is
confirmed without CSP errors. Then verify native-button startup, audible output
and the selected Harness. A silent transport probe alone does not establish
microphone/conversation acceptance. Record the tested commit, Desktop version,
checks and remaining limitations in the wiki without credentials, SDP or call
identities.

### Review and publish to the fork

Record the backup/stash OID, fork/upstream OIDs, candidate commit, Desktop
version/assets, checks and any deferred qualification in the wiki. Review the
sync diff and limitations before integrating it into fork `main`; keep the
recovery snapshot until the intended fork work is accounted for.

Prepare a local commit for review. Push only with explicit authorization, naming
the remote and branch, for example `git push origin sync/upstream-YYYY-MM-DD`.
Use `-R karlorz/codex-host` for any authorized PR. Never push to `upstream` or
force-push `main`. Integrating into fork `main`, releases and production changes
are separate authorized actions. This runbook does not install an automatic
sync guard or change branch protection.

## Tag rule

Fork versions stay on the **upstream version that is currently held**, plus a numeric fork counter.

| Upstream holds | First fork tag | Later fork tags |
| --- | --- | --- |
| `0.13.2` | `v0.13.2-0` | `v0.13.2-1`, `v0.13.2-2`, `v0.13.2-3` |
| `0.13.3` | `v0.13.3-0` | `v0.13.3-1`, `v0.13.3-2`, … |
| `0.17.3` | `v0.17.3-0` | `v0.17.3-1`, `v0.17.3-2`, … |
| `0.17.4` | `v0.17.4-0` | `v0.17.4-1`, `v0.17.4-2`, … |
| `0.18.0` | `v0.18.0-0` | `v0.18.0-1`, `v0.18.0-2`, … |
| `0.19.0` | `v0.19.0-0` | `v0.19.0-1`, `v0.19.0-2`, … |
| `0.20.0` | `v0.20.0-0` | `v0.20.0-1`, `v0.20.0-2`, … |

- Read upstream from `upstream/main` `package.json` and the upstream GitHub latest release. If they disagree, stop and report; do not guess.
- First fork of an upstream version is `X.Y.Z-0`. Later fork-only releases while that upstream version is still held are `X.Y.Z-1`, `X.Y.Z-2`, …. The shipped `0.13.2` tags already use that single-counter form.
- Do **not** invent a newer minor or patch than upstream, and do **not** add a named suffix such as `0.13.3-cpa.1`. That tag is legacy and is not a fork release channel.
- `v0.13.3-0` is valid SemVer (prerelease `0` of `0.13.3`). Prepare it with `npm run release:prepare -- 0.13.3-0`.
- Numeric prerelease `0.13.3-0` compares **below** upstream `0.13.3`. The in-app updater and Settings command must therefore **not** read BytePioneer `releases/latest` or install `@codexhost/cli`. They use `karlorz/codex-host` and `@karlorz/codexhost-cli` instead.

The four prepared files (`package.json`, `package-lock.json`, `Cargo.toml`, `Cargo.lock`) must equal that version. Packaged `app/codexhost-distribution.json` is written later by `release:package` / `release:npm`, not by `release:prepare`. The Web console overview **codexhost 版本** reads that distribution file (installer/npm) or workspace `package.json` (source). After prepare, rebuild the candidate payload and verify its distribution version in an isolated Console. The installed version changes only after a verified local installation or released upgrade; do not copy metadata alone into the installed app to make it display a new version.

## npm and in-app updates

Local delivery is local-first: after focused checks pass, merge into local main with a normal merge commit, then build and perform the user-authorized local installation with a verified rollback backup. Do not open a PR or wait for hosted CI, a tag or a GitHub Release for local use. Push, PR, tag and publication are separate steps performed when the user requests publication. Keep routine tests on [isolated profiles and instances](isolated-dev-test.md).

Published delivery follows the tagged GitHub Release on `karlorz/codex-host`. The operator initiates the installed app's upgrade from Console after that version is published as GitHub latest; the updater owns the installation and any required stop/restart. Publishing alone does not authorize installation.

Fork operators install and update with:

```bash
npm install -g @karlorz/codexhost-cli@latest
```

That is the Settings → Updates manual command. Settings auto-checks `karlorz/codex-host` `/releases/latest` when Updates is opened. A current version that already matches that latest tag is up to date. A higher fork counter is offered only after that version is published as the fork's non-draft, non-prerelease GitHub latest Release. **Update and restart** on an npm install then runs `@karlorz/codexhost-cli` at that GitHub latest version (via the Updater). Installation requires an explicit user action.

| Channel | Fork identity | Do not use |
| --- | --- | --- |
| npm meta package | `@karlorz/codexhost-cli` | `@codexhost/cli` |
| npm platform packages | `@karlorz/codexhost-cli-darwin-arm64` (and the other five) | `@codexhost/cli-*` |
| GitHub latest / notes / assets | `karlorz/codex-host` | `BytePioneer-AI/codex-host` |

A fork tag is not shipped until both of these exist for that version:

1. **npm:** `Release packages` publishes the packed meta package and matching platform tarballs under `@karlorz` with dist-tag `latest` (or `next` / `test` only for named SemVer prereleases). `scripts/release/publish-npm.mjs` fails closed if a plan entry is not `@karlorz/`. After CI logs `+ @karlorz/…@<version>`, npm may still 404 for a few minutes while provenance is processed; recurl the version URL before republishing.
2. **GitHub:** a **latest** (non-draft, non-prerelease) Release on `karlorz/codex-host` for the same tag. The updater reads `/releases/latest` and rejects prereleases, so a prerelease-only fork Release leaves Updates empty or in error instead of offering the fork build.

Numeric fork counters such as `0.13.3-0` and `0.13.3-1` are GitHub latest and npm `latest`. Named SemVer prereleases (`-rc.1`, `-beta.1`, `-test.1`, `-cpa.1`) stay on `next` / `test` and GitHub prerelease. `packages/repository-automation/src/release.mjs` treats a hyphen plus one or more digit groups (`0.13.3-0`, `0.13.3-1`) as latest, not as `next`. Do not `npm publish` `@codexhost/cli`. Local `npm run install:local` packs and installs tarballs without the registry and can interrupt Desktop; it is not the production rollout path.

Recurl GitHub `/releases/latest` and the six platform packages after
provenance; a `+` log line can still 404 until the staged version is visible.
A 409 `Cannot publish over previously staged version` with a still-404 version
URL is an npm ghost stage ([npm/cli#9889](https://github.com/npm/cli/issues/9889)):
do not republish that exact version, and do not move the tag. Use the next
unused fork counter. A fetched local tag `v0.19.0` is BytePioneer's annotated
tag — do not push it to origin. Fork `v0.20.0-0` is tagged on origin at
`7a9fe06be1100d571a57c26482fd470988122a7f`. GitHub latest is `v0.20.0-0`,
with all four installer downloads verified. Its exact-commit
[main push CI](https://github.com/karlorz/codex-host/actions/runs/44044538924)
and [release workflow](https://github.com/karlorz/codex-host/actions/runs/44051912813)
both succeeded.

At post-publish verification on 2026-11-17, npm meta package
`@karlorz/codexhost-cli@0.20.0-0` is downloadable on `latest`. npm accepted
all six platform packages, but their exact version and tarball URLs still
return 404. Treat npm as partially available until those packages resolve;
do not republish those versions. Use the GitHub installers while platform
package visibility is pending. This fork holds released upstream `v0.20.0`
at `deaf765fc072e94307d9889c78e1ba82e4d36f76`. The next unused fork counter
is `0.20.0-1`.

## GitHub Actions secrets

CI and `Release packages` already use the job `GITHUB_TOKEN` (`contents` / `id-token: write`). Do not add `secrets.NPM_TOKEN` or `NODE_AUTH_TOKEN` to those workflows: npm publish is Trusted Publisher (`id-token: write` + `--provenance`), same as upstream.

Store these repo secrets on `karlorz/codex-host` for attended and future fork-sync work, matching the other karlorz forks:

| Secret | Same as | Purpose |
| --- | --- | --- |
| `NPM_TOKEN` | `karlorz/llm-wiki` | Operator/local `npm publish` of `@karlorz/*` when OIDC is not in play. Not read by current CI YAML. |
| `FORK_SYNC_TOKEN` | `karlorz/orca` | Classic PAT with `repo` + `workflow`. Needed later for `merge-upstream` / pushing workflow-file updates; `GITHUB_TOKEN` cannot do that. `karlorz/cliproxyapi` names the same kind of PAT `UPSTREAM_SYNC_PUSH_TOKEN`. |

```bash
# npmjs auth token from ~/.npmrc, value never printed
python3 -c 'from pathlib import Path
for line in Path.home().joinpath(".npmrc").read_text().splitlines():
    if line.startswith("//registry.npmjs.org/:_authToken="):
        print(line.split("=",1)[1], end="")
        break
' | gh secret set NPM_TOKEN -R karlorz/codex-host

# classic PAT (repo + workflow), not a gh oauth gho_ token
gh secret set FORK_SYNC_TOKEN -R karlorz/codex-host
```

`Release packages` is enabled on `karlorz/codex-host`. npm Trusted Publisher for `@karlorz/codexhost-cli` and the six platform packages is this GitHub repo (`id-token: write` + `--provenance`). A tag push of a numeric fork counter on `main` after that SHA's CI is green is the ship path. Do not disable the workflow for a normal latest release.

That tag-triggered run, and a manual `Release packages` dispatch with the default `side_effects=skip`, are **publication-only**: they publish npm `@karlorz` packages and the fork GitHub Release (installers plus Relay v2 binaries on GitHub). They do not deploy the official Relay fleet or upload/prune CDN, Relay R2, full-release R2, or CNB mirrors. A numeric suffix such as `0.68.2-0` does not enable those jobs. `relay_v2_rollout=skip` still skips fleet only after side effects are opted in. To run fleet/CDN/R2/CNB, dispatch `Release packages` from default-branch `main` with `side_effects=enable`. Do not push a tag and then cancel the run to change this scope.

## Release channel on this fork

- Never `git push` to `upstream`.
- Never publish `@codexhost/*` from this checkout.
- Do not move, delete, or re-push an existing tag unless the operator explicitly requested that rewrite.
- Create GitHub Releases and pull requests with `-R karlorz/codex-host`. Default `gh` in this checkout resolves to BytePioneer-AI/codex-host. `gh pr create` without `-R` opened the wrong-repo PR #547 and must abort. `gh release create --notes-from-tag` does not work with `--repo`; write the tag annotation to a notes file instead.
- After the lock is on `origin/main`, later fork releases use the next unused counter on `main` (`npm run release:prepare -- 0.20.0-1` while this fork holds merged upstream `0.20.0`). Merge of an identity-lock or sync PR is not a release. Remap README / zh / ko / Installation `codexhost web` examples to `@karlorz/codexhost-cli` and `karlorz/codex-host`; never publish `@codexhost/*`.

## Next unused counter

```bash
git fetch upstream --tags --prune
git fetch origin --tags --prune
# example when this fork holds 0.20.0:
git ls-remote --tags origin 'refs/tags/v0.20.0-*'
```

Annotated tags include `v0.13.2-0` through `v0.13.2-3`, `v0.13.3-0`, `v0.17.3-0`, `v0.17.4-0` through `v0.17.4-8`, `v0.18.0-0`, `v0.18.0-1`, `v0.19.0-0`, `v0.19.0-1`, `v0.19.0-2`, and `v0.20.0-0`. Next unused on the held `0.20.0` line is `0.20.0-1`. Then `npm run release:prepare -- 0.20.0-1` on `main`, push the four version files, wait for that SHA's `main` push CI, then push the annotated tag.
