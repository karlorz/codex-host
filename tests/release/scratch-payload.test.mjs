import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { sha256File } from "../../scripts/release/node-runtime.mjs";
import {
  MAX_ARCHIVE_BYTES,
  MAX_UNPACKED_BYTES,
  NODE_DIST_DARWIN_ARM64_ARCHIVE_BYTES,
  SCRATCH_CONSUMER_FILES,
  SCRATCH_EXECUTABLE_FILES,
  SCRATCH_REQUIRED_FILES,
  archiveScratchPayload,
  assertAdmittedSource,
  assertSafeGzipTarEntries,
  assertScratchReceipt,
  assertScratchRelativeAllowed,
  assertVerifyCliArgs,
  canonicalizeScratchRelative,
  parseSha256File,
  copyDirectoryFiles,
  inspectGzipTarEntries,
  inventoryDigest,
  inventoryStagedFiles,
  readPackedVoiceAdmission,
  scratchHostMatchesTarget,
  verifyScratchArchive,
  verifyScratchPayload,
  verifyScratchReceiptBinding,
  writeScratchManifest,
} from "../../scripts/release/scratch-payload.mjs";
import { releaseTarget } from "../../scripts/release/targets.mjs";
import { scratchHarnessPluginInventoryPaths } from "../../scripts/release/harness-plugin-paths.mjs";
import { VOICE_PROFILE_PINS_RELATIVE } from "../../scripts/release/voice-release-artifacts.mjs";

const temporary = [];
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-scratch-payload-"));
  temporary.push(root);
  return root;
}
afterEach(async () => {
  for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true });
});

const SOURCE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SOURCE_TREE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FIXTURE_VOICE_PINS = {
  hashedVersion: "fixture-reviewed-pin",
  overlayHookDesktopVersions: ["fixture-reviewed-pin"],
};

async function writeFileAt(root, relative, content = `fixture:${relative}\n`) {
  const absolute = path.join(root, relative);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
  return absolute;
}

async function writeRequiredPayload(root) {
  for (const relative of SCRATCH_REQUIRED_FILES) {
    const content =
      relative === VOICE_PROFILE_PINS_RELATIVE
        ? `${JSON.stringify(FIXTURE_VOICE_PINS)}\n`
        : undefined;
    const absolute = await writeFileAt(root, relative, content);
    if (SCRATCH_EXECUTABLE_FILES.includes(relative)) await chmod(absolute, 0o755);
  }
}

async function payloadAdmission(root) {
  return readPackedVoiceAdmission(
    await readFile(path.join(root, VOICE_PROFILE_PINS_RELATIVE), "utf8"),
  );
}

async function writeManifestFromInventory(root, overrides = {}) {
  await rm(path.join(root, "MANIFEST.json"), { force: true });
  const admission = await payloadAdmission(root);
  const { inventory, unpackedBytes } = await inventoryStagedFiles(root);
  const manifest = {
    preparationOnly: true,
    neverVoiceAcceptance: true,
    developerVoicePrepOnly: true,
    artifactRetentionDays: 3,
    packedRendererVoicePin: admission.packedRendererVoicePin,
    reviewedDesktopVersions: admission.reviewedDesktopVersions,
    cryptographicSignature: false,
    integrityGuard: "sha256-mixup",
    sourceSha: SOURCE_SHA,
    sourceTree: SOURCE_TREE,
    packageVersion: "0.46.0-1",
    target: "macos-arm64",
    rustTarget: "aarch64-apple-darwin",
    nodeVersion: "24.22.1",
    archiveCompression: "gzip",
    toolchain: { rustc: "rustc 1.97.1", packerNode: "/node", packerNodeVersion: "22.22.0" },
    bounds: {
      maxArchiveBytes: MAX_ARCHIVE_BYTES,
      maxUnpackedBytes: MAX_UNPACKED_BYTES,
      unpackedBytes,
      officialNodeDistArchiveBytes: NODE_DIST_DARWIN_ARM64_ARCHIVE_BYTES,
    },
    files: inventory,
    ...overrides,
  };
  if (overrides.bounds) {
    manifest.bounds = { ...manifest.bounds, ...overrides.bounds };
  }
  if (overrides.files) manifest.files = overrides.files;
  await writeScratchManifest(root, manifest);
  return manifest;
}

describe("scratch payload staging", () => {
  it("loads plugin inventory without shared-contracts dist or prepare-npm", async () => {
    expect(SCRATCH_REQUIRED_FILES).toContain("app/plugins/enabled.json");
    expect(SCRATCH_REQUIRED_FILES).toContain("app/plugins/pi/plugin.mjs");
    const root = await fixture();
    const hooksPath = path.join(root, "block-shared-contracts-hooks.mjs");
    const blockerPath = path.join(root, "block-shared-contracts.mjs");
    await writeFile(
      hooksPath,
      `export async function resolve(specifier, context, nextResolve) {
  if (
    specifier === "@codexhost/shared-contracts" ||
    specifier.startsWith("@codexhost/shared-contracts/")
  ) {
    const error = new Error("shared-contracts dist is not built");
    error.code = "ERR_MODULE_NOT_FOUND";
    throw error;
  }
  return nextResolve(specifier, context);
}
`,
    );
    await writeFile(
      blockerPath,
      `import { register } from "node:module";
register(${JSON.stringify(pathToFileURL(hooksPath).href)});
`,
    );
    const blocker = pathToFileURL(blockerPath).href;
    const release = new URL("../../scripts/release/", import.meta.url);
    const spawnModule = (specifier) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          blocker,
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(specifier)});`,
        ],
        { encoding: "utf8", timeout: 15_000, env: { ...process.env, NO_COLOR: "1" } },
      );
    const payload = spawnModule(new URL("scratch-payload.mjs", release).href);
    expect(payload.status).toBe(0);
    expect(`${payload.stderr}${payload.stdout}`).not.toMatch(/shared-contracts/);
    const harness = spawnModule(new URL("harness-plugins.mjs", release).href);
    expect(harness.status).not.toBe(0);
    expect(`${harness.stderr}${harness.stdout}`).toMatch(
      /shared-contracts dist is not built|ERR_MODULE_NOT_FOUND/,
    );
    const missing = path.join(root, "nonexistent-build-outputs");
    const verify = spawnSync(
      process.execPath,
      [
        "--import",
        blocker,
        fileURLToPath(new URL("prepare-scratch-artifacts.mjs", release)),
        "--verify",
        "--archive",
        path.join(missing, "archive.tgz"),
        "--shafile",
        path.join(missing, "archive.sha256"),
        "--receipt",
        path.join(missing, "receipt.json"),
        "--source-sha",
        SOURCE_SHA,
        "--source-tree",
        SOURCE_TREE,
      ],
      { encoding: "utf8", timeout: 15_000, env: { ...process.env, NO_COLOR: "1" } },
    );
    expect(verify.status).not.toBe(0);
    const verifyOutput = `${verify.stderr}${verify.stdout}`;
    expect(verifyOutput).not.toMatch(/shared-contracts/);
    expect(verifyOutput).toMatch(/scratch receipt is unavailable/);
  });

  it("refuses scratch inventory IDs and path segments that escape the plugin", async () => {
    const root = await fixture();
    async function writeInventory(id, icon) {
      await mkdir(path.join(root, "scripts/release"), { recursive: true });
      await mkdir(path.join(root, "packages/adapters/sample"), { recursive: true });
      await writeFile(
        path.join(root, "scripts/release/harness-plugins.json"),
        `${JSON.stringify({ plugins: ["packages/adapters/sample"], runtimePackages: [] })}\n`,
      );
      await writeFile(
        path.join(root, "packages/adapters/sample/manifest.json"),
        `${JSON.stringify({ id, entry: "./plugin.mjs", icon })}\n`,
      );
    }
    await writeInventory("sample", "../escape.svg");
    expect(() => scratchHarnessPluginInventoryPaths("app/plugins", root)).toThrow(
      /stay inside|escaped/,
    );
    await writeInventory("sample", "./icon\0.svg");
    expect(() => scratchHarnessPluginInventoryPaths("app/plugins", root)).toThrow(
      /stay inside|escaped/,
    );
    await writeInventory("codex", "./icon.svg");
    expect(() => scratchHarnessPluginInventoryPaths("app/plugins", root)).toThrow(
      /official Codex identity is reserved/,
    );
    await writeInventory("../x", "./icon.svg");
    expect(() => scratchHarnessPluginInventoryPaths("app/plugins", root)).toThrow(
      /Invalid scratch plugin id/,
    );
  });

  it("binds scratch-voice-prep node -e source identity from extra argv", async () => {
    const workflow = await readFile(
      path.join(
        fileURLToPath(import.meta.url),
        "../../../.github/workflows/scratch-voice-prep.yml",
      ),
      "utf8",
    );
    const match = workflow.match(
      /node -e '\n(?<script>[\s\S]*?)\n          ' "\$HEAD_SHA" "\$TREE"/,
    );
    expect(match?.groups?.script).toMatch(/const sourceSha = process\.argv\[1\];/);
    expect(match?.groups?.script).toMatch(/const sourceTree = process\.argv\[2\];/);
    const probe = spawnSync(
      process.execPath,
      [
        "-e",
        "process.stdout.write(JSON.stringify([process.argv[1], process.argv[2]]))",
        SOURCE_SHA,
        SOURCE_TREE,
      ],
      { encoding: "utf8", timeout: 15_000, env: { ...process.env, NO_COLOR: "1" } },
    );
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual([SOURCE_SHA, SOURCE_TREE]);
    const root = await fixture();
    await mkdir(path.join(root, "payload"), { recursive: true });
    const identity = {
      sourceSha: SOURCE_SHA,
      sourceTree: SOURCE_TREE,
      packedRendererVoicePin: FIXTURE_VOICE_PINS.hashedVersion,
      reviewedDesktopVersions: [FIXTURE_VOICE_PINS.hashedVersion],
      cryptographicSignature: false,
    };
    await writeFile(
      path.join(root, "scratch-voice-prep-macos-arm64.receipt.json"),
      `${JSON.stringify(identity)}\n`,
    );
    await writeFile(path.join(root, "payload/MANIFEST.json"), `${JSON.stringify(identity)}\n`);
    const env = { ...process.env, NO_COLOR: "1", SCRATCH_OUTPUT: root };
    const ok = spawnSync(process.execPath, ["-e", match.groups.script, SOURCE_SHA, SOURCE_TREE], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    expect(ok.status).toBe(0);
    const bad = spawnSync(
      process.execPath,
      ["-e", match.groups.script, "c".repeat(40), SOURCE_TREE],
      { encoding: "utf8", timeout: 15_000, env },
    );
    expect(bad.status).not.toBe(0);
  });

  it("copies nested plugin files onto an immutable staging root", async () => {
    const source = await fixture();
    const staging = await fixture();
    await writeFileAt(source, "app/plugins/enabled.json", "enabled\n");
    await writeFileAt(source, "app/plugins/_shared/chunk.mjs", "shared\n");
    await writeFileAt(source, "app/plugins/example/plugin.mjs", "plugin\n");
    await writeFileAt(source, "app/plugins/example/nested/extra.mjs", "extra\n");
    await copyDirectoryFiles(path.join(source, "app/plugins"), staging, "app/plugins");
    expect(await readFile(path.join(staging, "app/plugins/enabled.json"), "utf8")).toBe(
      "enabled\n",
    );
    expect(await readFile(path.join(staging, "app/plugins/_shared/chunk.mjs"), "utf8")).toBe(
      "shared\n",
    );
    expect(await readFile(path.join(staging, "app/plugins/example/nested/extra.mjs"), "utf8")).toBe(
      "extra\n",
    );
    await expect(
      readFile(path.join(staging, "app/plugins/app/plugins/enabled.json")),
    ).rejects.toThrow();
  });

  it("refuses a symlink while copying nested plugin files", async () => {
    const source = await fixture();
    const staging = await fixture();
    await writeFileAt(source, "app/plugins/enabled.json");
    await symlink(
      path.join(source, "app/plugins/enabled.json"),
      path.join(source, "app/plugins/link.json"),
    );
    await expect(
      copyDirectoryFiles(path.join(source, "app/plugins"), staging, "app/plugins"),
    ).rejects.toThrow("symbolic link");
  });

  it("rejects excluded, empty, dot, backslash, and absolute relative paths", () => {
    expect(() => assertScratchRelativeAllowed("app/web/index.html")).toThrow("excluded prefix");
    expect(() =>
      assertScratchRelativeAllowed("libexec/CodexHost.app/Contents/MacOS/codexhost"),
    ).toThrow("excluded");
    expect(() => assertScratchRelativeAllowed("secret.pem")).toThrow("excluded path");
    expect(() => assertScratchRelativeAllowed("../escape")).toThrow(
      "scratch payload relative path is invalid: ../escape",
    );
    expect(() => canonicalizeScratchRelative(".")).toThrow("invalid");
    expect(() => canonicalizeScratchRelative("foo/")).toThrow("invalid");
    expect(() => canonicalizeScratchRelative("foo//bar")).toThrow("invalid");
    expect(() => canonicalizeScratchRelative("foo/./bar")).toThrow("invalid");
    expect(() => canonicalizeScratchRelative("foo\\bar")).toThrow("unsafe");
    expect(() => canonicalizeScratchRelative("/tmp/x")).toThrow("unsafe");
    expect(canonicalizeScratchRelative("./bin/codexhost")).toBe("bin/codexhost");
  });

  it("matches only darwin arm64 hosts", () => {
    const target = releaseTarget("macos-arm64");
    expect(scratchHostMatchesTarget(target, "darwin", "arm64")).toBe(true);
    expect(scratchHostMatchesTarget(target, "darwin", "x64")).toBe(false);
    expect(scratchHostMatchesTarget(target, "linux", "arm64")).toBe(false);
  });
});

describe("scratch payload verification", () => {
  it("accepts a packed fixture whose inventory and admitted source match", async () => {
    const root = await fixture();
    await writeRequiredPayload(root);
    await writeManifestFromInventory(root);
    const verified = await verifyScratchPayload({
      payloadRoot: root,
      admittedSourceSha: SOURCE_SHA,
      admittedSourceTree: SOURCE_TREE,
    });
    expect(verified.manifest.preparationOnly).toBe(true);
    expect(verified.manifest.neverVoiceAcceptance).toBe(true);
    expect(verified.manifest.developerVoicePrepOnly).toBe(true);
    expect(verified.manifest.packedRendererVoicePin).toBe(FIXTURE_VOICE_PINS.hashedVersion);
    expect(verified.admission.packedRendererVoicePin).toBe(FIXTURE_VOICE_PINS.hashedVersion);
    expect(verified.admission.reviewedDesktopVersions).toEqual([FIXTURE_VOICE_PINS.hashedVersion]);
    for (const [key, relative] of Object.entries(SCRATCH_CONSUMER_FILES)) {
      expect(verified.files[key]).toBe(path.join(root, relative));
    }
    expect(Object.keys(verified.files).sort()).toEqual(Object.keys(SCRATCH_CONSUMER_FILES).sort());
  });

  it("fails closed when packed pin is missing from reviewed overlay versions", async () => {
    const root = await fixture();
    await writeRequiredPayload(root);
    await writeFile(
      path.join(root, VOICE_PROFILE_PINS_RELATIVE),
      `${JSON.stringify({
        hashedVersion: "unreviewed-pin",
        overlayHookDesktopVersions: ["other-reviewed-pin"],
      })}\n`,
    );
    const { inventory, unpackedBytes } = await inventoryStagedFiles(root);
    await writeScratchManifest(root, {
      preparationOnly: true,
      neverVoiceAcceptance: true,
      developerVoicePrepOnly: true,
      packedRendererVoicePin: "unreviewed-pin",
      reviewedDesktopVersions: ["other-reviewed-pin"],
      sourceSha: SOURCE_SHA,
      sourceTree: SOURCE_TREE,
      bounds: {
        maxArchiveBytes: MAX_ARCHIVE_BYTES,
        maxUnpackedBytes: MAX_UNPACKED_BYTES,
        unpackedBytes,
      },
      files: inventory,
    });
    await expect(
      verifyScratchPayload({
        payloadRoot: root,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("reviewed overlay");
  });

  it("fails closed on corrupt, missing, outside, symlink, and identity errors", async () => {
    const root = await fixture();
    await writeRequiredPayload(root);
    await writeManifestFromInventory(root);

    await writeFile(path.join(root, "MANIFEST.json"), "{not-json");
    await expect(
      verifyScratchPayload({
        payloadRoot: root,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("corrupt");

    await writeManifestFromInventory(root);
    await expect(
      verifyScratchPayload({
        payloadRoot: root,
        admittedSourceSha: "cccccccccccccccccccccccccccccccccccccccc",
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("admitted source");

    const missing = await fixture();
    await expect(
      verifyScratchPayload({
        payloadRoot: missing,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("missing");

    const escaped = await fixture();
    await writeRequiredPayload(escaped);
    const admission = await payloadAdmission(escaped);
    const { inventory, unpackedBytes } = await inventoryStagedFiles(escaped);
    await writeScratchManifest(escaped, {
      preparationOnly: true,
      neverVoiceAcceptance: true,
      developerVoicePrepOnly: true,
      packedRendererVoicePin: admission.packedRendererVoicePin,
      reviewedDesktopVersions: admission.reviewedDesktopVersions,
      sourceSha: SOURCE_SHA,
      sourceTree: SOURCE_TREE,
      bounds: {
        maxArchiveBytes: MAX_ARCHIVE_BYTES,
        maxUnpackedBytes: MAX_UNPACKED_BYTES,
        unpackedBytes,
      },
      files: [
        ...inventory,
        {
          path: "../escape",
          bytes: 1,
          mode: "644",
          sha256: "0".repeat(64),
        },
      ],
    });
    await expect(
      verifyScratchPayload({
        payloadRoot: escaped,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("scratch payload relative path is invalid: ../escape");

    const linked = await fixture();
    await writeRequiredPayload(linked);
    await writeManifestFromInventory(linked);
    await rm(path.join(linked, "runtime/node"));
    await symlink("/usr/bin/true", path.join(linked, "runtime/node"));
    await expect(
      verifyScratchPayload({
        payloadRoot: linked,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("symbolic link");

    const duplicate = await fixture();
    await writeRequiredPayload(duplicate);
    const staged = await inventoryStagedFiles(duplicate);
    const duplicateAdmission = await payloadAdmission(duplicate);
    await writeScratchManifest(duplicate, {
      preparationOnly: true,
      neverVoiceAcceptance: true,
      developerVoicePrepOnly: true,
      packedRendererVoicePin: duplicateAdmission.packedRendererVoicePin,
      reviewedDesktopVersions: duplicateAdmission.reviewedDesktopVersions,
      sourceSha: SOURCE_SHA,
      sourceTree: SOURCE_TREE,
      bounds: {
        maxArchiveBytes: MAX_ARCHIVE_BYTES,
        maxUnpackedBytes: MAX_UNPACKED_BYTES,
        unpackedBytes: staged.unpackedBytes,
      },
      files: [...staged.inventory, staged.inventory[0]],
    });
    await expect(
      verifyScratchPayload({
        payloadRoot: duplicate,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("duplicate identity");
  });

  it("fails closed on missing consumer paths, mode mismatch, and hash mismatch", async () => {
    for (const relative of Object.values(SCRATCH_CONSUMER_FILES)) {
      const root = await fixture();
      await writeRequiredPayload(root);
      await rm(path.join(root, relative), { force: true });
      await writeManifestFromInventory(root);
      await expect(
        verifyScratchPayload({
          payloadRoot: root,
          admittedSourceSha: SOURCE_SHA,
          admittedSourceTree: SOURCE_TREE,
        }),
      ).rejects.toThrow(/missing required files|missing/u);
    }

    const modeRoot = await fixture();
    await writeRequiredPayload(modeRoot);
    await writeManifestFromInventory(modeRoot);
    await chmod(path.join(modeRoot, "bin/codexhost"), 0o644);
    await expect(
      verifyScratchPayload({
        payloadRoot: modeRoot,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("mode mismatch");

    const hashRoot = await fixture();
    await writeRequiredPayload(hashRoot);
    await writeManifestFromInventory(hashRoot);
    const original = await readFile(path.join(hashRoot, "app/console-server.mjs"), "utf8");
    await writeFile(path.join(hashRoot, "app/console-server.mjs"), `X${original.slice(1)}`);
    await expect(
      verifyScratchPayload({
        payloadRoot: hashRoot,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("hash mismatch");

    const canonicalRoot = await fixture();
    await writeRequiredPayload(canonicalRoot);
    const staged = await inventoryStagedFiles(canonicalRoot);
    const admission = await payloadAdmission(canonicalRoot);
    await writeScratchManifest(canonicalRoot, {
      preparationOnly: true,
      neverVoiceAcceptance: true,
      developerVoicePrepOnly: true,
      packedRendererVoicePin: admission.packedRendererVoicePin,
      reviewedDesktopVersions: admission.reviewedDesktopVersions,
      sourceSha: SOURCE_SHA,
      sourceTree: SOURCE_TREE,
      bounds: {
        maxArchiveBytes: MAX_ARCHIVE_BYTES,
        maxUnpackedBytes: MAX_UNPACKED_BYTES,
        unpackedBytes: staged.unpackedBytes,
      },
      files: staged.inventory.map((entry, index) =>
        index === 0 ? { ...entry, path: `./${entry.path}` } : entry,
      ),
    });
    await expect(
      verifyScratchPayload({
        payloadRoot: canonicalRoot,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("not canonical");
  });
});

function ustarHeader({ name, size, typeflag = "0", mode = "644", linkname = "" }) {
  const header = Buffer.alloc(512);
  Buffer.from(name).copy(header, 0, 0, 100);
  header.write(`${mode.padStart(7, "0")}\0`, 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  header.write(
    `${Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, "0")}\0`,
    136,
    12,
    "utf8",
  );
  header[156] = typeflag.charCodeAt(0);
  if (linkname) Buffer.from(linkname).copy(header, 157, 0, 100);
  header.write("ustar\0", 257, 6, "utf8");
  header.write("00", 263, 2, "utf8");
  header.fill(32, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
  return header;
}

function makeGzipTar(files, { trailerBytes = 1024, extra } = {}) {
  const parts = [];
  for (const file of files) {
    const content = Buffer.from(file.content ?? "");
    parts.push(
      ustarHeader({
        name: file.name,
        size: file.size ?? content.length,
        typeflag: file.typeflag ?? "0",
        mode: file.mode ?? "644",
        linkname: file.linkname ?? "",
      }),
    );
    parts.push(content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(trailerBytes));
  if (extra) parts.push(extra);
  return gzipSync(Buffer.concat(parts));
}

async function writeReceipt(
  root,
  { archiveBytes, archiveSha256, manifestSha256, inventory, unpackedBytes },
  overrides = {},
) {
  const receipt = {
    preparationOnly: true,
    neverVoiceAcceptance: true,
    developerVoicePrepOnly: true,
    artifactRetentionDays: 3,
    packedRendererVoicePin: FIXTURE_VOICE_PINS.hashedVersion,
    reviewedDesktopVersions: [FIXTURE_VOICE_PINS.hashedVersion],
    cryptographicSignature: false,
    integrityGuard: "sha256-mixup",
    sourceSha: SOURCE_SHA,
    sourceTree: SOURCE_TREE,
    target: "macos-arm64",
    manifestSha256,
    inventorySha256: await inventoryDigest(inventory),
    inventoryCount: inventory.length,
    archive: {
      file: "scratch-voice-prep-macos-arm64.tar.gz",
      bytes: archiveBytes,
      sha256: archiveSha256,
      compression: "gzip",
    },
    declaredNodeVersion: "24.22.1",
    bundledNodeVersion: "24.22.1",
    packerNodeVersion: "22.22.0",
    packerNodePath: "/node",
    unpackedBytes,
    ...overrides,
  };
  const receiptPath = path.join(root, "scratch-voice-prep-macos-arm64.receipt.json");
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { receipt, receiptPath };
}

describe("scratch archive and receipt binding", () => {
  it("verifies gzip archive sha256 against shafile and receipt before treating entries as safe", async () => {
    const root = await fixture();
    const archivePath = path.join(root, "scratch-voice-prep-macos-arm64.tar.gz");
    const bytes = makeGzipTar([
      { name: "PREPARATION_ONLY.txt", content: "prep\n" },
      { name: "app/plugins/enabled.json", content: "{}\n" },
    ]);
    await writeFile(archivePath, bytes);
    const digest = await sha256File(archivePath);
    const shafilePath = path.join(root, "scratch-voice-prep-macos-arm64.sha256");
    await writeFile(shafilePath, `${digest}  scratch-voice-prep-macos-arm64.tar.gz\n`);
    const { receipt } = await writeReceipt(root, {
      archiveBytes: bytes.length,
      archiveSha256: digest,
      manifestSha256: "a".repeat(64),
      inventory: [{ path: "PREPARATION_ONLY.txt", bytes: 5, mode: "644", sha256: "b".repeat(64) }],
      unpackedBytes: 5,
    });
    const verified = await verifyScratchArchive({
      archivePath,
      shafilePath,
      receipt,
      admittedSourceSha: SOURCE_SHA,
      admittedSourceTree: SOURCE_TREE,
      requirePayloadFiles: false,
    });
    expect(verified.digest).toBe(digest);
    expect(assertScratchRelativeAllowed("PREPARATION_ONLY.txt")).toBe("PREPARATION_ONLY.txt");
    const names = (await inspectGzipTarEntries(archivePath)).map((entry) => entry.name);
    expect(names).toContain("PREPARATION_ONLY.txt");
  });

  it("refuses symlink, path-escape, shafile mismatch, and receipt archive mismatch", async () => {
    const root = await fixture();
    const linked = makeGzipTar([
      { name: "runtime/node", content: "node", typeflag: "2", linkname: "/usr/bin/true" },
    ]);
    const linkedPath = path.join(root, "linked.tar.gz");
    await writeFile(linkedPath, linked);
    await expect(inspectGzipTarEntries(linkedPath).then((entries) => entries)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ typeflag: "2" })]),
    );
    const { receipt: linkedReceipt } = await writeReceipt(root, {
      archiveBytes: linked.length,
      archiveSha256: await sha256File(linkedPath),
      manifestSha256: "a".repeat(64),
      inventory: [{ path: "runtime/node", bytes: 4, mode: "755", sha256: "b".repeat(64) }],
      unpackedBytes: 4,
    });
    const linkedSha = path.join(root, "linked.sha256");
    await writeFile(
      linkedSha,
      `${linkedReceipt.archive.sha256}  scratch-voice-prep-macos-arm64.tar.gz\n`,
    );
    await expect(
      verifyScratchArchive({
        archivePath: linkedPath,
        shafilePath: linkedSha,
        receipt: linkedReceipt,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
        requirePayloadFiles: false,
      }),
    ).rejects.toThrow("link");

    const escapedBytes = makeGzipTar([{ name: "../escape", content: "x" }]);
    const escapedPath = path.join(root, "escaped.tar.gz");
    await writeFile(escapedPath, escapedBytes);
    const escapedDigest = await sha256File(escapedPath);
    const { receipt: escapedReceipt } = await writeReceipt(root, {
      archiveBytes: escapedBytes.length,
      archiveSha256: escapedDigest,
      manifestSha256: "a".repeat(64),
      inventory: [{ path: "../escape", bytes: 1, mode: "644", sha256: "b".repeat(64) }],
      unpackedBytes: 1,
    });
    const escapedSha = path.join(root, "escaped.sha256");
    await writeFile(escapedSha, `${escapedDigest}  scratch-voice-prep-macos-arm64.tar.gz\n`);
    await expect(
      verifyScratchArchive({
        archivePath: escapedPath,
        shafilePath: escapedSha,
        receipt: escapedReceipt,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
        requirePayloadFiles: false,
      }),
    ).rejects.toThrow("scratch payload relative path is invalid: ../escape");

    const good = makeGzipTar([{ name: "PREPARATION_ONLY.txt", content: "prep\n" }]);
    const goodPath = path.join(root, "scratch-voice-prep-macos-arm64.tar.gz");
    await writeFile(goodPath, good);
    const digest = await sha256File(goodPath);
    const { receipt } = await writeReceipt(root, {
      archiveBytes: good.length,
      archiveSha256: digest,
      manifestSha256: "a".repeat(64),
      inventory: [{ path: "PREPARATION_ONLY.txt", bytes: 5, mode: "644", sha256: "b".repeat(64) }],
      unpackedBytes: 5,
    });
    const wrongSha = path.join(root, "wrong.sha256");
    await writeFile(wrongSha, `${"c".repeat(64)}  scratch-voice-prep-macos-arm64.tar.gz\n`);
    await expect(
      verifyScratchArchive({
        archivePath: goodPath,
        shafilePath: wrongSha,
        receipt,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
        requirePayloadFiles: false,
      }),
    ).rejects.toThrow("sha256 file");
    const mutated = { ...receipt, archive: { ...receipt.archive, sha256: "d".repeat(64) } };
    const goodSha = path.join(root, "good.sha256");
    await writeFile(goodSha, `${digest}  scratch-voice-prep-macos-arm64.tar.gz\n`);
    await expect(
      verifyScratchArchive({
        archivePath: goodPath,
        shafilePath: goodSha,
        receipt: mutated,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
        requirePayloadFiles: false,
      }),
    ).rejects.toThrow("receipt");
  });

  it("refuses one-block trailer, trailing nonzero, truncation, gzip bomb, hardlink, and full-width size", async () => {
    const root = await fixture();
    const oneBlock = makeGzipTar([{ name: "PREPARATION_ONLY.txt", content: "prep\n" }], {
      trailerBytes: 512,
    });
    const oneBlockPath = path.join(root, "one-block.tar.gz");
    await writeFile(oneBlockPath, oneBlock);
    await expect(inspectGzipTarEntries(oneBlockPath)).rejects.toThrow("trailer");

    const twoBlock = makeGzipTar([{ name: "PREPARATION_ONLY.txt", content: "prep\n" }], {
      trailerBytes: 1024,
    });
    const twoBlockPath = path.join(root, "two-block.tar.gz");
    await writeFile(twoBlockPath, twoBlock);
    await expect(inspectGzipTarEntries(twoBlockPath)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "PREPARATION_ONLY.txt", size: 5 })]),
    );

    const trailing = makeGzipTar([{ name: "PREPARATION_ONLY.txt", content: "prep\n" }], {
      extra: Buffer.alloc(512, 1),
    });
    const trailingPath = path.join(root, "trailing.tar.gz");
    await writeFile(trailingPath, trailing);
    await expect(inspectGzipTarEntries(trailingPath)).rejects.toThrow("after tar trailer");

    const truncatedPath = path.join(root, "truncated.tar.gz");
    await writeFile(
      truncatedPath,
      gzipSync(ustarHeader({ name: "PREPARATION_ONLY.txt", size: 100 })),
    );
    await expect(inspectGzipTarEntries(truncatedPath)).rejects.toThrow("truncated");

    const bombPath = path.join(root, "bomb.tar.gz");
    await writeFile(bombPath, gzipSync(Buffer.alloc(8192)));
    await expect(inspectGzipTarEntries(bombPath, { maxInflatedBytes: 1024 })).rejects.toThrow(
      "inflated size",
    );

    const hardlink = makeGzipTar([
      { name: "runtime/node", content: "node", typeflag: "1", linkname: "runtime/other" },
    ]);
    const hardlinkPath = path.join(root, "hardlink.tar.gz");
    await writeFile(hardlinkPath, hardlink);
    const digest = await sha256File(hardlinkPath);
    const { receipt } = await writeReceipt(root, {
      archiveBytes: hardlink.length,
      archiveSha256: digest,
      manifestSha256: "a".repeat(64),
      inventory: [{ path: "runtime/node", bytes: 4, mode: "755", sha256: "b".repeat(64) }],
      unpackedBytes: 4,
    });
    const shafilePath = path.join(root, "hardlink.sha256");
    await writeFile(shafilePath, `${digest}  scratch-voice-prep-macos-arm64.tar.gz\n`);
    await expect(
      verifyScratchArchive({
        archivePath: hardlinkPath,
        shafilePath,
        receipt,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
        requirePayloadFiles: false,
      }),
    ).rejects.toThrow("link");

    const header = Buffer.alloc(512);
    Buffer.from("PREPARATION_ONLY.txt").copy(header, 0);
    header.write("0000644\0", 100, 8, "utf8");
    header.write("0000000\0", 108, 8, "utf8");
    header.write("0000000\0", 116, 8, "utf8");
    header[124] = 0xef;
    header[125] = 0xbc;
    header[126] = 0x90;
    header.write("ustar\0", 257, 6, "utf8");
    header.fill(32, 148, 156);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
    const widePath = path.join(root, "wide.tar.gz");
    await writeFile(widePath, gzipSync(Buffer.concat([header, Buffer.alloc(1024)])));
    await expect(inspectGzipTarEntries(widePath)).rejects.toThrow("malformed");
  });

  it("accepts one trailing slash on ustar directories and rejects pax path overrides", async () => {
    expect(
      assertSafeGzipTarEntries([
        { name: "./", typeflag: "5", size: 0 },
        { name: "./libexec/", typeflag: "5", size: 0 },
        { name: "libexec/", typeflag: "5", size: 0 },
        { name: "PREPARATION_ONLY.txt", typeflag: "0", size: 5 },
      ]).files,
    ).toEqual([{ path: "PREPARATION_ONLY.txt", bytes: 5 }]);

    expect(() =>
      assertSafeGzipTarEntries([{ name: "../escape/", typeflag: "5", size: 0 }]),
    ).toThrow("scratch payload relative path is invalid: ../escape");
    expect(() => assertSafeGzipTarEntries([{ name: "../escape", typeflag: "5", size: 0 }])).toThrow(
      "scratch payload relative path is invalid: ../escape",
    );
    expect(() => assertSafeGzipTarEntries([{ name: "foo//", typeflag: "5", size: 0 }])).toThrow(
      "invalid",
    );
    expect(() => assertSafeGzipTarEntries([{ name: "foo\\bar/", typeflag: "5", size: 0 }])).toThrow(
      "unsafe",
    );
    expect(() => assertSafeGzipTarEntries([{ name: "foo/", typeflag: "0", size: 1 }])).toThrow(
      "invalid",
    );

    const root = await fixture();
    const paxBytes = makeGzipTar([
      { name: "safe.txt", typeflag: "x", content: "18 path=../escape\n" },
      { name: "safe.txt", content: "ok\n" },
    ]);
    const paxPath = path.join(root, "pax.tar.gz");
    await writeFile(paxPath, paxBytes);
    const paxEntries = await inspectGzipTarEntries(paxPath);
    expect(paxEntries.map((entry) => ({ name: entry.name, typeflag: entry.typeflag }))).toEqual(
      expect.arrayContaining([
        { name: "safe.txt", typeflag: "x" },
        { name: "safe.txt", typeflag: "0" },
      ]),
    );
    expect(() => assertSafeGzipTarEntries(paxEntries)).toThrow("unsupported tar type x");
    expect(() =>
      assertSafeGzipTarEntries([
        { name: "./PaxHeaders.0/", typeflag: "g", size: 8 },
        { name: "PREPARATION_ONLY.txt", typeflag: "0", size: 1 },
      ]),
    ).toThrow("unsupported tar type g");
  });

  it("binds receipt manifestSha256, inventory, target, pin, and source to the extracted payload", async () => {
    const root = await fixture();
    await writeRequiredPayload(root);
    await writeManifestFromInventory(root);
    const manifestPath = path.join(root, "MANIFEST.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const { receipt } = await writeReceipt(root, {
      archiveBytes: 12,
      archiveSha256: "e".repeat(64),
      manifestSha256: await sha256File(manifestPath),
      inventory: manifest.files,
      unpackedBytes: manifest.bounds.unpackedBytes,
    });
    const verified = await verifyScratchReceiptBinding({
      payloadRoot: root,
      receipt,
      admittedSourceSha: SOURCE_SHA,
      admittedSourceTree: SOURCE_TREE,
    });
    expect(verified.files.consoleServer).toBe(
      path.join(root, SCRATCH_CONSUMER_FILES.consoleServer),
    );
    expect(verified.files.pluginsEnabled).toBe(
      path.join(root, SCRATCH_CONSUMER_FILES.pluginsEnabled),
    );
    expect(verified.receipt.target).toBe("macos-arm64");
    expect(verified.receipt.bundledNodeVersion).toBe("24.22.1");
    expect(verified.receipt.packedRendererVoicePin).toBe(verified.admission.packedRendererVoicePin);

    const wrongManifest = {
      ...receipt,
      manifestSha256: "f".repeat(64),
    };
    await expect(
      verifyScratchReceiptBinding({
        payloadRoot: root,
        receipt: wrongManifest,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("manifestSha256");

    await expect(
      verifyScratchReceiptBinding({
        payloadRoot: root,
        receipt: { ...receipt, bundledNodeVersion: "0.0.0", declaredNodeVersion: "0.0.0" },
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("declared Node");

    await expect(
      verifyScratchReceiptBinding({
        payloadRoot: root,
        receipt: { ...receipt, packedRendererVoicePin: "other-pin" },
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("packedRendererVoicePin");

    await expect(
      verifyScratchReceiptBinding({
        payloadRoot: root,
        receipt: { ...receipt, item: "139" },
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("item");

    await expect(
      verifyScratchReceiptBinding({
        payloadRoot: root,
        receipt: { ...receipt, artifactRetentionDays: 7 },
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      }),
    ).rejects.toThrow("artifactRetentionDays");

    expect(() => assertScratchReceipt({ ...receipt, cryptographicSignature: undefined })).toThrow(
      "cryptographic signature",
    );
    expect(() => assertScratchReceipt({ ...receipt, integrityGuard: undefined })).toThrow(
      "integrityGuard",
    );
    expect(() => assertAdmittedSource(undefined, SOURCE_TREE)).toThrow("admitted source SHA");
    await expect(
      verifyScratchArchive({
        archivePath: path.join(root, "missing.tar.gz"),
        shafilePath: path.join(root, "missing.sha256"),
        receipt,
        requirePayloadFiles: false,
      }),
    ).rejects.toThrow("admitted source");

    await expect(
      writeReceipt(
        root,
        {
          archiveBytes: 12,
          archiveSha256: "e".repeat(64),
          manifestSha256: await sha256File(manifestPath),
          inventory: manifest.files,
          unpackedBytes: manifest.bounds.unpackedBytes,
        },
        { inventoryCount: 1.5 },
      ).then(({ receipt: bad }) =>
        verifyScratchReceiptBinding({
          payloadRoot: root,
          receipt: bad,
          admittedSourceSha: SOURCE_SHA,
          admittedSourceTree: SOURCE_TREE,
        }),
      ),
    ).rejects.toThrow("inventoryCount");
  });

  it.skipIf(process.platform === "win32")(
    "roundtrips archiveScratchPayload through inspect and payload verify",
    async () => {
      const staging = await fixture();
      await writeRequiredPayload(staging);
      await writeManifestFromInventory(staging);
      const out = await fixture();
      const archivePath = path.join(out, "scratch-voice-prep-macos-arm64.tar.gz");
      const archived = await archiveScratchPayload(staging, archivePath);
      const entries = await inspectGzipTarEntries(archivePath);
      expect(
        assertSafeGzipTarEntries(entries, { requirePayloadFiles: true }).unpackedBytes,
      ).toBeGreaterThan(0);
      const digest = await sha256File(archivePath);
      const shafilePath = path.join(out, "scratch-voice-prep-macos-arm64.sha256");
      await writeFile(shafilePath, `${digest}  scratch-voice-prep-macos-arm64.tar.gz\n`);
      const manifestPath = path.join(staging, "MANIFEST.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      const { receipt } = await writeReceipt(out, {
        archiveBytes: archived.archiveBytes,
        archiveSha256: archived.sha256,
        manifestSha256: await sha256File(manifestPath),
        inventory: manifest.files,
        unpackedBytes: manifest.bounds.unpackedBytes,
      });
      await verifyScratchArchive({
        archivePath,
        shafilePath,
        receipt,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
        requirePayloadFiles: true,
      });
      const extracted = await fixture();
      const extract = spawnSync("tar", ["-xzf", archivePath, "-C", extracted], {
        encoding: "utf8",
      });
      expect(extract.status).toBe(0);
      const verified = await verifyScratchPayload({
        payloadRoot: extracted,
        admittedSourceSha: SOURCE_SHA,
        admittedSourceTree: SOURCE_TREE,
      });
      expect(verified.files.hostRuntime).toBe(path.join(extracted, "app/host-runtime.mjs"));
      expect(verified.admission.packedRendererVoicePin).toBe(FIXTURE_VOICE_PINS.hashedVersion);
    },
  );

  it("requires --archive and --shafile for --verify", () => {
    expect(() => assertVerifyCliArgs(["--verify", "--receipt", "r.json"])).toThrow(
      "--verify requires --archive and --shafile",
    );
    expect(() =>
      assertVerifyCliArgs(["--verify", "--archive", "a.tgz", "--receipt", "r.json"]),
    ).toThrow("--verify requires --archive and --shafile");
    expect(() =>
      assertVerifyCliArgs([
        "--verify",
        "--payload",
        "payload",
        "--receipt",
        "r.json",
        "--source-sha",
        SOURCE_SHA,
        "--source-tree",
        SOURCE_TREE,
      ]),
    ).toThrow("--verify requires --archive and --shafile");
    expect(() =>
      assertVerifyCliArgs([
        "--verify",
        "--archive",
        "a.tgz",
        "--shafile",
        "a.sha256",
        "--receipt",
        "r.json",
        "--source-sha",
        SOURCE_SHA,
        "--source-tree",
        SOURCE_TREE,
      ]),
    ).not.toThrow();
  });

  it("rejects extra sha256 lines and accepts a single terminating newline", () => {
    const digest = "a".repeat(64);
    const line = `${digest}  scratch-voice-prep-macos-arm64.tar.gz`;
    expect(parseSha256File(`${line}\n`, "scratch-voice-prep-macos-arm64.tar.gz")).toEqual({
      sha256: digest,
      file: "scratch-voice-prep-macos-arm64.tar.gz",
    });
    expect(() => parseSha256File(`${line}\nextra\n`)).toThrow("exactly one line");
    expect(() => parseSha256File(`${line}\n\n`)).toThrow("exactly one line");
  });
});
