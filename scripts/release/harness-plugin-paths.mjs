import { readFileSync } from "node:fs";
import path from "node:path";

const defaultRoot = path.resolve(import.meta.dirname, "../..");
const ADAPTER_PACKAGE = /^packages\/adapters\/[a-z0-9-]+$/u;
const PLUGIN_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const FORBIDDEN_RESOURCE_CHARS = /[\\:#?]/u;

function assertScratchPluginId(id, directory) {
  if (typeof id !== "string" || id.length < 1 || id.length > 128 || !PLUGIN_ID.test(id)) {
    throw new Error(`Invalid scratch plugin id in ${directory}`);
  }
  if (id === "codex") {
    throw new Error("The official Codex identity is reserved");
  }
}

function assertScratchPluginResource(value, label, pluginId, prefix) {
  if (typeof value !== "string" || value.length < 1 || value.length > 512) {
    throw new Error(`Invalid scratch plugin ${label} for ${pluginId}`);
  }
  if (
    value.includes("\0") ||
    FORBIDDEN_RESOURCE_CHARS.test(value) ||
    value.startsWith("/") ||
    value.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new Error(`Scratch plugin ${label} must stay inside ${pluginId}`);
  }
  const joined = path.posix.join(prefix, pluginId, value);
  const relative = path.posix.relative(path.posix.join(prefix, pluginId), joined);
  if (!relative || relative.startsWith("..") || path.posix.isAbsolute(relative)) {
    throw new Error(`Scratch plugin ${label} escaped ${pluginId}`);
  }
  return joined;
}

/**
 * Scratch-payload inventory only. Does not replace schema-validated
 * preinstalledHarnessPlugins / preinstalledHarnessPluginPaths in harness-plugins.mjs.
 */
export function scratchHarnessPluginInventoryPaths(prefix = "app/plugins", root = defaultRoot) {
  const distribution = JSON.parse(
    readFileSync(path.join(root, "scripts/release/harness-plugins.json"), "utf8"),
  );
  const paths = [`${prefix}/enabled.json`];
  for (const directory of distribution.plugins) {
    if (typeof directory !== "string" || !ADAPTER_PACKAGE.test(directory)) {
      throw new Error("Invalid preinstalled plugin package path");
    }
    const manifest = JSON.parse(readFileSync(path.join(root, directory, "manifest.json"), "utf8"));
    assertScratchPluginId(manifest?.id, directory);
    if (manifest.entry !== undefined) {
      assertScratchPluginResource(manifest.entry, "entry", manifest.id, prefix);
    }
    paths.push(`${prefix}/${manifest.id}/manifest.json`, `${prefix}/${manifest.id}/plugin.mjs`);
    if (typeof manifest.icon === "string" && manifest.icon) {
      paths.push(assertScratchPluginResource(manifest.icon, "icon", manifest.id, prefix));
    }
  }
  return paths.sort();
}
