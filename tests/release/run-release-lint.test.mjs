import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runReleaseLint } from "../../tools/run-release-lint.mjs";

const parent = mkdtempSync(join(tmpdir(), "release-lint-route-"));
const root = join(parent, "source"),
  temporary = join(parent, "runner-temp");
mkdirSync(root);
mkdirSync(temporary);
writeFileSync(
  join(root, "package.json"),
  JSON.stringify({
    scripts: {
      lint: "eslint . && node tools/check-boundaries.mjs && node tools/check-ui-style.mjs && node tools/check-file-size.mjs",
    },
  }),
);
after(() => rmSync(parent, { recursive: true }));
const receipt = {
  schema: 1,
  decision: "approve-release-file-size-exception",
  principal: "Karl Chow",
  receipt_id: "KARL-SIZE-SYNTHETIC-FIXTURE",
  manifest_sha256: "a".repeat(64),
  candidate_sha: "b".repeat(40),
  candidate_tree: "c".repeat(40),
  approved_at: 1800000000,
  expires_at: 1800604800,
  revoked: false,
};
const environment = () => ({
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "karlorz/codex-host",
  GITHUB_ACTOR: "karlorz",
  GITHUB_ACTOR_ID: "142769090",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_RUN_ID: "999101",
  GITHUB_REF_NAME: "release/windows-linux-opt1-20261228",
  GITHUB_REF: "refs/heads/release/windows-linux-opt1-20261228",
  GITHUB_SHA: receipt.candidate_sha,
  FILE_SIZE_EXCEPTION_RECEIPT_JSON: JSON.stringify(receipt),
});

test("manual route uses literal npm arguments and private external exclusive receipt", () => {
  const calls = [];
  const result = runReleaseLint({
    rootDir: root,
    runnerTemp: temporary,
    env: environment(),
    execute: (args, options) => {
      calls.push({ args, options });
      return { status: 7 };
    },
  });
  assert.equal(result.status, 7);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    "run",
    "lint",
    "--",
    "--release-exception-receipt",
    result.receiptPath,
  ]);
  assert.equal(calls[0].options.cwd, realpathSync(root));
  assert.equal(statSync(result.receiptPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(result.receiptPath)), receipt);
  assert.throws(() =>
    runReleaseLint({
      rootDir: root,
      runnerTemp: temporary,
      env: environment(),
      execute: () => {
        throw Error("exclusive receipt must prevent a second invocation");
      },
    }),
  );
});
test("ambiguous child failure is attempted once and durable receipt prevents a repeat", () => {
  const env = { ...environment(), GITHUB_RUN_ID: "999102" };
  let calls = 0;
  const invoke = () =>
    runReleaseLint({
      rootDir: root,
      runnerTemp: temporary,
      env,
      execute: () => {
        calls += 1;
        return { status: null };
      },
    });
  assert.throws(invoke, /ambiguous; no retry/);
  assert.equal(calls, 1);
  assert.throws(invoke, /EEXIST/);
  assert.equal(calls, 1);
});
test("nonmanual/wrong actor/repository/attempt/ref/source and secret fields reject before writes", () => {
  const initial = readdirSync(temporary);
  for (const [key, value] of [
    ["GITHUB_EVENT_NAME", "push"],
    ["GITHUB_REPOSITORY", "other/repo"],
    ["GITHUB_ACTOR", "unknown"],
    ["GITHUB_ACTOR_ID", "1"],
    ["GITHUB_RUN_ATTEMPT", "2"],
    ["GITHUB_REF_NAME", "main"],
    ["GITHUB_REF", "refs/tags/release/windows-linux-opt1-20261228"],
    ["GITHUB_SHA", "d".repeat(40)],
  ]) {
    const env = environment();
    env[key] = value;
    assert.throws(() =>
      runReleaseLint({
        rootDir: root,
        runnerTemp: temporary,
        env,
        execute: () => {
          throw Error("must not execute");
        },
      }),
    );
  }
  for (const value of [
    "",
    "{",
    JSON.stringify({ ...receipt, token: "synthetic-rejected" }),
    " ".repeat(16385),
  ]) {
    const env = environment();
    env.FILE_SIZE_EXCEPTION_RECEIPT_JSON = value;
    assert.throws(() => runReleaseLint({ rootDir: root, runnerTemp: temporary, env }));
  }
  assert.deepEqual(readdirSync(temporary), initial);
});
test("runner temp inside checkout and drifted lint script fail closed", () => {
  assert.throws(() => runReleaseLint({ rootDir: root, runnerTemp: root, env: environment() }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { lint: "echo skipped" } }));
  assert.throws(() =>
    runReleaseLint({
      rootDir: root,
      runnerTemp: temporary,
      env: environment(),
    }),
  );
});
test("workflow keeps default lint and accepts receipt only through env on attended dispatch", () => {
  const workflow = readFileSync(
    resolve(import.meta.dirname, "../../.github/workflows/ci.yml"),
    "utf8",
  );
  assert.ok(
    workflow.includes(
      "if: github.event_name != 'workflow_dispatch' || inputs.file_size_exception_receipt == ''",
    ),
  );
  assert.ok(
    workflow.includes(
      "if: github.event_name == 'workflow_dispatch' && inputs.file_size_exception_receipt != ''",
    ),
  );
  assert.ok(workflow.includes("run: npm run lint"));
  assert.ok(
    workflow.includes(
      "FILE_SIZE_EXCEPTION_RECEIPT_JSON: ${{ inputs.file_size_exception_receipt }}",
    ),
  );
  assert.ok(workflow.includes("run: node tools/run-release-lint.mjs"));
  assert.ok(!workflow.includes("run: ${{ inputs.file_size_exception_receipt }}"));
});
