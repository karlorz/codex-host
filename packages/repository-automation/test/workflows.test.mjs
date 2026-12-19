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
    ".github/workflows/ci.yml",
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
    expect(linuxArm64If).toContain("github.event_name == 'push'");
    expect(linuxArm64If).toContain("inputs.platform == 'all'");
    expect(CI_JOBS).toContain("Check macos-26");
    expect(CI_JOBS).not.toContain("Check macos-15");
  });

  it("builds both macOS targets on Apple Silicon runners", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toMatch(
      /- target: macos-arm64\s+runner: macos-26\s+rustTarget: aarch64-apple-darwin/u,
    );
    expect(workflow).toMatch(
      /- target: macos-x64\s+runner: macos-26\s+rustTarget: x86_64-apple-darwin/u,
    );
  });

  it("cancels superseded PR runs without cancelling main release evidence", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain(
      "group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}",
    );
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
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

  it("allows explicit installer-only recovery without bypassing release prerequisites", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toContain("skip_npm:");
    expect(workflow).toContain("github.event_name != 'workflow_dispatch' || !inputs.skip_npm");
    const publishRelease = workflow.slice(workflow.indexOf("  publish-release:"));
    expect(publishRelease).toContain("needs.prepare.result == 'success'");
    expect(publishRelease).toContain("needs.package.result == 'success'");
    expect(publishRelease).toContain("needs.publish-npm.result == 'success'");
    expect(publishRelease).toContain(
      "github.event_name == 'workflow_dispatch' && inputs.skip_npm && needs.publish-npm.result == 'skipped'",
    );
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

  it("limits CI skipping to explicit manual input and carries it through publication checks", async () => {
    const workflow = await read(".github/workflows/release-packages.yml");
    expect(workflow).toMatch(
      /skip_ci:\s+description: [^\n]+\s+required: false\s+default: false\s+type: boolean/u,
    );
    expect(workflow).toContain(
      "SKIP_CI: ${{ github.event_name == 'workflow_dispatch' && inputs.skip_ci }}",
    );
    expect(workflow).toContain("skipCi: process.env.SKIP_CI === 'true'");
    expect(workflow).toContain("ci_skipped: result.ciSkipped");
    expect(workflow).toContain("ci_skipped: ${{ steps.release.outputs.ci_skipped }}");
    expect(
      workflow.match(/CI_SKIPPED: \$\{\{ needs\.prepare\.outputs\.ci_skipped \}\}/gu),
    ).toHaveLength(2);
    expect(workflow.match(/skipCi: process\.env\.CI_SKIPPED === 'true'/gu)).toHaveLength(2);
    expect(workflow).toContain(
      "core.warning('CI validation was explicitly skipped for this release.')",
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
      5,
    );
    expect(
      workflow.match(/ref: \$\{\{ needs\.prepare\.outputs\.automation_sha \}\}/gu),
    ).toHaveLength(3);
    expect(workflow.match(/await verifyRelease\(/gu)).toHaveLength(2);
    expect(workflow).toContain("release-evidence.json");
    expect(workflow).toContain("timeout-minutes: 35");
    expect(workflow).toContain("waitForCi: true");
  });
});
