import { readdir, lstat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const desktopTargets = ["windows-x64", "windows-arm64", "linux-x64", "linux-arm64"];
const macTargets = ["macos-arm64", "macos-x64"];
const runners = {
  "windows-x64": ["windows-latest", "x86_64-pc-windows-msvc"],
  "windows-arm64": ["windows-latest", "aarch64-pc-windows-msvc"],
  "linux-x64": ["ubuntu-22.04", "x86_64-unknown-linux-gnu"],
  "linux-arm64": ["ubuntu-22.04-arm", "aarch64-unknown-linux-gnu"],
  "macos-arm64": ["macos-15", "aarch64-apple-darwin"],
  "macos-x64": ["macos-15", "x86_64-apple-darwin"],
};

/** Owner-approved installer-only exception; never a partial npm release. */
export function resolveInstallerProfile({
  eventName,
  profile = "github-installers",
  includeMacos = false,
  skipCi = false,
  skipNpm = true,
} = {}) {
  if (!["push", "workflow_dispatch"].includes(eventName)) {
    throw new Error("unsupported release event");
  }
  if (profile !== "github-installers" || typeof includeMacos !== "boolean") {
    throw new Error("unsupported release profile or Mac selection");
  }
  if (skipCi !== false || skipNpm !== true) {
    throw new Error("installer profile requires exact CI and excludes npm publication");
  }
  if (eventName === "push" && includeMacos) {
    throw new Error("tag push uses the default Mac-off profile; Mac requires manual opt-in");
  }
  return {
    schemaVersion: 1,
    id: profile,
    includeMacos,
    targets: [...desktopTargets, ...(includeMacos ? macTargets : [])],
    androidRequired: true,
    relayRequired: true,
    publishNpm: false,
    syncMirrors: false,
    githubLatest: false,
  };
}

export function assertInstallerProfile(profile) {
  const expected = resolveInstallerProfile({
    eventName: "workflow_dispatch",
    includeMacos: profile?.includeMacos,
  });
  if (!isDeepStrictEqual(profile, expected)) throw new Error("release profile changed");
  return profile;
}

export function installerMatrix(profile) {
  return {
    include: assertInstallerProfile(profile).targets.map((target) => ({
      target,
      runner: runners[target][0],
      rustTarget: runners[target][1],
    })),
  };
}

export function expectedInstallerAssets(profile, version) {
  assertInstallerProfile(profile);
  // resolveRelease owns full SemVer/version validation. Reject path syntax here.
  if (typeof version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/u.test(version)) {
    throw new Error("unsafe release asset version");
  }
  return [
    ...profile.targets.map((target) => {
      const extension = target.startsWith("windows-")
        ? "exe"
        : target.startsWith("macos-")
          ? "dmg"
          : "tar.gz";
      return `codexhost-${version}-${target}.${extension}`;
    }),
    `codexhost-${version}-android.apk`,
    "codexhost-relay-v2-linux-amd64",
    "codexhost-relay-v2-linux-arm64",
  ];
}

/** Skips are accepted only for validated original-run artifact recovery. */
export function assertInstallerJobResults(profile, results, recovery = false) {
  assertInstallerProfile(profile);
  if (
    typeof recovery !== "boolean" ||
    results?.prepare !== "success" ||
    results?.npm !== "skipped"
  ) {
    throw new Error("installer publication dependency failed");
  }
  for (const name of ["package", "android", "relay"]) {
    if (results[name] !== (recovery ? "skipped" : "success")) {
      throw new Error(`required installer dependency failed: ${name}`);
    }
  }
  return true;
}

/** Validate downloaded artifacts, not just a matrix/job success label. */
export async function validateInstallerAssets({ root, profile, version }) {
  const expected = expectedInstallerAssets(profile, version);
  const matches = new Map(expected.map((name) => [name, []]));
  let count = 0;
  async function walk(directory, depth = 0) {
    if (depth > 8 || ++count > 1000) throw new Error("release artifact inventory bound");
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (++count > 1000) throw new Error("release artifact inventory bound");
      const file = path.join(directory, entry.name);
      const info = await lstat(file);
      if (info.isSymbolicLink()) throw new Error("release artifact symlink");
      if (info.isDirectory()) await walk(file, depth + 1);
      else if (!info.isFile()) throw new Error("release artifact is not a regular file");
      else if (matches.has(entry.name)) {
        if (info.size <= 0) throw new Error(`empty release artifact: ${entry.name}`);
        matches.get(entry.name).push(file);
      } else if (!/^codexhost-cli-[0-9A-Za-z.+-]+\.tgz$/u.test(entry.name)) {
        // npm smoke/package outputs may be present, but are never published here.
        throw new Error(`unexpected release artifact: ${entry.name}`);
      }
    }
  }
  if (!(await lstat(root)).isDirectory() || (await lstat(root)).isSymbolicLink()) {
    throw new Error("release artifact root must be a directory");
  }
  await walk(root);
  return expected.map((name) => {
    if (matches.get(name).length !== 1)
      throw new Error(`expected exactly one release artifact: ${name}`);
    return matches.get(name)[0];
  });
}
