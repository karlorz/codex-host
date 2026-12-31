#!/usr/bin/env node
/**
 * Publication-only routing and formal macOS signing gates for Release packages.
 * Tag push and default manual dispatch publish npm/GitHub artifacts only.
 * Relay fleet, CDN, R2, and CNB uploads/pruning require an explicit
 * workflow_dispatch input `side_effects=enable`.
 */
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FORMAL_MACOS_SIGNING_SECRET_NAMES = Object.freeze([
  "MACOS_SIGN_P12_BASE64",
  "MACOS_SIGN_P12_PASSWORD",
  "APPLE_API_KEY_P8_BASE64",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER_ID",
]);

export const PUBLICATION_SIDE_EFFECT_JOBS = Object.freeze([
  "sync-relay-v2-cdn",
  "sync-relay-v2-r2",
  "deploy-relay-v2-fleet",
  "sync-cnb-release",
  "sync-release-r2",
]);

export const PUBLICATION_CORE_JOBS = Object.freeze([
  "prepare",
  "build-js-shared",
  "package",
  "publish-npm",
  "android-apk",
  "relay-v2-binaries",
  "publish-release",
]);

export const SIDE_EFFECTS_INPUT_SKIP = "skip";
export const SIDE_EFFECTS_INPUT_ENABLE = "enable";
export const SIDE_EFFECTS_INPUT_VALUES = Object.freeze([
  SIDE_EFFECTS_INPUT_SKIP,
  SIDE_EFFECTS_INPUT_ENABLE,
]);

/** GitHub Actions expression that actually enables side-effect jobs. */
export const WORKFLOW_SIDE_EFFECTS_ENABLE_EXPRESSION =
  "github.event_name == 'workflow_dispatch' && inputs.side_effects == 'enable'";

function isPresentSecret(value) {
  return typeof value === "string" && value.trim() !== "";
}

export function listMissingFormalMacosSigningSecrets(env = process.env) {
  return FORMAL_MACOS_SIGNING_SECRET_NAMES.filter((name) => !isPresentSecret(env?.[name]));
}

/**
 * Formal public macOS release requires Developer ID signing, notarization, and
 * stapling. Any missing prerequisite fails closed, including the all-empty case.
 * Local `scripts/release/macos/package.sh` ad-hoc identity remains for development
 * outside this workflow.
 */
export function assertFormalMacosSigningPrerequisites(env = process.env) {
  const missing = listMissingFormalMacosSigningSecrets(env);
  if (missing.length > 0) {
    throw new Error(
      `Formal public macOS release requires Developer ID signing, notarization, and stapling. Missing secrets: ${missing.join(" ")}`,
    );
  }
  return { ok: true, missing: [] };
}

function sanitizeOutputLine(value) {
  return String(value ?? "").replace(/[\r\n]+/gu, " ");
}

/**
 * Side-effect uploads/pruning stay off unless this exact manual dispatch opt-in
 * is present. Tag push has no inputs and therefore cannot enable them.
 * Numeric fork suffixes such as 0.68.2-0 do not change this policy.
 */
export function resolvePublicationSideEffects({ eventName = "", sideEffectsInput = "" } = {}) {
  const event = typeof eventName === "string" ? eventName.trim() : "";
  const raw = typeof sideEffectsInput === "string" ? sideEffectsInput.trim() : "";
  const input = raw || SIDE_EFFECTS_INPUT_SKIP;

  if (event !== "workflow_dispatch") {
    return {
      enabled: false,
      eventName: event,
      input,
      reason:
        "publication-only default: tag push and non-dispatch runs never enable Relay fleet, CDN, R2, or CNB uploads/pruning",
      jobs: [...PUBLICATION_SIDE_EFFECT_JOBS],
    };
  }

  if (input === SIDE_EFFECTS_INPUT_ENABLE) {
    return {
      enabled: true,
      eventName: event,
      input,
      reason: "explicit workflow_dispatch side_effects=enable",
      jobs: [...PUBLICATION_SIDE_EFFECT_JOBS],
    };
  }

  return {
    enabled: false,
    eventName: event,
    input,
    reason:
      "publication-only default: workflow_dispatch requires side_effects=enable for Relay fleet, CDN, R2, and CNB uploads/pruning",
    jobs: [...PUBLICATION_SIDE_EFFECT_JOBS],
  };
}

export function formatPublicationSideEffectsGithubOutput(result) {
  return [
    `side_effects=${result.enabled ? "true" : "false"}`,
    `side_effects_reason=${sanitizeOutputLine(result.reason)}`,
  ].join("\n");
}

export function jobIfEnablesPublicationSideEffects(ifExpression) {
  if (typeof ifExpression !== "string" || ifExpression.trim() === "") return false;
  const collapsed = ifExpression.replace(/\s+/gu, " ").trim();
  return collapsed.includes(WORKFLOW_SIDE_EFFECTS_ENABLE_EXPRESSION);
}

function parseCliArguments(argv) {
  const command = argv[0];
  const options = { command, githubOutput: "" };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--github-output") {
      if (i + 1 >= argv.length) {
        throw new Error("missing value for --github-output");
      }
      i += 1;
      options.githubOutput = argv[i];
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

export async function runPublicationPolicyCli(
  argv,
  { env = process.env, stdout = process.stdout } = {},
) {
  const options = parseCliArguments(argv);
  if (options.command === "assert-macos-signing") {
    const result = assertFormalMacosSigningPrerequisites(env);
    stdout.write(`${JSON.stringify(result)}\n`);
    return result;
  }
  if (options.command === "resolve-side-effects") {
    const result = resolvePublicationSideEffects({
      eventName: env.EVENT_NAME || env.GITHUB_EVENT_NAME || "",
      sideEffectsInput: env.SIDE_EFFECTS_INPUT || "",
    });
    const body = `${formatPublicationSideEffectsGithubOutput(result)}\n`;
    const githubOutput = options.githubOutput || env.GITHUB_OUTPUT || "";
    if (githubOutput) {
      await appendFile(githubOutput, body, "utf8");
    }
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  throw new Error(
    `unknown command "${options.command ?? ""}": expected assert-macos-signing or resolve-side-effects`,
  );
}

async function main(argv) {
  await runPublicationPolicyCli(argv);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
