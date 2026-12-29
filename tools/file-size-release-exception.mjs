import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, lstat, realpath } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve, relative, isAbsolute } from "node:path";

const manifestSha = "31729ea68880665f428ae981633a571e97808cc4d0fb0faf6535b81ac5adfec8";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const blob = (data) =>
  createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
const gitRead = (root, args) =>
  execFileSync("git", ["--no-optional-locks", "-C", root, ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    timeout: 10000,
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
const inside = (root, file) => {
  const path = relative(root, file);
  return (
    path !== "" &&
    !isAbsolute(path) &&
    path !== ".." &&
    !path.startsWith("../") &&
    !path.startsWith("..\\")
  );
};

// The receipt is a trusted local owner record, not a signature or authorization service.
// Caller must supply the complete original scanner result. No files are modified here.
export async function applyReleaseException({
  rootDir,
  baselinePath,
  scanRoots,
  ceiling,
  current,
  regressions,
  receiptPath,
  readGit = gitRead,
  now = Math.floor(Date.now() / 1000),
}) {
  let stage = "manifest";
  try {
    const root = await realpath(rootDir);
    const manifestBytes = await readFile(resolve(root, "tools/file-size-release-exception.json"));
    assert.equal(sha256(manifestBytes), manifestSha);
    const manifest = JSON.parse(manifestBytes);
    stage = "scan-policy";
    assert.deepEqual(scanRoots, manifest.scan_roots);
    assert.equal(ceiling, 1500);
    assert.equal(await realpath(baselinePath), resolve(root, "tools/file-size-baseline.json"));
    assert.equal(sha256(await readFile(baselinePath)), manifest.baseline_sha256);
    assert.equal(
      sha256(await readFile(resolve(root, "tools/check-file-size.mjs"))),
      manifest.integrated_checker_sha256,
    );
    stage = "receipt";
    const receiptFile = await realpath(receiptPath);
    assert.ok(!inside(root, receiptFile), "approval receipt must be outside the checkout");
    const info = await lstat(receiptPath);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 16384);
    let revoked = false;
    try {
      await lstat(`${receiptPath}.revoked`);
      revoked = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    assert.equal(revoked, false);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.equal(receipt.schema, 1);
    assert.equal(receipt.decision, "approve-release-file-size-exception");
    assert.equal(receipt.principal, "Karl Chow");
    assert.match(receipt.receipt_id, /^KARL-SIZE-[A-Z0-9-]+$/u);
    assert.equal(receipt.manifest_sha256, manifestSha);
    assert.equal(receipt.revoked, false);
    assert.ok([now, receipt.approved_at, receipt.expires_at].every(Number.isSafeInteger));
    assert.ok(receipt.approved_at <= now && now < receipt.expires_at);
    assert.equal(receipt.expires_at - receipt.approved_at, 604800);
    assert.equal(manifest.entries.length, 20);
    stage = "git-identity";
    const identity = () => {
      const [head, tree] = readGit(root, ["rev-parse", "HEAD", "HEAD^{tree}"]).trim().split("\n");
      return {
        head,
        tree,
        status: readGit(root, ["status", "--porcelain=v1", "--untracked-files=normal"]),
      };
    };
    assert.equal(await realpath(readGit(root, ["rev-parse", "--show-toplevel"]).trim()), root);
    const before = identity();
    assert.match(receipt.candidate_sha, /^[a-f0-9]{40}$/u);
    assert.match(receipt.candidate_tree, /^[a-f0-9]{40}$/u);
    assert.equal(before.head, receipt.candidate_sha);
    assert.equal(before.tree, receipt.candidate_tree);
    assert.equal(before.status, "");
    const paths = manifest.entries.map((e) => e.file);
    const records = readGit(root, ["ls-tree", "-r", "-z", "HEAD", "--", ...paths])
      .split("\0")
      .filter(Boolean);
    const tracked = new Map(
      records.map((record) => {
        const [prefix, file] = record.split("\t");
        return [file, prefix.split(" ")];
      }),
    );
    stage = "regression-set";
    const expected = manifest.entries.map(({ file, lines, allowed, kind }) => ({
      file,
      lines,
      allowed,
      kind,
    }));
    assert.deepEqual(regressions, expected);
    stage = "content";
    for (const entry of manifest.entries) {
      const file = resolve(root, entry.file);
      assert.ok(inside(root, await realpath(file)));
      const stat = await lstat(file);
      assert.ok(stat.isFile() && !stat.isSymbolicLink());
      const bytes = await readFile(file);
      const lines = bytes.length
        ? bytes.toString("utf8").split("\n").length - (bytes.at(-1) === 10 ? 1 : 0)
        : 0;
      assert.equal(current[entry.file], entry.lines);
      assert.equal(lines, entry.lines);
      assert.equal(sha256(bytes), entry.sha256);
      assert.equal(blob(bytes), entry.blob);
      assert.deepEqual(tracked.get(entry.file), ["100644", "blob", entry.blob]);
    }
    stage = "checkout-recheck";
    assert.deepEqual(identity(), before);
    return {
      state: "APPROVED_EXCEPTION",
      regressions: [],
      waived: regressions,
      expires_at: receipt.expires_at,
      receipt_id: receipt.receipt_id,
      manifest_sha256: manifestSha,
    };
  } catch {
    return {
      state: "REJECTED_EXCEPTION",
      reason: stage,
      regressions,
      waived: [],
    };
  }
}
