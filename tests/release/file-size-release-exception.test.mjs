import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  rmSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { runFileSizeCheck, SCAN_ROOTS } from "../../tools/check-file-size.mjs";

const sourceRoot = resolve(import.meta.dirname, "../..");
const sourceFiles = process.env.FILE_SIZE_FIXTURE_SOURCE ?? sourceRoot;
const parent = mkdtempSync(join(tmpdir(), "codexhost-size-exception-"));
const root = join(parent, "source");
mkdirSync(root);
const manifestPath = join(sourceRoot, "tools/file-size-release-exception.json");
const manifestBytes = readFileSync(manifestPath),
  manifest = JSON.parse(manifestBytes);
const manifestHash = createHash("sha256").update(manifestBytes).digest("hex");
for (const e of manifest.entries) {
  const path = join(root, e.file);
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(join(sourceFiles, e.file), path);
}
mkdirSync(join(root, "tools"), { recursive: true });
for (const file of [
  "check-file-size.mjs",
  "file-size-release-exception.mjs",
  "file-size-release-exception.json",
]) {
  copyFileSync(join(sourceRoot, "tools", file), join(root, "tools", file));
}
copyFileSync(
  join(sourceFiles, "tools/file-size-baseline.json"),
  join(root, "tools/file-size-baseline.json"),
);
const receiptPath = join(parent, "synthetic-owner-receipt.json");
const now = Math.floor(Date.now() / 1000);
const receipt = {
  schema: 1,
  decision: "approve-release-file-size-exception",
  principal: "Karl Chow",
  receipt_id: "KARL-SIZE-SYNTHETIC-FIXTURE",
  manifest_sha256: manifestHash,
  candidate_sha: "a".repeat(40),
  candidate_tree: "b".repeat(40),
  approved_at: now - 10,
  expires_at: now - 10 + 604800,
  revoked: false,
};
const reset = () => writeFileSync(receiptPath, JSON.stringify(receipt));
reset();
let drift = false;
const readGit = (_root, args) => {
  if (args[0] === "status") return drift ? " M changed\n" : "";
  if (args[0] === "ls-tree")
    return manifest.entries.map((e) => `100644 blob ${e.blob}\t${e.file}\0`).join("");
  return args[1] === "--show-toplevel"
    ? root
    : `${receipt.candidate_sha}\n${receipt.candidate_tree}\n`;
};
const options = () => ({
  rootDir: root,
  baselinePath: join(root, "tools/file-size-baseline.json"),
  releaseExceptionReceipt: receiptPath,
  releaseExceptionReadGit: readGit,
});
after(() => rmSync(parent, { recursive: true }));

test("default complete scanner preserves20 failures and baseline bytes without an exception", async () => {
  const baseline = readFileSync(join(root, "tools/file-size-baseline.json"));
  const result = await runFileSizeCheck({
    rootDir: root,
    baselinePath: options().baselinePath,
  });
  assert.equal(result.regressions.length, 20);
  assert.equal(result.exception, undefined);
  assert.deepEqual(readFileSync(options().baselinePath), baseline);
});
test("actual scan/content hashing + mocked Git boundary admits exact20 synthetic receipt", async () => {
  const result = await runFileSizeCheck(options());
  assert.equal(result.exception.state, "APPROVED_EXCEPTION");
  assert.equal(result.regressions.length, 0);
  assert.equal(result.originalRegressions.length, 20);
  assert.equal(
    result.exception.waived.reduce((n, e) => n + e.lines - e.allowed, 0),
    3160,
  );
});
test("missing, expired, revoked, malformed or differently bound receipt fails closed", async () => {
  for (const patch of [
    { principal: "unknown" },
    { expires_at: now - 1 },
    { revoked: true },
    { candidate_sha: "c".repeat(40) },
    { manifest_sha256: "wrong" },
    { expires_at: String(receipt.expires_at) },
  ]) {
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, ...patch }));
    const result = await runFileSizeCheck(options());
    assert.equal(result.exception.state, "REJECTED_EXCEPTION");
    assert.equal(result.regressions.length, 20);
  }
  reset();
  writeFileSync(`${receiptPath}.revoked`, "synthetic revocation");
  assert.equal((await runFileSizeCheck(options())).exception.state, "REJECTED_EXCEPTION");
  rmSync(`${receiptPath}.revoked`);
  assert.equal(
    (
      await runFileSizeCheck({
        ...options(),
        releaseExceptionReceipt: join(parent, "absent"),
      })
    ).exception.state,
    "REJECTED_EXCEPTION",
  );
});
test("same-line content edit, missing pinned file, and new violation are measured and rejected", async () => {
  const target = join(root, manifest.entries[0].file);
  const original = readFileSync(target);
  writeFileSync(target, Buffer.concat([Buffer.from(" "), original.subarray(1)]));
  const edited = await runFileSizeCheck(options());
  assert.equal(edited.exception.state, "REJECTED_EXCEPTION");
  assert.equal(edited.exception.reason, "content");
  writeFileSync(target, original);
  rmSync(target);
  assert.equal((await runFileSizeCheck(options())).exception.state, "REJECTED_EXCEPTION");
  writeFileSync(target, original);
  const extra = join(root, "packages/extra.ts");
  writeFileSync(extra, "// extra\n".repeat(1501));
  const result = await runFileSizeCheck(options());
  assert.equal(result.exception.state, "REJECTED_EXCEPTION");
  assert.equal(result.regressions.length, 21);
  rmSync(extra);
});
test("partial scan, alternate baseline/ceiling, dirty Git identity or changed gate rejects", async () => {
  assert.equal(
    (await runFileSizeCheck({ ...options(), scanRoots: ["crates"] })).exception.state,
    "REJECTED_EXCEPTION",
  );
  assert.equal(
    (await runFileSizeCheck({ ...options(), maxLines: 1600 })).exception.state,
    "REJECTED_EXCEPTION",
  );
  const alternate = join(root, "tools/alternate-baseline.json");
  copyFileSync(options().baselinePath, alternate);
  assert.equal(
    (await runFileSizeCheck({ ...options(), baselinePath: alternate })).exception.state,
    "REJECTED_EXCEPTION",
  );
  rmSync(alternate);
  drift = true;
  assert.equal((await runFileSizeCheck(options())).exception.state, "REJECTED_EXCEPTION");
  drift = false;
  const gate = join(root, "tools/check-file-size.mjs");
  const bytes = readFileSync(gate);
  writeFileSync(gate, Buffer.concat([bytes, Buffer.from("\n")]));
  assert.equal((await runFileSizeCheck(options())).exception.state, "REJECTED_EXCEPTION");
  writeFileSync(gate, bytes);
  assert.deepEqual(SCAN_ROOTS, manifest.scan_roots);
});
test("exception cannot update/seed baseline; actual default CLI fails instead of waiving", async () => {
  const before = readFileSync(options().baselinePath);
  await assert.rejects(runFileSizeCheck({ ...options(), update: true }));
  await assert.rejects(runFileSizeCheck({ ...options(), seed: true }));
  for (const args of [
    [],
    ["--release-exception-receipt"],
    ["--release-exception-receipt", receiptPath],
  ]) {
    const cli = spawnSync(process.execPath, [join(root, "tools/check-file-size.mjs"), ...args], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.notEqual(cli.status, 0); // There is no Git repo/real owner receipt in this fixture.
  }
  assert.deepEqual(readFileSync(options().baselinePath), before);
  assert.ok(lstatSync(root).isDirectory());
});
