import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureNodeArchive, extractNodeRuntime } from "./node-runtime.mjs";
import { prepareNpmPackage } from "./prepare-npm.mjs";
import {
  MAX_ARCHIVE_BYTES,
  MAX_UNPACKED_BYTES,
  NODE_DIST_DARWIN_ARM64_ARCHIVE_BYTES,
  SCRATCH_ARTIFACT_RETENTION_DAYS,
  SCRATCH_EXECUTABLE_FILES,
  SCRATCH_REQUIRED_FILES,
  archiveScratchPayload,
  assertPayloadBundledNode,
  assertScratchInventory,
  bundledNodeVersion,
  copyDirectoryFiles,
  copyRegularFile,
  inventoryDigest,
  inventoryStagedFiles,
  readPackedVoiceAdmission,
  readScratchReceipt,
  scratchHostMatchesTarget,
  verifyScratchArchive,
  verifyScratchPayload,
  verifyScratchReceiptBinding,
  writeScratchManifest,
} from "./scratch-payload.mjs";
import { NODE_VERSION, releaseTarget } from "./targets.mjs";
import {
  VOICE_PROFILE_PINS_RELATIVE,
  VOICE_RELEASE_ARTIFACT_PATHS,
} from "./voice-release-artifacts.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export {
  MAX_ARCHIVE_BYTES,
  MAX_UNPACKED_BYTES,
  NODE_DIST_DARWIN_ARM64_ARCHIVE_BYTES,
  SCRATCH_EXECUTABLE_FILES,
  SCRATCH_REQUIRED_FILES,
  archiveScratchPayload,
  copyDirectoryFiles,
  scratchHostMatchesTarget,
  verifyScratchPayload,
};

function gitOutput(args, cwd = repositoryRoot) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

function rustcVersion(cwd = repositoryRoot) {
  const result = spawnSync("rustc", ["--version"], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error("rustc --version failed");
  return result.stdout.trim();
}

export async function stageScratchPayload({
  packageRoot,
  stagingRoot,
  target,
  sourceSha,
  sourceTree,
  packageVersion,
  nodeVersion,
  rustcVersion: rustc,
  packerNodePath = process.execPath,
  packerNodeVersion = process.versions.node,
}) {
  await rm(stagingRoot, { recursive: true, force: true });
  await mkdir(stagingRoot, { recursive: true });

  const npmFiles = [
    "bin/codexhost",
    "libexec/codexhost-shim",
    "app/host-runtime.mjs",
    "app/desktop-controller.mjs",
    "app/renderer-extension.js",
    "app/cpa-live-voice-hook.js",
    "app/overlay-voice-bootstrap.js",
    "app/console-server.mjs",
    "app/console-web.js",
    "app/desktop-mcp-client.mjs",
    "app/codexhost-distribution.json",
    ...VOICE_RELEASE_ARTIFACT_PATHS,
  ];
  for (const relative of npmFiles) {
    await copyRegularFile(
      path.join(packageRoot, relative),
      path.join(stagingRoot, relative),
      relative.startsWith("bin/") || relative.startsWith("libexec/"),
    );
  }
  await copyDirectoryFiles(path.join(packageRoot, "app/plugins"), stagingRoot, "app/plugins");

  const cacheDirectory = path.join(os.tmpdir(), "codexhost-scratch-node-cache");
  const archivePath = await ensureNodeArchive({ target, cacheDirectory });
  await extractNodeRuntime({ target, archivePath, payloadRoot: stagingRoot });

  await writeFile(
    path.join(stagingRoot, "PREPARATION_ONLY.txt"),
    [
      "This archive is scratch-voice preparation only.",
      "It is not voice acceptance, a GitHub Release, an npm publish, or a Desktop pin.",
      `source_sha ${sourceSha}`,
      `source_tree ${sourceTree}`,
      "",
    ].join("\n"),
    "utf8",
  );

  const admission = readPackedVoiceAdmission(
    await readFile(path.join(stagingRoot, VOICE_PROFILE_PINS_RELATIVE), "utf8"),
  );
  const { inventory, unpackedBytes } = await inventoryStagedFiles(stagingRoot);
  assertScratchInventory(inventory, unpackedBytes);

  const manifest = {
    preparationOnly: true,
    neverVoiceAcceptance: true,
    developerVoicePrepOnly: true,
    artifactRetentionDays: SCRATCH_ARTIFACT_RETENTION_DAYS,
    packedRendererVoicePin: admission.packedRendererVoicePin,
    reviewedDesktopVersions: admission.reviewedDesktopVersions,
    cryptographicSignature: false,
    integrityGuard: "sha256-mixup",
    sourceSha,
    sourceTree,
    packageVersion,
    target: target.id,
    rustTarget: target.rustTarget,
    nodeVersion,
    archiveCompression: "gzip",
    toolchain: {
      rustc,
      packerNode: packerNodePath,
      packerNodeVersion,
    },
    bounds: {
      maxArchiveBytes: MAX_ARCHIVE_BYTES,
      maxUnpackedBytes: MAX_UNPACKED_BYTES,
      unpackedBytes,
      officialNodeDistArchiveBytes: NODE_DIST_DARWIN_ARM64_ARCHIVE_BYTES,
    },
    files: inventory,
  };
  const written = await writeScratchManifest(stagingRoot, manifest);
  return {
    ...manifest,
    manifestSha256: written.sha256,
    inventorySha256: await inventoryDigest(inventory),
    admission,
  };
}

export async function prepareScratchArtifacts({
  root = repositoryRoot,
  targetName = "macos-arm64",
  outputDirectory,
}) {
  if (targetName !== "macos-arm64") {
    throw new Error(`scratch payload supports macos-arm64 only, got ${targetName}`);
  }
  const target = releaseTarget(targetName);
  if (!scratchHostMatchesTarget(target)) {
    throw new Error(
      `scratch payload requires darwin arm64 host, got ${process.platform} ${process.arch}`,
    );
  }
  const sourceSha = gitOutput(["rev-parse", "HEAD"], root);
  const sourceTree = gitOutput(["rev-parse", "HEAD^{tree}"], root);
  const packed = await prepareNpmPackage({ root, target, skipBuild: false, skipJsBuild: false });
  const stagingRoot = path.join(outputDirectory, "payload");
  const manifest = await stageScratchPayload({
    packageRoot: packed.packageRoot,
    stagingRoot,
    target,
    sourceSha,
    sourceTree,
    packageVersion: packed.version,
    nodeVersion: NODE_VERSION,
    rustcVersion: rustcVersion(root),
  });
  const nodePath = path.join(stagingRoot, "runtime", "node");
  const bundled = bundledNodeVersion(nodePath);
  if (bundled !== NODE_VERSION) {
    throw new Error(`bundled Node ${bundled} does not match declared ${NODE_VERSION}`);
  }
  const archivePath = path.join(outputDirectory, "scratch-voice-prep-macos-arm64.tar.gz");
  const archive = await archiveScratchPayload(stagingRoot, archivePath);
  const receipt = {
    preparationOnly: true,
    neverVoiceAcceptance: true,
    developerVoicePrepOnly: true,
    artifactRetentionDays: SCRATCH_ARTIFACT_RETENTION_DAYS,
    packedRendererVoicePin: manifest.packedRendererVoicePin,
    reviewedDesktopVersions: manifest.reviewedDesktopVersions,
    cryptographicSignature: false,
    integrityGuard: "sha256-mixup",
    sourceSha,
    sourceTree,
    target: target.id,
    manifestSha256: manifest.manifestSha256,
    inventorySha256: manifest.inventorySha256,
    inventoryCount: manifest.files.length,
    archive: {
      file: "scratch-voice-prep-macos-arm64.tar.gz",
      bytes: archive.archiveBytes,
      sha256: archive.sha256,
      compression: archive.compression,
    },
    declaredNodeVersion: NODE_VERSION,
    bundledNodeVersion: bundled,
    packerNodeVersion: process.versions.node,
    packerNodePath: process.execPath,
    unpackedBytes: manifest.bounds.unpackedBytes,
  };
  await writeFile(
    path.join(outputDirectory, "scratch-voice-prep-macos-arm64.sha256"),
    `${archive.sha256}  scratch-voice-prep-macos-arm64.tar.gz\n`,
  );
  await writeFile(
    path.join(outputDirectory, "scratch-voice-prep-macos-arm64.receipt.json"),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  return { ...manifest, archivePath, archive, receipt, bundledNodeVersion: bundled };
}

function requireArgument(arguments_, name) {
  const index = arguments_.indexOf(name);
  if (index === -1 || index + 1 >= arguments_.length) throw new Error(`${name} is required`);
  return arguments_[index + 1];
}

export function assertVerifyCliArgs(arguments_) {
  if (!arguments_.includes("--archive") || !arguments_.includes("--shafile")) {
    throw new Error("--verify requires --archive and --shafile");
  }
  requireArgument(arguments_, "--archive");
  requireArgument(arguments_, "--shafile");
  requireArgument(arguments_, "--receipt");
  requireArgument(arguments_, "--source-sha");
  requireArgument(arguments_, "--source-tree");
}

export async function main(arguments_ = process.argv.slice(2)) {
  if (arguments_.includes("--verify")) {
    assertVerifyCliArgs(arguments_);
    const admittedSourceSha = requireArgument(arguments_, "--source-sha");
    const admittedSourceTree = requireArgument(arguments_, "--source-tree");
    const receipt = await readScratchReceipt(
      path.resolve(requireArgument(arguments_, "--receipt")),
    );
    const archive = await verifyScratchArchive({
      archivePath: path.resolve(requireArgument(arguments_, "--archive")),
      shafilePath: path.resolve(requireArgument(arguments_, "--shafile")),
      receipt,
      admittedSourceSha,
      admittedSourceTree,
      requirePayloadFiles: true,
    });
    let payload;
    if (arguments_.includes("--payload")) {
      payload = await verifyScratchReceiptBinding({
        payloadRoot: path.resolve(requireArgument(arguments_, "--payload")),
        receipt,
        admittedSourceSha,
        admittedSourceTree,
      });
      assertPayloadBundledNode(payload.files, receipt.bundledNodeVersion);
    }
    console.log(
      JSON.stringify(
        {
          preparationOnly: true,
          neverVoiceAcceptance: true,
          developerVoicePrepOnly: true,
          packedRendererVoicePin:
            payload?.admission.packedRendererVoicePin ?? receipt.packedRendererVoicePin,
          reviewedDesktopVersions:
            payload?.admission.reviewedDesktopVersions ?? receipt.reviewedDesktopVersions,
          cryptographicSignature: false,
          integrityGuard: "sha256-mixup",
          sourceSha: receipt.sourceSha,
          sourceTree: receipt.sourceTree,
          target: receipt.target,
          manifestSha256: receipt.manifestSha256,
          inventorySha256: receipt.inventorySha256,
          bundledNodeVersion: receipt.bundledNodeVersion,
          archive: { sha256: archive.digest, bytes: archive.bytes },
          consumerFiles: payload ? Object.keys(payload.files) : undefined,
        },
        null,
        2,
      ),
    );
    return;
  }
  const prepared = await prepareScratchArtifacts({
    targetName: requireArgument(arguments_, "--target"),
    outputDirectory: path.resolve(requireArgument(arguments_, "--output-dir")),
  });
  console.log(
    JSON.stringify(
      {
        preparationOnly: true,
        neverVoiceAcceptance: true,
        sourceSha: prepared.sourceSha,
        sourceTree: prepared.sourceTree,
        archivePath: prepared.archivePath,
        archive: prepared.archive,
        receipt: prepared.receipt,
        unpackedBytes: prepared.bounds.unpackedBytes,
        files: prepared.files.length,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
