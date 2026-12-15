import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

import { buildDesktopSurfaces, loadBuiltinRoleAvatars } from "./build-desktop-surfaces.mjs";
import { tailwindEsbuildPlugin } from "./tailwind-esbuild-plugin.mjs";
import { writeVoiceImplementationRevision } from "./voice-implementation-identity.mjs";
import {
  loadVoiceQualificationArtifact,
  requireAcceptedVoiceActivations,
} from "./voice-qualification-artifact.mjs";

const packageRoot = path.resolve(import.meta.dirname, "..");
await writeVoiceImplementationRevision(packageRoot);
const builtinRoleAvatars = await loadBuiltinRoleAvatars(packageRoot);
const builtinRoleAvatarsDefine = {
  __CODEXHOST_BUILTIN_ROLE_AVATARS__: JSON.stringify(builtinRoleAvatars),
};
const entries = [
  { entry: "src/renderer-voice-profiles.ts", format: "esm", outfile: "dist/voice-profiles.js" },
  { entry: "src/renderer-voice-discovery.ts", format: "esm", outfile: "dist/voice-discovery.js" },
  { entry: "src/renderer-voice-evidence.ts", format: "esm", outfile: "dist/voice-evidence.js" },
  { entry: "src/index.ts", format: "esm", outfile: "dist/index.js" },
  {
    entry: "src/production-entry.ts",
    format: "iife",
    outfile: "dist/production.js",
    minify: true,
    define: builtinRoleAvatarsDefine,
  },
  { entry: "src/cpa-live-voice-entry.ts", format: "iife", outfile: "dist/cpa-live-voice-hook.js" },
  {
    entry: "src/overlay-voice-bootstrap-entry.ts",
    format: "iife",
    outfile: "dist/overlay-voice-bootstrap.js",
    minify: true,
  },
  {
    entry: "src/hashed-native-chat-voice-entry.ts",
    format: "iife",
    outfile: "dist/hashed-native-chat-voice.js",
  },
  {
    entry: "src/probe-entry.ts",
    format: "iife",
    outfile: "dist/renderer-binding-probe.js",
    define: builtinRoleAvatarsDefine,
  },
  { entry: "src/audit-entry.ts", format: "iife", outfile: "dist/contract-audit.js" },
  { entry: "src/console-entry.ts", format: "iife", outfile: "dist/console.js", minify: true },
  {
    entry: "src/web-settings-entry.ts",
    format: "iife",
    outfile: "dist/web-settings.js",
    minify: true,
  },
];

for (const { entry, format, outfile, minify, define } of entries) {
  await build({
    absWorkingDir: packageRoot,
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format,
    target: "es2024",
    minify,
    ...(define ? { define } : {}),
    loader: { ".png": "dataurl", ".svg": "dataurl", ".css": "text" },
    plugins: [tailwindEsbuildPlugin()],
    outfile,
  });
}

const desktopSurfacesBundle = await buildDesktopSurfaces(packageRoot, {
  inlineBuiltinAvatars: false,
});
await appendFile(
  path.resolve(packageRoot, "dist/production.js"),
  `\n;\n${desktopSurfacesBundle}\n`,
  "utf8",
);

const profilesUrl = pathToFileURL(path.join(packageRoot, "dist/voice-profiles.js")).href;
const profiles = await import(profilesUrl);
const evaluator = await import(
  pathToFileURL(path.join(packageRoot, "dist/voice-evidence.js")).href
);
await writeFile(
  path.join(packageRoot, "dist/voice-profile-pins.json"),
  `${JSON.stringify(profiles.voiceProfilePins, null, 2)}\n`,
);
const qualification = await loadVoiceQualificationArtifact(packageRoot, profiles, evaluator);
requireAcceptedVoiceActivations(qualification);
await writeFile(
  path.join(packageRoot, "dist/voice-qualification.json"),
  `${JSON.stringify(qualification, null, 2)}\n`,
);
