import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  FORMAL_MACOS_SIGNING_SECRET_NAMES,
  PUBLICATION_CORE_JOBS,
  PUBLICATION_SIDE_EFFECT_JOBS,
  SIDE_EFFECTS_INPUT_ENABLE,
  SIDE_EFFECTS_INPUT_SKIP,
  WORKFLOW_SIDE_EFFECTS_ENABLE_EXPRESSION,
  assertFormalMacosSigningPrerequisites,
  jobIfEnablesPublicationSideEffects,
  listMissingFormalMacosSigningSecrets,
  resolvePublicationSideEffects,
  runPublicationPolicyCli,
} from "../../scripts/release/publication-policy.mjs";
import {
  loadElectronRuntimeConfig,
  resolveReleaseElectronRuntimeAcquisition,
} from "../../scripts/release/electron-runtime.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const helperPath = path.join(repositoryRoot, "scripts/release/publication-policy.mjs");
const workflowPath = path.join(repositoryRoot, ".github/workflows/release-packages.yml");
const tempDirs = [];

async function makeTempDir(prefix = "codexhost-publication-policy-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function completeSigningEnv(overrides = {}) {
  return {
    MACOS_SIGN_P12_BASE64: "p12",
    MACOS_SIGN_P12_PASSWORD: "pw",
    APPLE_API_KEY_P8_BASE64: "p8",
    APPLE_API_KEY_ID: "key",
    APPLE_API_ISSUER_ID: "issuer",
    ...overrides,
  };
}

describe("scripts/release/publication-policy.mjs", () => {
  describe("formal macOS signing gate", () => {
    it("fails closed when every Apple secret is missing", () => {
      const env = completeSigningEnv({
        MACOS_SIGN_P12_BASE64: "",
        MACOS_SIGN_P12_PASSWORD: "  ",
        APPLE_API_KEY_P8_BASE64: "",
        APPLE_API_KEY_ID: "",
        APPLE_API_ISSUER_ID: "",
      });
      expect(listMissingFormalMacosSigningSecrets(env)).toEqual([
        ...FORMAL_MACOS_SIGNING_SECRET_NAMES,
      ]);
      expect(() => assertFormalMacosSigningPrerequisites(env)).toThrow(
        /Formal public macOS release requires Developer ID signing, notarization, and stapling/,
      );
      expect(() => assertFormalMacosSigningPrerequisites(env)).toThrow(
        /MACOS_SIGN_P12_BASE64 MACOS_SIGN_P12_PASSWORD APPLE_API_KEY_P8_BASE64 APPLE_API_KEY_ID APPLE_API_ISSUER_ID/,
      );
    });

    it("fails closed when only some Apple secrets are present", () => {
      const env = completeSigningEnv({
        MACOS_SIGN_P12_BASE64: "",
        APPLE_API_ISSUER_ID: "issuer",
      });
      expect(listMissingFormalMacosSigningSecrets(env)).toEqual(["MACOS_SIGN_P12_BASE64"]);
      expect(() => assertFormalMacosSigningPrerequisites(env)).toThrow("MACOS_SIGN_P12_BASE64");
    });

    it("accepts a complete formal signing secret set", () => {
      expect(assertFormalMacosSigningPrerequisites(completeSigningEnv())).toEqual({
        ok: true,
        missing: [],
      });
    });

    it("runs the real CLI entrypoint and exits 1 when secrets are missing", () => {
      const missing = spawnSync(process.execPath, [helperPath, "assert-macos-signing"], {
        encoding: "utf8",
        env: {
          ...process.env,
          MACOS_SIGN_P12_BASE64: "",
          MACOS_SIGN_P12_PASSWORD: "",
          APPLE_API_KEY_P8_BASE64: "",
          APPLE_API_KEY_ID: "",
          APPLE_API_ISSUER_ID: "",
        },
      });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("Formal public macOS release requires Developer ID signing");
      expect(missing.stderr).toContain("MACOS_SIGN_P12_BASE64");

      const complete = spawnSync(process.execPath, [helperPath, "assert-macos-signing"], {
        encoding: "utf8",
        env: { ...process.env, ...completeSigningEnv() },
      });
      expect(complete.status).toBe(0);
      expect(JSON.parse(complete.stdout)).toEqual({ ok: true, missing: [] });
    });
  });

  describe("publication-only side-effect routing", () => {
    it("keeps fleet/CDN/R2/CNB off for tag push and other non-dispatch events", () => {
      for (const eventName of ["push", "schedule", "release", ""]) {
        const result = resolvePublicationSideEffects({
          eventName,
          sideEffectsInput: SIDE_EFFECTS_INPUT_ENABLE,
        });
        expect(result.enabled, eventName).toBe(false);
        expect(result.jobs).toEqual([...PUBLICATION_SIDE_EFFECT_JOBS]);
        expect(result.reason).toContain("tag push");
      }
    });

    it("keeps side effects off for manual dispatch unless side_effects=enable", () => {
      for (const sideEffectsInput of [SIDE_EFFECTS_INPUT_SKIP, "", "auto", "true", "1"]) {
        const result = resolvePublicationSideEffects({
          eventName: "workflow_dispatch",
          sideEffectsInput,
        });
        expect(result.enabled, sideEffectsInput || "<empty>").toBe(false);
      }
    });

    it("enables side effects only on explicit workflow_dispatch side_effects=enable", () => {
      const result = resolvePublicationSideEffects({
        eventName: "workflow_dispatch",
        sideEffectsInput: SIDE_EFFECTS_INPUT_ENABLE,
      });
      expect(result.enabled).toBe(true);
      expect(result.input).toBe("enable");
      expect(result.jobs).toEqual([
        "sync-relay-v2-cdn",
        "sync-relay-v2-r2",
        "deploy-relay-v2-fleet",
        "sync-cnb-release",
        "sync-release-r2",
      ]);
    });

    it("does not treat a numeric fork suffix as a side-effect switch", () => {
      const tagPush = resolvePublicationSideEffects({
        eventName: "push",
        sideEffectsInput: "0.68.2-0",
      });
      const dispatch = resolvePublicationSideEffects({
        eventName: "workflow_dispatch",
        sideEffectsInput: "0.68.2-0",
      });
      expect(tagPush.enabled).toBe(false);
      expect(dispatch.enabled).toBe(false);
    });

    it("writes GitHub output through the real CLI entrypoint", async () => {
      const dir = await makeTempDir();
      const githubOutput = path.join(dir, "github-output");
      await writeFile(githubOutput, "", "utf8");
      const chunks = [];
      const result = await runPublicationPolicyCli(
        ["resolve-side-effects", "--github-output", githubOutput],
        {
          env: {
            EVENT_NAME: "push",
            SIDE_EFFECTS_INPUT: "enable",
          },
          stdout: {
            write(chunk) {
              chunks.push(String(chunk));
              return true;
            },
          },
        },
      );
      expect(result.enabled).toBe(false);
      const output = await readFile(githubOutput, "utf8");
      expect(output).toContain("side_effects=false");
      expect(output).toContain("publication-only default");
      expect(chunks.join("")).toContain('"enabled": false');

      const dispatched = spawnSync(
        process.execPath,
        [helperPath, "resolve-side-effects", "--github-output", githubOutput],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            EVENT_NAME: "workflow_dispatch",
            SIDE_EFFECTS_INPUT: "enable",
          },
        },
      );
      expect(dispatched.status).toBe(0);
      expect(JSON.parse(dispatched.stdout).enabled).toBe(true);
      expect(await readFile(githubOutput, "utf8")).toContain("side_effects=true");
    });
  });
});

describe("Release packages publication-only workflow wiring", () => {
  async function loadWorkflow() {
    const text = await readFile(workflowPath, "utf8");
    return { text, parsed: parseYaml(text) };
  }

  it("downloads the Electron runtime from config.githubRepo rather than github.repository", async () => {
    const { text, parsed } = await loadWorkflow();
    const fetchStep = parsed.jobs.package.steps.find(
      (step) => step.name === "Fetch and unpack prebuilt Electron runtime skeleton",
    );
    const resolveStep = parsed.jobs.package.steps.find(
      (step) => step.name === "Resolve pinned Electron runtime skeleton metadata",
    );
    expect(resolveStep.run).toContain("resolveReleaseElectronRuntimeAcquisition");
    expect(fetchStep.run).toContain('--repo "$GITHUB_REPO"');
    expect(fetchStep.run).toContain("item.githubRepo");
    expect(fetchStep.run).not.toContain("${{ github.repository }}");

    const fetchSection = text.slice(
      text.indexOf("Fetch and unpack prebuilt Electron runtime skeleton"),
      text.indexOf("Import macOS signing certificate"),
    );
    expect(fetchSection).not.toContain("github.repository");
    expect(fetchSection).toContain("verifyElectronRuntimeArchive");
    expect(fetchSection).toContain("requirePinned: true");

    const config = loadElectronRuntimeConfig();
    const plan = resolveReleaseElectronRuntimeAcquisition(["macos-arm64"]);
    expect(plan.githubRepo).toBe("BytePioneer-AI/codex-host");
    expect(plan.githubRepo).toBe(config.githubRepo);
    expect(plan.items[0].githubRepo).toBe(config.githubRepo);
    expect(plan.items[0].sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(plan.items[0].size).toBeGreaterThan(0);
    expect(plan.cacheKey).toContain(plan.items[0].sha256);
  });

  it("fails closed on formal macOS signing instead of all-missing ad-hoc fallback", async () => {
    const { text, parsed } = await loadWorkflow();
    const signStep = parsed.jobs.package.steps.find(
      (step) => step.name === "Import macOS signing certificate",
    );
    expect(signStep.run).toContain("scripts/release/publication-policy.mjs assert-macos-signing");
    expect(signStep.run).not.toContain("falling back to ad-hoc");
    expect(signStep.run).not.toContain("CODEXHOST_MACOS_SIGN_IDENTITY=-");
    expect(text).not.toContain(
      "No Apple credentials configured; falling back to ad-hoc macOS signing.",
    );

    const notarize = parsed.jobs.package.steps.find(
      (step) => step.name === "Notarize and staple macOS DMG",
    );
    expect(notarize.if).toContain("CODEXHOST_MACOS_SIGN_IDENTITY != '-'");
  });

  it("suppresses fleet, CDN, Relay R2, full R2, and CNB prune routes on tag push and default dispatch", async () => {
    const { parsed } = await loadWorkflow();
    expect(parsed.on.push.tags).toEqual(["v*"]);
    expect(parsed.on.workflow_dispatch.inputs.side_effects.default).toBe("skip");
    expect(parsed.on.workflow_dispatch.inputs.side_effects.options).toEqual(["skip", "enable"]);
    expect(parsed.on.workflow_dispatch.inputs.relay_v2_rollout.options).toContain("skip");

    for (const jobId of PUBLICATION_SIDE_EFFECT_JOBS) {
      const job = parsed.jobs[jobId];
      expect(job, jobId).toBeTruthy();
      expect(jobIfEnablesPublicationSideEffects(job.if), jobId).toBe(true);
      expect(String(job.if).replace(/\s+/gu, " ")).toContain(
        WORKFLOW_SIDE_EFFECTS_ENABLE_EXPRESSION,
      );
    }

    const relayR2 = parsed.jobs["sync-relay-v2-r2"].steps.find((step) =>
      String(step.run ?? "").includes("--prune-only"),
    );
    expect(relayR2.run).toContain("--prefix relay-v2/");
    expect(relayR2.run).toContain("--keep 3");

    const fullR2 = parsed.jobs["sync-release-r2"].steps.find((step) =>
      String(step.run ?? "").includes("sync-r2.mjs"),
    );
    expect(fullR2.run).toContain("--keep 2");

    const cnb = parsed.jobs["sync-cnb-release"].steps.find((step) =>
      String(step.run ?? "").includes("sync-cnb.mjs"),
    );
    expect(cnb.run).toContain("--keep 15");

    const fleetDetect = parsed.jobs["deploy-relay-v2-fleet"].steps.find(
      (step) => step.name === "Detect Relay v2 rollout mode",
    );
    expect(fleetDetect.env.ROLLOUT_OVERRIDE).toContain("inputs.relay_v2_rollout");
  });

  it("leaves npm/GitHub/app publication jobs independent of side_effects", async () => {
    const { parsed } = await loadWorkflow();
    for (const jobId of PUBLICATION_CORE_JOBS) {
      const job = parsed.jobs[jobId];
      expect(job, jobId).toBeTruthy();
      expect(jobIfEnablesPublicationSideEffects(job.if), jobId).toBe(false);
    }
    expect(parsed.jobs.prepare.if).toBeUndefined();
    expect(parsed.jobs.package.if).toBeUndefined();
    expect(String(parsed.jobs["publish-npm"].if ?? "")).not.toContain("side_effects");
    expect(String(parsed.jobs["publish-release"].if ?? "")).not.toContain("side_effects");
    expect(parsed.jobs["publish-release"].if).toContain("needs.prepare.outputs.npm_tag != 'test'");
  });
});
