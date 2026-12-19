import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { createGunzip } from "node:zlib";

import { scratchHarnessPluginInventoryPaths } from "./harness-plugin-paths.mjs";
import { sha256File } from "./node-runtime.mjs";
import {
  VOICE_PROFILE_PINS_RELATIVE,
  VOICE_RELEASE_ARTIFACT_PATHS,
  parseVoiceProfilePins,
} from "./voice-release-artifacts.mjs";

/** Official node-v24.22.1-darwin-arm64.tar.gz Content-Length from nodejs.org (Last-Modified 2026-10-20). */
export const NODE_DIST_DARWIN_ARM64_ARCHIVE_BYTES = 53062778;

/** GitHub artifact retention hint for cleanup. Not a permanent PR-scope contract. */
export const SCRATCH_ARTIFACT_RETENTION_DAYS = 3;

// Uncompressed 96 MiB cannot hold the darwin-arm64 Node Mach-O plus Host/Controller/renderer/plugins.
// Archives are gzip-compressed. 96 MiB compressed is ~1.9x the official full Node distro gzip (50.59 MiB).
// 256 MiB unpacked covers that Node binary plus the scratch app/plugin subset with headroom.
export const MAX_ARCHIVE_BYTES = 96 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_INFLATED_TAR_BYTES = MAX_UNPACKED_BYTES + 1024 * 1024;
const MAX_INVENTORY_COUNT = 100_000;

export const SCRATCH_EXECUTABLE_FILES = Object.freeze([
  "bin/codexhost",
  "libexec/codexhost-shim",
  "runtime/node",
]);

export const SCRATCH_REQUIRED_FILES = Object.freeze([
  ...SCRATCH_EXECUTABLE_FILES,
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
  ...scratchHarnessPluginInventoryPaths(),
  "licenses/Node.js-LICENSE.txt",
  "PREPARATION_ONLY.txt",
]);

export const SCRATCH_CONSUMER_FILES = Object.freeze({
  launcher: "bin/codexhost",
  shim: "libexec/codexhost-shim",
  node: "runtime/node",
  hostRuntime: "app/host-runtime.mjs",
  controller: "app/desktop-controller.mjs",
  renderer: "app/renderer-extension.js",
  consoleServer: "app/console-server.mjs",
  consoleWeb: "app/console-web.js",
  pluginsEnabled: "app/plugins/enabled.json",
});

const FORBIDDEN_RELATIVE =
  /(?:^|\/)(?:\.codex|\.codexhost|ChatGPT\.app|CodexHost\.app|Sparkle|\.env(?:$|\.)|credentials|id_ed25519)(?:\/|$)|[.]pem$/iu;

const FORBIDDEN_PREFIXES = Object.freeze([
  "app/web/",
  "app/web-modules/",
  "libexec/CodexHost.app/",
  "libexec/codexhost-updater",
  "libexec/codexhost-shell",
  "node_modules/",
  "target/",
]);

export function assertSafeInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} is not a safe integer in range`);
  }
  return value;
}

export function assertAdmittedSource(admittedSourceSha, admittedSourceTree) {
  if (typeof admittedSourceSha !== "string" || !/^[0-9a-f]{40}$/u.test(admittedSourceSha)) {
    throw new Error("admitted source SHA is required");
  }
  if (typeof admittedSourceTree !== "string" || !/^[0-9a-f]{40}$/u.test(admittedSourceTree)) {
    throw new Error("admitted source tree is required");
  }
  return { admittedSourceSha, admittedSourceTree };
}

export function canonicalizeScratchRelative(relative) {
  if (typeof relative !== "string" || relative.includes("\0")) {
    throw new Error(`scratch payload relative path is unsafe: ${relative}`);
  }
  const slashNormalized = relative.replaceAll("\\", "/");
  if (
    path.posix.isAbsolute(slashNormalized) ||
    path.win32.isAbsolute(slashNormalized) ||
    path.win32.isAbsolute(relative)
  ) {
    throw new Error(`scratch payload relative path is unsafe: ${relative}`);
  }
  if (relative.includes("\\")) {
    throw new Error(`scratch payload relative path is unsafe: ${relative}`);
  }
  const parts = slashNormalized.split("/");
  while (parts[0] === ".") parts.shift();
  if (parts.length === 0 || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`scratch payload relative path is invalid: ${relative}`);
  }
  return parts.join("/");
}

export function assertScratchRelativeAllowed(relative) {
  const normalized = canonicalizeScratchRelative(relative);
  if (FORBIDDEN_RELATIVE.test(normalized)) {
    throw new Error(`scratch payload contains excluded path: ${normalized}`);
  }
  if (
    FORBIDDEN_PREFIXES.some(
      (prefix) => normalized === prefix.replace(/\/$/u, "") || normalized.startsWith(prefix),
    )
  ) {
    throw new Error(`scratch payload contains excluded prefix: ${normalized}`);
  }
  return normalized;
}

export async function requireRegularFile(filePath, label) {
  const metadata = await lstat(filePath).catch((error) => {
    throw new Error(`${label} is unavailable: ${error.message}`);
  });
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
  return metadata;
}

export async function copyRegularFile(source, destination, executable = false) {
  await requireRegularFile(source, destination);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
  if (executable) await chmod(destination, 0o755);
}

export async function copyDirectoryFiles(sourceRoot, stagingRoot, relativePrefix) {
  const entries = await readdir(sourceRoot, { withFileTypes: true });
  for (const entry of entries) {
    const relative = path.posix.join(relativePrefix, entry.name);
    const source = path.join(sourceRoot, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`scratch payload refuses symbolic link: ${relative}`);
    }
    if (entry.isDirectory()) {
      await copyDirectoryFiles(source, stagingRoot, relative);
      continue;
    }
    if (!entry.isFile()) throw new Error(`scratch payload contains a non-file: ${relative}`);
    assertScratchRelativeAllowed(relative);
    await copyRegularFile(source, path.join(stagingRoot, relative));
  }
}

export async function walkRelativeFiles(root, prefix = "") {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const relative = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    const absolute = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`scratch payload contains a symbolic link: ${relative}`);
    }
    if (entry.isDirectory()) files.push(...(await walkRelativeFiles(absolute, relative)));
    else if (entry.isFile()) {
      files.push({ absolute, relative: assertScratchRelativeAllowed(relative) });
    } else throw new Error(`scratch payload contains a non-file: ${relative}`);
  }
  return files;
}

export async function assertRegularFileInside(root, relative) {
  const normalized = assertScratchRelativeAllowed(relative);
  const rootResolved = path.resolve(root);
  const rootMeta = await lstat(rootResolved);
  if (rootMeta.isSymbolicLink() || !rootMeta.isDirectory()) {
    throw new Error(`scratch payload root is not a real directory: ${rootResolved}`);
  }
  let current = rootResolved;
  const parts = normalized.split("/");
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const metadata = await lstat(current).catch((error) => {
      throw new Error(`scratch payload path is missing: ${normalized} (${error.message})`);
    });
    if (metadata.isSymbolicLink()) {
      throw new Error(`scratch payload path is a symbolic link: ${normalized}`);
    }
    if (index < parts.length - 1) {
      if (!metadata.isDirectory()) {
        throw new Error(`scratch payload path is not a directory: ${normalized}`);
      }
      continue;
    }
    if (!metadata.isFile()) {
      throw new Error(`scratch payload path is not a regular file: ${normalized}`);
    }
    const escaped = path.relative(rootResolved, current);
    if (escaped.startsWith("..") || path.isAbsolute(escaped)) {
      throw new Error(`scratch payload path escaped root: ${normalized}`);
    }
    return { absolute: current, metadata, relative: normalized };
  }
  throw new Error(`scratch payload path is invalid: ${normalized}`);
}

export function scratchHostMatchesTarget(target, platform = process.platform, arch = process.arch) {
  return (
    platform === "darwin" &&
    arch === "arm64" &&
    target?.hostPlatform === "darwin" &&
    target?.installerArchitecture === "arm64"
  );
}

export async function sha256Buffer(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function inventoryStagedFiles(stagingRoot) {
  const files = await walkRelativeFiles(stagingRoot);
  let unpackedBytes = 0;
  const inventory = [];
  const seen = new Set();
  for (const file of files.sort((left, right) => left.relative.localeCompare(right.relative))) {
    if (seen.has(file.relative)) {
      throw new Error(`scratch payload duplicate identity: ${file.relative}`);
    }
    seen.add(file.relative);
    const metadata = await lstat(file.absolute);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error(`scratch payload is not a regular file: ${file.relative}`);
    }
    unpackedBytes += metadata.size;
    inventory.push({
      path: file.relative,
      bytes: metadata.size,
      mode: (metadata.mode & 0o777).toString(8),
      sha256: await sha256File(file.absolute),
    });
  }
  return { inventory, unpackedBytes };
}

export function readPackedVoiceAdmission(pinsText) {
  const pins = parseVoiceProfilePins(pinsText);
  const reviewedDesktopVersions = [...new Set(pins.overlayHookDesktopVersions)].sort();
  if (!reviewedDesktopVersions.includes(pins.hashedVersion)) {
    throw new Error("packed renderer pin is missing from reviewed overlay versions");
  }
  return {
    packedRendererVoicePin: pins.hashedVersion,
    reviewedDesktopVersions,
  };
}

export function assertScratchInventory(inventory, unpackedBytes) {
  assertSafeInteger(unpackedBytes, "unpackedBytes", { min: 0, max: MAX_UNPACKED_BYTES });
  if (unpackedBytes > MAX_UNPACKED_BYTES) {
    throw new Error(`scratch payload unpacked size ${unpackedBytes} exceeds ${MAX_UNPACKED_BYTES}`);
  }
  const missing = SCRATCH_REQUIRED_FILES.filter(
    (relative) => !inventory.some((entry) => entry.path === relative),
  );
  if (missing.length > 0) {
    throw new Error(`scratch payload missing required files: ${missing.join(", ")}`);
  }
  for (const relative of SCRATCH_EXECUTABLE_FILES) {
    const mode = Number.parseInt(inventory.find((entry) => entry.path === relative).mode, 8);
    if ((mode & 0o111) === 0) throw new Error(`scratch payload lost executable bit: ${relative}`);
  }
}

export async function verifyScratchPayload({ payloadRoot, admittedSourceSha, admittedSourceTree }) {
  assertAdmittedSource(admittedSourceSha, admittedSourceTree);
  const manifestPath = await assertRegularFileInside(payloadRoot, "MANIFEST.json");
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath.absolute, "utf8"));
  } catch (error) {
    throw new Error(`scratch MANIFEST.json is corrupt: ${error.message}`, { cause: error });
  }
  if (manifest?.preparationOnly !== true || manifest?.neverVoiceAcceptance !== true) {
    throw new Error("scratch MANIFEST.json is not preparation-only");
  }
  if (manifest.developerVoicePrepOnly !== true) {
    throw new Error("scratch MANIFEST.json is not developer voice-prep");
  }
  if (manifest.sourceSha !== admittedSourceSha || manifest.sourceTree !== admittedSourceTree) {
    throw new Error("scratch MANIFEST.json source identity does not match admitted source");
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("scratch MANIFEST.json is missing inventory");
  }
  const unpackedBytes = assertSafeInteger(manifest.bounds?.unpackedBytes, "unpackedBytes", {
    min: 0,
    max: MAX_UNPACKED_BYTES,
  });
  assertSafeInteger(manifest.bounds?.maxArchiveBytes, "maxArchiveBytes", {
    min: 1,
    max: MAX_ARCHIVE_BYTES,
  });
  assertSafeInteger(manifest.bounds?.maxUnpackedBytes, "maxUnpackedBytes", {
    min: 1,
    max: MAX_UNPACKED_BYTES,
  });
  const seen = new Set();
  let summed = 0;
  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== "string") {
      throw new Error("scratch MANIFEST.json inventory entry is invalid");
    }
    const canonical = canonicalizeScratchRelative(entry.path);
    if (entry.path !== canonical) {
      throw new Error(`scratch MANIFEST path is not canonical: ${entry.path}`);
    }
    if (seen.has(canonical)) {
      throw new Error(`scratch payload duplicate identity: ${canonical}`);
    }
    seen.add(canonical);
    const located = await assertRegularFileInside(payloadRoot, canonical);
    summed += located.metadata.size;
    assertSafeInteger(entry.bytes, `inventory ${entry.path} bytes`, {
      min: 0,
      max: MAX_UNPACKED_BYTES,
    });
    if (located.metadata.size !== entry.bytes) {
      throw new Error(`scratch payload size mismatch: ${entry.path}`);
    }
    const mode = (located.metadata.mode & 0o777).toString(8);
    if (mode !== entry.mode) {
      throw new Error(`scratch payload mode mismatch: ${entry.path}`);
    }
    const digest = await sha256File(located.absolute);
    if (digest !== entry.sha256) {
      throw new Error(`scratch payload hash mismatch: ${entry.path}`);
    }
  }
  if (summed !== unpackedBytes) {
    throw new Error("scratch MANIFEST.json unpackedBytes does not match inventory");
  }
  assertScratchInventory(manifest.files, unpackedBytes);
  const pinsPath = await assertRegularFileInside(payloadRoot, VOICE_PROFILE_PINS_RELATIVE);
  const admission = readPackedVoiceAdmission(await readFile(pinsPath.absolute, "utf8"));
  if (manifest.packedRendererVoicePin !== admission.packedRendererVoicePin) {
    throw new Error("scratch MANIFEST packedRendererVoicePin does not match built pins");
  }
  const reviewed = Array.isArray(manifest.reviewedDesktopVersions)
    ? [...manifest.reviewedDesktopVersions].sort()
    : [];
  if (JSON.stringify(reviewed) !== JSON.stringify(admission.reviewedDesktopVersions)) {
    throw new Error("scratch MANIFEST reviewedDesktopVersions do not match built pins");
  }
  const files = {};
  for (const [key, relative] of Object.entries(SCRATCH_CONSUMER_FILES)) {
    files[key] = (await assertRegularFileInside(payloadRoot, relative)).absolute;
  }
  return { manifest, files, payloadRoot: path.resolve(payloadRoot), admission };
}

export async function writeScratchManifest(stagingRoot, manifest) {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(stagingRoot, "MANIFEST.json"), text);
  return { text, sha256: await sha256Buffer(text) };
}

export async function inventoryDigest(inventory) {
  return sha256Buffer(JSON.stringify(inventory));
}

function tarCString(header, offset, size) {
  const end = header.indexOf(0, offset);
  const last = end === -1 || end > offset + size ? offset + size : end;
  return header.subarray(offset, last).toString("utf8").replace(/\0/gu, "");
}

function tarOctal(header, offset, size, { max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = header.subarray(offset, offset + size);
  let text = "";
  for (const byte of raw) {
    if (byte === 0 || byte === 32) {
      if (text === "") continue;
      break;
    }
    if (byte < 0x30 || byte > 0x37) {
      throw new Error("scratch archive tar octal is malformed");
    }
    text += String.fromCharCode(byte);
  }
  if (text === "") return 0;
  const value = Number.parseInt(text, 8);
  return assertSafeInteger(value, "tar octal", { min: 0, max });
}

function tarChecksum(header) {
  let sum = 0;
  for (let index = 0; index < 512; index += 1) {
    sum += index >= 148 && index < 156 ? 32 : header[index];
  }
  return sum;
}

export function normalizeTarRelative(name) {
  return assertScratchRelativeAllowed(name);
}

export function assertSafeGzipTarEntries(entries, { requirePayloadFiles = false } = {}) {
  const files = [];
  const seen = new Set();
  let unpackedBytes = 0;
  for (const entry of entries) {
    const typeflag = entry.typeflag === "\0" ? "0" : entry.typeflag;
    if (typeflag === "2" || typeflag === "1") {
      throw new Error(`scratch archive contains a link: ${entry.name}`);
    }
    if (typeflag === "5") {
      if (entry.name === "" || entry.name === "." || entry.name === "./") continue;
      const directoryName = entry.name.endsWith("/") ? entry.name.slice(0, -1) : entry.name;
      normalizeTarRelative(directoryName);
      continue;
    }
    if (typeflag !== "0") {
      throw new Error(`scratch archive contains unsupported tar type ${typeflag}: ${entry.name}`);
    }
    const relative = normalizeTarRelative(entry.name);
    if (seen.has(relative)) throw new Error(`scratch archive duplicate identity: ${relative}`);
    seen.add(relative);
    const bytes = assertSafeInteger(entry.size, `archive ${relative} size`, {
      min: 0,
      max: MAX_UNPACKED_BYTES,
    });
    unpackedBytes += bytes;
    if (unpackedBytes > MAX_UNPACKED_BYTES) {
      throw new Error(
        `scratch archive unpacked size ${unpackedBytes} exceeds ${MAX_UNPACKED_BYTES}`,
      );
    }
    files.push({ path: relative, bytes });
  }
  if (files.length === 0) throw new Error("scratch archive has no regular files");
  if (requirePayloadFiles) {
    const missing = ["MANIFEST.json", ...SCRATCH_REQUIRED_FILES].filter(
      (relative) => !seen.has(relative),
    );
    if (missing.length > 0) {
      throw new Error(`scratch archive missing required paths: ${missing.join(", ")}`);
    }
  }
  return { files, unpackedBytes };
}

function closeGzipTarStreams(file, gunzip) {
  try {
    gunzip.close();
  } catch {
    // already closed
  }
  if (!gunzip.destroyed) gunzip.destroy();
  if (!file.destroyed) file.destroy();
}

function inflatedCapError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "ERR_BUFFER_TOO_LONG" || /maxOutputLength|too long|memory/iu.test(message)) {
    return new Error("scratch archive inflated size exceeds cap");
  }
  return error instanceof Error ? error : new Error(message);
}

export async function inspectGzipTarEntries(
  archivePath,
  { maxInflatedBytes = MAX_INFLATED_TAR_BYTES } = {},
) {
  await requireRegularFile(archivePath, "scratch archive");
  const file = createReadStream(archivePath);
  const gunzip = createGunzip({ maxOutputLength: maxInflatedBytes });
  const close = () => closeGzipTarStreams(file, gunzip);
  file.on("error", close);
  gunzip.on("error", close);
  file.pipe(gunzip);
  const entries = [];
  let leftover = Buffer.alloc(0);
  let remainingSkip = 0;
  let trailerBlocks = 0;
  let inflatedBytes = 0;
  let failure;
  try {
    for await (const chunk of gunzip) {
      inflatedBytes += chunk.length;
      if (inflatedBytes > maxInflatedBytes) {
        failure = new Error("scratch archive inflated size exceeds cap");
        close();
        break;
      }
      let buffer = leftover.length === 0 ? chunk : Buffer.concat([leftover, chunk]);
      leftover = Buffer.alloc(0);
      while (buffer.length > 0) {
        if (remainingSkip > 0) {
          if (buffer.length <= remainingSkip) {
            remainingSkip -= buffer.length;
            buffer = Buffer.alloc(0);
            break;
          }
          buffer = buffer.subarray(remainingSkip);
          remainingSkip = 0;
        }
        if (buffer.length < 512) {
          leftover = buffer;
          break;
        }
        const header = buffer.subarray(0, 512);
        buffer = buffer.subarray(512);
        if (header.every((byte) => byte === 0)) {
          trailerBlocks += 1;
          continue;
        }
        if (trailerBlocks > 0) throw new Error("scratch archive has data after tar trailer");
        const stored = tarOctal(header, 148, 8);
        if (stored !== tarChecksum(header)) {
          throw new Error("scratch archive tar header checksum mismatch");
        }
        const name = tarCString(header, 0, 100);
        const prefix = tarCString(header, 345, 155);
        const relative = prefix ? `${prefix}/${name}` : name;
        const typeflag = String.fromCharCode(header[156] || 0);
        const size = tarOctal(header, 124, 12, { max: MAX_UNPACKED_BYTES });
        entries.push({ name: relative, typeflag, size });
        remainingSkip = Math.ceil(size / 512) * 512;
      }
    }
  } catch (error) {
    close();
    if (!failure) failure = inflatedCapError(error);
  } finally {
    close();
  }
  if (failure) throw failure;
  if (remainingSkip > 0) throw new Error("scratch archive tar stream is truncated");
  if (leftover.length > 0 && leftover.some((byte) => byte !== 0)) {
    throw new Error("scratch archive tar stream is truncated");
  }
  if (trailerBlocks < 2) throw new Error("scratch archive is missing tar trailer");
  return entries;
}

export function parseSha256File(text, expectedFile) {
  if (typeof text !== "string") throw new Error("scratch sha256 file is invalid");
  const line = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (line.includes("\n") || line.includes("\r")) {
    throw new Error("scratch sha256 file must be exactly one line");
  }
  const match = line.match(/^([0-9a-f]{64}) [ *](.+)$/u);
  if (!match) throw new Error("scratch sha256 file is invalid");
  const named = path.posix.basename(match[2].trim());
  if (expectedFile && named !== expectedFile) {
    throw new Error(`scratch sha256 file names ${named}, expected ${expectedFile}`);
  }
  return { sha256: match[1], file: named };
}

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} is missing`);
  }
  return value;
}

export function reviewedDesktopVersionsEqual(left, right) {
  const a = Array.isArray(left) ? [...left].sort() : [];
  const b = Array.isArray(right) ? [...right].sort() : [];
  return JSON.stringify(a) === JSON.stringify(b);
}

export function assertScratchReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") throw new Error("scratch receipt is missing");
  if (receipt.preparationOnly !== true || receipt.neverVoiceAcceptance !== true) {
    throw new Error("scratch receipt is not preparation-only");
  }
  if (receipt.developerVoicePrepOnly !== true) {
    throw new Error("scratch receipt is not developer voice-prep");
  }
  // SHA-256 receipt matching is an integrity/mix-up guard for the same untrusted
  // CI artifact. It is not a cryptographic signature or trust root.
  if (receipt.cryptographicSignature !== false) {
    throw new Error("scratch receipt must not claim a cryptographic signature");
  }
  if (receipt.integrityGuard !== "sha256-mixup") {
    throw new Error("scratch receipt integrityGuard is invalid");
  }
  if (receipt.item !== undefined) assertNonEmptyString(String(receipt.item), "receipt item");
  if (receipt.artifactRetentionDays !== undefined) {
    assertSafeInteger(receipt.artifactRetentionDays, "artifactRetentionDays", {
      min: 1,
      max: 90,
    });
  }
  assertNonEmptyString(receipt.packedRendererVoicePin, "packedRendererVoicePin");
  if (
    !Array.isArray(receipt.reviewedDesktopVersions) ||
    receipt.reviewedDesktopVersions.length === 0 ||
    receipt.reviewedDesktopVersions.some((version) => typeof version !== "string" || !version)
  ) {
    throw new Error("scratch receipt reviewedDesktopVersions are invalid");
  }
  if (typeof receipt.sourceSha !== "string" || !/^[0-9a-f]{40}$/u.test(receipt.sourceSha)) {
    throw new Error("scratch receipt source SHA is invalid");
  }
  if (typeof receipt.sourceTree !== "string" || !/^[0-9a-f]{40}$/u.test(receipt.sourceTree)) {
    throw new Error("scratch receipt source tree is invalid");
  }
  if (receipt.target !== "macos-arm64")
    throw new Error("scratch receipt target is not macos-arm64");
  if (
    typeof receipt.manifestSha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(receipt.manifestSha256)
  ) {
    throw new Error("scratch receipt manifestSha256 is invalid");
  }
  if (
    typeof receipt.inventorySha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(receipt.inventorySha256)
  ) {
    throw new Error("scratch receipt inventorySha256 is invalid");
  }
  assertSafeInteger(receipt.inventoryCount, "inventoryCount", {
    min: 1,
    max: MAX_INVENTORY_COUNT,
  });
  if (
    typeof receipt.declaredNodeVersion !== "string" ||
    typeof receipt.bundledNodeVersion !== "string" ||
    receipt.declaredNodeVersion !== receipt.bundledNodeVersion
  ) {
    throw new Error("scratch receipt Node versions do not match");
  }
  const archive = receipt.archive;
  if (
    !archive ||
    archive.compression !== "gzip" ||
    typeof archive.file !== "string" ||
    typeof archive.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(archive.sha256)
  ) {
    throw new Error("scratch receipt archive identity is invalid");
  }
  assertSafeInteger(archive.bytes, "archive bytes", { min: 1, max: MAX_ARCHIVE_BYTES });
  return receipt;
}

export async function readScratchReceipt(receiptPath) {
  await requireRegularFile(receiptPath, "scratch receipt");
  let receipt;
  try {
    receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  } catch (error) {
    throw new Error(`scratch receipt is corrupt: ${error.message}`, { cause: error });
  }
  return assertScratchReceipt(receipt);
}

// Archive bytes, tar headers, MANIFEST, and receipt all arrive as the same
// untrusted CI network artifact. SHA-256 matching is a mix-up/integrity guard,
// not a signing or trust claim.
export async function verifyScratchArchive({
  archivePath,
  shafilePath,
  receipt,
  admittedSourceSha,
  admittedSourceTree,
  requirePayloadFiles = true,
}) {
  assertAdmittedSource(admittedSourceSha, admittedSourceTree);
  const checked = assertScratchReceipt(receipt);
  if (checked.sourceSha !== admittedSourceSha || checked.sourceTree !== admittedSourceTree) {
    throw new Error("scratch receipt source identity does not match admitted source");
  }
  const archiveMeta = await requireRegularFile(archivePath, "scratch archive");
  if (archiveMeta.size !== checked.archive.bytes) {
    throw new Error("scratch archive size does not match receipt");
  }
  if (archiveMeta.size > MAX_ARCHIVE_BYTES) {
    throw new Error(`scratch archive ${archiveMeta.size} exceeds ${MAX_ARCHIVE_BYTES}`);
  }
  const digest = await sha256File(archivePath);
  if (digest !== checked.archive.sha256) {
    throw new Error("scratch archive hash does not match receipt");
  }
  await requireRegularFile(shafilePath, "scratch sha256 file");
  const shafile = parseSha256File(await readFile(shafilePath, "utf8"), checked.archive.file);
  if (shafile.sha256 !== digest) {
    throw new Error("scratch archive hash does not match sha256 file");
  }
  const entries = await inspectGzipTarEntries(archivePath);
  assertSafeGzipTarEntries(entries, { requirePayloadFiles });
  return { digest, bytes: archiveMeta.size, entries };
}

export async function verifyScratchReceiptBinding({
  payloadRoot,
  receipt,
  admittedSourceSha,
  admittedSourceTree,
}) {
  assertAdmittedSource(admittedSourceSha, admittedSourceTree);
  const checked = assertScratchReceipt(receipt);
  const verified = await verifyScratchPayload({
    payloadRoot,
    admittedSourceSha,
    admittedSourceTree,
  });
  if (
    checked.sourceSha !== verified.manifest.sourceSha ||
    checked.sourceTree !== verified.manifest.sourceTree
  ) {
    throw new Error("scratch receipt source identity does not match MANIFEST");
  }
  if (checked.target !== verified.manifest.target) {
    throw new Error("scratch receipt target does not match MANIFEST");
  }
  if (checked.declaredNodeVersion !== verified.manifest.nodeVersion) {
    throw new Error("scratch receipt declared Node does not match MANIFEST");
  }
  const manifestPath = await assertRegularFileInside(payloadRoot, "MANIFEST.json");
  const manifestSha256 = await sha256File(manifestPath.absolute);
  if (manifestSha256 !== checked.manifestSha256) {
    throw new Error("scratch receipt manifestSha256 does not match MANIFEST.json");
  }
  const digest = await inventoryDigest(verified.manifest.files);
  if (digest !== checked.inventorySha256) {
    throw new Error("scratch receipt inventorySha256 does not match MANIFEST inventory");
  }
  if (checked.inventoryCount !== verified.manifest.files.length) {
    throw new Error("scratch receipt inventoryCount does not match MANIFEST");
  }
  if (checked.packedRendererVoicePin !== verified.admission.packedRendererVoicePin) {
    throw new Error("scratch receipt packedRendererVoicePin does not match built pins");
  }
  if (
    !reviewedDesktopVersionsEqual(
      checked.reviewedDesktopVersions,
      verified.admission.reviewedDesktopVersions,
    )
  ) {
    throw new Error("scratch receipt reviewedDesktopVersions do not match built pins");
  }
  if (checked.item !== undefined || verified.manifest.item !== undefined) {
    if (String(checked.item ?? "") !== String(verified.manifest.item ?? "")) {
      throw new Error("scratch receipt item does not match MANIFEST");
    }
  }
  if (
    checked.artifactRetentionDays !== undefined ||
    verified.manifest.artifactRetentionDays !== undefined
  ) {
    if (checked.artifactRetentionDays !== verified.manifest.artifactRetentionDays) {
      throw new Error("scratch receipt artifactRetentionDays does not match MANIFEST");
    }
  }
  return { ...verified, receipt: checked, manifestSha256 };
}

export function bundledNodeVersion(nodePath) {
  const result = spawnSync(nodePath, ["-p", "process.versions.node"], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`bundled Node --version failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

export function assertPayloadBundledNode(files, expectedVersion) {
  if (!files?.node) throw new Error("verified payload is missing bundled Node");
  const actual = bundledNodeVersion(files.node);
  if (actual !== expectedVersion) {
    throw new Error(`bundled Node ${actual} does not match declared ${expectedVersion}`);
  }
  return actual;
}

export async function archiveScratchPayload(stagingRoot, archivePath) {
  await mkdir(path.dirname(archivePath), { recursive: true });
  const result = spawnSync("tar", ["--format=ustar", "-czf", archivePath, "-C", stagingRoot, "."], {
    encoding: "utf8",
    env: {
      ...process.env,
      COPYFILE_DISABLE: "1",
      COPY_EXTENDED_ATTRIBUTES_DISABLE: "1",
    },
  });
  if (result.status !== 0) {
    throw new Error(`tar failed: ${(result.stderr || result.stdout).trim()}`);
  }
  const archiveBytes = (await stat(archivePath)).size;
  if (archiveBytes > MAX_ARCHIVE_BYTES) {
    throw new Error(`scratch archive ${archiveBytes} exceeds ${MAX_ARCHIVE_BYTES}`);
  }
  assertSafeGzipTarEntries(await inspectGzipTarEntries(archivePath), {
    requirePayloadFiles: true,
  });
  return { archiveBytes, sha256: await sha256File(archivePath), compression: "gzip" };
}

export function requireCliArgument(arguments_, name) {
  const index = arguments_.indexOf(name);
  if (index === -1 || index + 1 >= arguments_.length) throw new Error(`${name} is required`);
  return arguments_[index + 1];
}

export function assertVerifyCliArgs(arguments_) {
  if (!arguments_.includes("--archive") || !arguments_.includes("--shafile")) {
    throw new Error("--verify requires --archive and --shafile");
  }
  requireCliArgument(arguments_, "--archive");
  requireCliArgument(arguments_, "--shafile");
  requireCliArgument(arguments_, "--receipt");
  requireCliArgument(arguments_, "--source-sha");
  requireCliArgument(arguments_, "--source-tree");
}
