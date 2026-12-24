import { readFile } from "node:fs/promises";
import path from "node:path";
import { format } from "prettier";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { CI_JOBS } from "../src/policy.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const read = (file) => readFile(path.join(root, file), "utf8");

describe("workflow and form contracts", () => {
  it.each([
    ".github/workflows/android-apk.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/ios-testflight.yml",
    ".github/workflows/repository-maintenance.yml",
    ".github/workflows/release-packages.yml",
    ".github/workflows/sync-cnb-release.yml",
    ".github/ISSUE_TEMPLATE/bug_report.yml",
    ".github/ISSUE_TEMPLATE/feature_request.yml",
    ".github/ISSUE_TEMPLATE/question.yml",
    ".github/ISSUE_TEMPLATE/config.yml",
  ])("parses %s as YAML with unique mapping keys", async (file) => {
    const source = await read(file);
    await expect(format(source, { parser: "yaml" })).resolves.toBeTypeOf("string");
    const document = parseDocument(source, { uniqueKeys: true });
    expect(document.errors).toEqual([]);
  });

  it("retains human-readable Issue forms with unique field IDs", async () => {
    for (const name of ["bug_report", "feature_request", "question"]) {
      const source = await read(`.github/ISSUE_TEMPLATE/${name}.yml`);
      const ids = [...source.matchAll(/^\s+id: (\S+)$/gmu)].map((match) => match[1]);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("keeps CI job names synchronized with the actual matrix", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain("name: Check ${{ matrix.os }}");
    for (const name of CI_JOBS.filter((value) => value !== "Check Linux ARM64")) {
      expect(workflow).toContain(`- ${name.slice("Check ".length)}\n`);
    }
    expect(workflow).toContain("name: Check Linux ARM64");
  });

  it("exposes macos-15 as a manual-only Check lane without changing the default matrix", async () => {
    const source = await read(".github/workflows/ci.yml");
    const document = parseDocument(source, { uniqueKeys: true });
    const platform = document.getIn(["on", "workflow_dispatch", "inputs", "platform"]);
    expect(platform.get("default")).toBe("all");
    expect(platform.get("options").toJSON()).toEqual([
      "all",
      "ubuntu-22.04",
      "macos-26",
      "windows-latest",
      "macos-15",
    ]);

    const matrixOs = document.getIn(["jobs", "check", "strategy", "matrix", "os"]);
    expect(matrixOs).toContain('["ubuntu-22.04","macos-26","windows-latest"]');
    expect(matrixOs).not.toMatch(/macos-15/u);
    expect(document.getIn(["jobs", "check", "name"])).toBe("Check ${{ matrix.os }}");
    expect(document.getIn(["jobs", "check", "runs-on"])).toBe("${{ matrix.os }}");
    expect(document.getIn(["permissions", "contents"])).toBe("read");

    const ubuntuOnly =
      "github.event_name != 'workflow_dispatch' || inputs.platform == 'all' || inputs.platform == 'ubuntu-22.04'";
    for (const job of ["static", "vitest", "web"]) {
      expect(document.getIn(["jobs", job, "if"])).toContain(ubuntuOnly);
    }
    const linuxArm64If = document.getIn(["jobs", "check-linux-arm64", "if"]);
    expect(linuxArm64If).toContain("needs.changes.outputs.rust == 'true'");
    expect(linuxArm64If).toContain("github.event_name == 'schedule'");
    expect(linuxArm64If).toContain("inputs.platform == 'all'");
    expect(CI_JOBS).toContain("Check macos-26");
    expect(CI_JOBS).not.toContain("Check macos-15");
  });

  it("builds both macOS targets on Apple Silicon runners", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toMatch(
      /- target: macos-arm64\s+runner: macos-15\s+rustTarget: aarch64-apple-darwin/u,
    );
    expect(workflow).toMatch(
      /- target: macos-x64\s+runner: macos-15\s+rustTarget: x86_64-apple-darwin/u,
    );
  });

  it("prebuilds shared JS once on Ubuntu and keeps package runners free of npm ci and npm cache", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    const sharedJs = workflow.slice(
      workflow.indexOf("  build-js-shared:"),
      workflow.indexOf("  package:"),
    );
    const packageJob = workflow.slice(
      workflow.indexOf("  package:"),
      workflow.indexOf("  publish-npm:"),
    );

    expect(sharedJs).toContain("needs: prepare");
    expect(sharedJs).toContain("runs-on: ubuntu-latest");
    expect(sharedJs).toContain("cache: npm");
    expect(sharedJs).toContain("npm ci");
    expect(sharedJs).toContain(
      "node scripts/release/build-shared-js.mjs --output build/shared-js --skip-prereqs",
    );
    expect(sharedJs).toContain("name: release-shared-js");
    expect(sharedJs).not.toContain("npm install --global npm@");

    expect(packageJob).toContain("needs: [prepare, build-js-shared]");
    expect(packageJob).not.toContain("cache: npm");
    expect(packageJob).not.toContain("npm ci");
    expect(packageJob).not.toContain("npm install --global npm@");
    expect(packageJob).not.toContain("npm run build:typescript");
    expect(packageJob).toContain("if: runner.os != 'Linux'");
    expect(packageJob).toContain(
      "uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3",
    );
    expect(packageJob).toContain("apps/desktop-shell/src-tauri -> target");
    expect(packageJob).toContain("shared-key: release-${{ matrix.target }}");
    expect(packageJob).toContain(
      "save-if: ${{ github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v') }}",
    );
    expect(packageJob).toContain("cache-on-failure: false");
    expect(packageJob).toContain('HOMEBREW_NO_AUTO_UPDATE: "1"');
    expect(packageJob).toContain("name: release-shared-js");
    expect(packageJob.match(/--reuse-shared-js build\/shared-js/gu)).toHaveLength(4);
  });

  it("cancels superseded PR and push runs while isolating manual and scheduled runs", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain(
      "group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'push' && format('push-{0}', github.ref) || github.run_id }}",
    );
    expect(workflow).toContain(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}",
    );
  });

  it("skips docs-only main pushes and gates cross-platform matrices to native changes, schedule, or manual dispatch", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toMatch(
      /push:\s+branches:\s+- main\s+paths-ignore:\s+- "docs\/\*\*"\s+- "\*\*\/\*\.md"/u,
    );
    expect(workflow).toMatch(/schedule:\s+- cron: "0 18 \* \* \*"/u);
    expect(workflow).toContain(
      "if: steps.draft.outputs.is_draft != 'true' && github.event_name != 'workflow_dispatch' && github.event_name != 'schedule'",
    );
    expect(workflow).toContain(
      '[ "${{ github.event_name }}" = "workflow_dispatch" ] || [ "${{ github.event_name }}" = "schedule" ]',
    );
    expect(workflow).toContain("apps/desktop-shell/");
    expect(workflow).toContain(String.raw`\.github/workflows/(ci|release-packages)\.yml`);

    const checkJob = workflow.slice(
      workflow.indexOf("  check:"),
      workflow.indexOf("  check-linux-arm64:"),
    );
    const arm64Job = workflow.slice(workflow.indexOf("  check-linux-arm64:"));
    expect(checkJob).toContain(
      "(needs.changes.outputs.rust == 'true' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')",
    );
    expect(arm64Job).toContain(
      "(needs.changes.outputs.rust == 'true' || github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.platform == 'all'))",
    );
  });

  it("restricts Android APK pushes to main and configures concurrency on mobile workflows", async () => {
    const android = await read(".github/workflows/android-apk.yml");
    expect(android).toMatch(/push:\s+branches:\s+- main\s+paths:/u);
    expect(android).toContain(
      "group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'push' && format('push-{0}', github.ref) || github.run_id }}",
    );
    expect(android).toContain(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}",
    );

    const ios = await read(".github/workflows/ios-testflight.yml");
    expect(ios).toContain(
      "group: ${{ github.event_name == 'pull_request' && format('ios-testflight-pr-{0}', github.event.pull_request.number) || 'ios-testflight-release' }}",
    );
    expect(ios).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  it("retains native Windows lock queries in a dedicated step", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain("npm run build:typescript &&");
    expect(workflow).toContain("npx vitest run --config tests/vitest.config.js");
    expect(workflow).not.toContain("npm run test:typescript --");
    expect(workflow).toContain(
      "--exclude 'packages/mapping-store/test/windows-lock-native.test.ts'",
    );
    const step = workflow.slice(
      workflow.indexOf("- name: Test Windows native lock ownership"),
      workflow.indexOf("# Asset pairs"),
    );
    expect(step).toContain("if: runner.os == 'Windows'");
    expect(step).toContain("packages/mapping-store/test/windows-lock-native.test.ts");
    expect(step).not.toMatch(/retry|timeout/u);
  });

  it("runs write-capable maintenance only with trusted code and no dependency installation", async () => {
    const workflow = await read(".github/workflows/repository-maintenance.yml");
    expect(workflow).toContain("pull_request_target:");
    expect(workflow).toContain("types: [completed]");
    expect(workflow).not.toMatch(/^ {2}(?:issues|issue_comment|status|schedule):/mu);
    expect(workflow).not.toContain("CodeRabbit");
    expect(workflow).not.toContain("  pull_request:");
    expect(workflow).not.toContain("  pull_request_review:");
    expect(workflow).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).not.toContain("contents: write");
    expect(workflow).not.toMatch(
      /npm (?:ci|install)|OPENAI_API_KEY|gh pr merge|convertPullRequestToDraft/u,
    );
    expect(workflow).not.toMatch(/github\.event\.(?:issue|pull_request)\.(?:body|title)/u);
  });

  it("publishes GitHub installers in parallel with npm while preserving release prerequisites", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toContain("skip_npm:");
    expect(workflow).toContain("github.event_name != 'workflow_dispatch' || !inputs.skip_npm");
    const publishRelease = workflow.slice(workflow.indexOf("  publish-release:"));
    expect(publishRelease).toContain("needs.prepare.result == 'success'");
    expect(publishRelease).toContain("needs.package.result == 'success'");
    expect(publishRelease).toContain("needs: [prepare, package, android-apk, relay-v2-binaries]");
    expect(publishRelease).not.toContain("needs.publish-npm.result");
    expect(publishRelease).toContain("await verifyRelease(");
  });

  it("reuses validated original artifacts for partial release recovery", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toContain("recovery_run_id:");
    expect(workflow).toContain("await validateRecoveryRun(");
    expect(workflow).toContain("verifyRecoveryEvidence(original, current,");
    expect(workflow).toContain("if: needs.prepare.outputs.recovery_run_id == ''");
    expect(
      workflow.match(/run-id: \$\{\{ needs.prepare.outputs.artifact_run_id \}\}/gu),
    ).toHaveLength(2);
    expect(
      workflow.match(
        /needs.prepare.outputs.recovery_run_id != '' && needs.package.result == 'skipped'/gu,
      ),
    ).toHaveLength(2);
    expect(workflow).toContain("node .release-automation/scripts/release/publish-npm.mjs");
    expect(workflow).toContain("--resume");
    const npmJob = workflow.slice(
      workflow.indexOf("  publish-npm:"),
      workflow.indexOf("  publish-release:"),
    );
    expect(npmJob).not.toContain("npm ci");
    expect(npmJob).not.toContain("npm run build");
  });

  it("defaults CI skipping to true while still supporting explicit manual CI validation", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toMatch(
      /skip_ci:\s+description: [^\n]+\s+required: false\s+default: true\s+type: boolean/u,
    );
    expect(workflow).toContain(
      "SKIP_CI: ${{ github.event_name != 'workflow_dispatch' || inputs.skip_ci }}",
    );
    expect(workflow).toContain("skipCi: process.env.SKIP_CI === 'true'");
    expect(workflow).toContain("ci_skipped: result.ciSkipped");
    expect(workflow).toContain("ci_skipped: ${{ steps.release.outputs.ci_skipped }}");
    expect(
      workflow.match(/CI_SKIPPED: \$\{\{ needs\.prepare\.outputs\.ci_skipped \}\}/gu),
    ).toHaveLength(2);
    expect(workflow.match(/skipCi: process\.env\.CI_SKIPPED === 'true'/gu)).toHaveLength(2);
    expect(workflow).toContain(
      "core.warning('CI validation was skipped for this release (skip_ci=true).')",
    );
  });

  it("pins external Actions and release build/publish checkouts to immutable SHAs", async () => {
    for (const file of [
      ".github/workflows/repository-maintenance.yml",
      ".github/workflows/release-packages.yml",
      ".github/workflows/sync-cnb-release.yml",
    ]) {
      const workflow = await read(file);
      for (const [, reference] of workflow.matchAll(/uses: (\S+)/gu))
        expect(reference).toMatch(/@[a-f0-9]{40}$/u);
    }
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).not.toContain("ref: ${{ needs.prepare.outputs.tag }}");
    expect(workflow.match(/ref: \$\{\{ needs\.prepare\.outputs\.commit_sha \}\}/gu)).toHaveLength(
      6,
    );
    expect(
      workflow.match(/ref: \$\{\{ needs\.prepare\.outputs\.automation_sha \}\}/gu),
    ).toHaveLength(4);
    expect(workflow.match(/await verifyRelease\(/gu)).toHaveLength(2);
    expect(workflow).toContain("release-evidence.json");
    expect(workflow).toContain("timeout-minutes: 35");
    expect(workflow).toContain("waitForCi: true");
  });
});
