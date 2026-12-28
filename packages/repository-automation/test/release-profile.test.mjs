import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveInstallerProfile,
  assertInstallerProfile,
  installerMatrix,
  expectedInstallerAssets,
  assertInstallerJobResults,
  validateInstallerAssets,
} from "../index.mjs";

const version = "0.59.0-0";
const profile = resolveInstallerProfile({ eventName: "push" });
const results = {
  prepare: "success",
  package: "success",
  android: "success",
  relay: "success",
  npm: "skipped",
};

async function withAssets(selected, run) {
  const root = await mkdtemp(path.join(tmpdir(), "codexhost-installer-profile-"));
  try {
    const names = expectedInstallerAssets(selected, version);
    for (const [index, name] of names.entries()) {
      const directory = path.join(root, String(index));
      await mkdir(directory);
      await writeFile(path.join(directory, name), "synthetic package\n");
    }
    await run(root, names);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("GitHub installer-only release profile", () => {
  it("requires four Windows/Linux architectures, Android and both Relay binaries by default", () => {
    expect(profile.targets).toEqual(["windows-x64", "windows-arm64", "linux-x64", "linux-arm64"]);
    expect(expectedInstallerAssets(profile, version)).toHaveLength(7);
    expect(profile).toMatchObject({
      androidRequired: true,
      relayRequired: true,
      publishNpm: false,
      syncMirrors: false,
      githubLatest: false,
    });
  });

  it("adds both Mac architectures only for manual opt-in, retaining the source runners", () => {
    const mac = resolveInstallerProfile({ eventName: "workflow_dispatch", includeMacos: true });
    expect(mac.targets).toEqual([...profile.targets, "macos-arm64", "macos-x64"]);
    expect(expectedInstallerAssets(mac, version)).toHaveLength(9);
    expect(
      installerMatrix(mac)
        .include.slice(-2)
        .map((entry) => entry.runner),
    ).toEqual(["macos-15", "macos-15"]);
  });

  it.each([
    { eventName: "pull_request" },
    { profile: "full-npm" },
    { includeMacos: "false" },
    { includeMacos: true },
    { skipCi: true },
    { skipNpm: false },
  ])("rejects unsupported selection %j", (override) => {
    expect(() => resolveInstallerProfile({ eventName: "push", ...override })).toThrow();
  });

  it("rejects changed mandatory targets and publication policy", () => {
    for (const override of [
      { androidRequired: false },
      { relayRequired: false },
      { publishNpm: true },
      { syncMirrors: true },
      { githubLatest: true },
      { targets: profile.targets.slice(1) },
    ]) {
      expect(() => assertInstallerProfile({ ...profile, ...override })).toThrow();
    }
  });

  it("blocks every failed/cancelled/skipped required job and normal/recovery mismatches", () => {
    expect(assertInstallerJobResults(profile, results)).toBe(true);
    for (const key of ["prepare", "package", "android", "relay"]) {
      for (const value of ["failure", "cancelled", "skipped"]) {
        expect(() => assertInstallerJobResults(profile, { ...results, [key]: value })).toThrow();
      }
    }
    expect(() => assertInstallerJobResults(profile, { ...results, npm: "success" })).toThrow();
    const recovery = { ...results, package: "skipped", android: "skipped", relay: "skipped" };
    expect(assertInstallerJobResults(profile, recovery, true)).toBe(true);
    expect(() => assertInstallerJobResults(profile, recovery)).toThrow();
    expect(() => assertInstallerJobResults(profile, results, true)).toThrow();
  });

  it("accepts exactly seven/nine selected nonempty artifacts", async () => {
    for (const selected of [
      profile,
      resolveInstallerProfile({ eventName: "workflow_dispatch", includeMacos: true }),
    ]) {
      await withAssets(selected, async (root, names) => {
        const files = await validateInstallerAssets({ root, profile: selected, version });
        expect(files.map((file) => path.basename(file))).toEqual(names);
      });
    }
  });

  it("rejects missing Android, duplicates, empty files, unselected Macs and symlinks", async () => {
    for (const mutate of [
      (root, names) => rm(path.join(root, "4", names[4])),
      (root, names) => writeFile(path.join(root, names[0]), "duplicate"),
      (root, names) => writeFile(path.join(root, "0", names[0]), ""),
      (root) => writeFile(path.join(root, `codexhost-${version}-macos-arm64.dmg`), "unselected"),
      (root) => symlink("not-followed", path.join(root, "link")),
    ]) {
      await withAssets(profile, async (root, names) => {
        await mutate(root, names);
        await expect(validateInstallerAssets({ root, profile, version })).rejects.toThrow();
      });
    }
  });
});
