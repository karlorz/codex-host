import assert from "node:assert/strict";
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const expectedLint =
  "eslint . && node tools/check-boundaries.mjs && node tools/check-ui-style.mjs && node tools/check-file-size.mjs";
const receiptKeys = [
  "schema",
  "decision",
  "principal",
  "receipt_id",
  "manifest_sha256",
  "candidate_sha",
  "candidate_tree",
  "approved_at",
  "expires_at",
  "revoked",
].sort();
const run = (args, options) =>
  spawnSync("npm", args, { ...options, stdio: "inherit", shell: false });

// This attended CI route does not create owner authority. It accepts only an
// already approved nonsecret receipt supplied as data, never shell source.
export function runReleaseLint({ rootDir, runnerTemp, env = process.env, execute = run } = {}) {
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REPOSITORY, "karlorz/codex-host");
  assert.equal(env.GITHUB_ACTOR, "karlorz");
  assert.equal(env.GITHUB_ACTOR_ID, "142769090");
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  assert.match(env.GITHUB_RUN_ID, /^[1-9][0-9]*$/u);
  assert.equal(env.GITHUB_REF_NAME, "release/windows-linux-opt1-20261228");
  assert.equal(env.GITHUB_REF, "refs/heads/release/windows-linux-opt1-20261228");
  assert.equal(typeof env.FILE_SIZE_EXCEPTION_RECEIPT_JSON, "string");
  assert.ok(Buffer.byteLength(env.FILE_SIZE_EXCEPTION_RECEIPT_JSON) <= 16384);
  const receipt = JSON.parse(env.FILE_SIZE_EXCEPTION_RECEIPT_JSON);
  assert.deepEqual(
    Object.keys(receipt).sort(),
    receiptKeys,
    "only nonsecret receipt fields are accepted",
  );
  assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/u);
  assert.equal(receipt.candidate_sha, env.GITHUB_SHA);
  const root = realpathSync(rootDir);
  const temporary = realpathSync(runnerTemp);
  const rel = relative(root, temporary);
  assert.ok(
    rel !== "" &&
      (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")),
    "runner temporary directory must be outside the checkout",
  );
  assert.equal(
    JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts?.lint,
    expectedLint,
  );
  const receiptPath = resolve(temporary, `codexhost-size-receipt-${env.GITHUB_RUN_ID}-1.json`);
  writeFileSync(receiptPath, JSON.stringify(receipt) + "\n", {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  // npm appends these literal arguments to the existing lint script's final checker.
  // The preceding ESLint/boundary/UI checks are not replaced or skipped.
  const result = execute(["run", "lint", "--", "--release-exception-receipt", receiptPath], {
    cwd: root,
  });
  assert.ok(Number.isInteger(result.status), "lint invocation failed or is ambiguous; no retry");
  return { status: result.status, receiptPath };
}

const isMain =
  process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    process.exitCode = runReleaseLint({
      rootDir: resolve(import.meta.dirname, ".."),
      runnerTemp: process.env.RUNNER_TEMP,
    }).status;
  } catch {
    console.error(
      "Explicit file-size receipt lint admission failed; receipt not printed; no retry.",
    );
    process.exitCode = 1;
  }
}
