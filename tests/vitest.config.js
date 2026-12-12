import { globSync } from "node:fs";
import path from "node:path";

import { configDefaults, defineConfig } from "vitest/config";

import { isPlatformTest } from "./platform-tests.mjs";

const root = path.resolve(import.meta.dirname, "..");

const include = [
  "packages/**/test/**/*.test.ts",
  "tests/integration/**/*.test.ts",
  "apps/web-ui/packages/api/session-controller/test/archived-query.test.ts",
  "apps/web-ui/packages/api/session-controller/test/prompt-delivery.test.ts",
  "apps/web-ui/packages/api/session-controller/test/session-open-error.test.ts",
  "apps/web-ui/packages/api/workspace-controller/test/thread-sections.test.ts",
  "apps/web-ui/packages/client/connection/test/*.test.ts",
  "apps/web-ui/packages/client/ui-attachment/test/*.test.ts",
  "apps/web-ui/packages/client/ui-chat/test/*.test.ts",
  "apps/web-ui/packages/client/ui-codexhost/test/*.test.ts",
  "apps/web-ui/packages/client/ui-conversation/test/*.test.ts",
  "apps/web-ui/packages/client/ui-input-trigger/test/*.test.ts",
  "apps/web-ui/packages/client/ui-layout/test/*.test.ts",
  "apps/web-ui/packages/client/ui-model-selection/test/*.test.ts",
  "apps/web-ui/packages/client/ui-primitives/test/*.test.ts",
  "apps/web-ui/packages/client/ui-renderer/test/*.test.ts",
  "apps/web-ui/packages/client/ui-session/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-browser/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-documentpreview/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-files/test/*.test.ts",
  "apps/web-ui/packages/client/ui-sidebar-right/test/*.test.ts",
  "apps/web-ui/packages/client/ui-theme/test/*.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/activity-view.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/project-move.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/recent-visits.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/relative-time-clock.test.ts",
  "apps/web-ui/packages/client/ui-workspace/test/workspace-picker-search.test.ts",
  "apps/web-ui/packages/client/web/test/*.test.ts",
  "apps/web-ui/packages/client/hmr/tests/*.spec.ts",
  "packages/repository-automation/test/**/*.test.mjs",
  "tests/release/**/*.test.mjs",
  "tools/**/*.test.mjs",
];

// Built Renderer identity. Kept out of `test:typescript` so a frozen local
// dist cannot fail the suite. Linux CI builds the Renderer once, then runs
// this glob through tests/vitest.voice-dist.config.js. Passing the file on
// the shared-config CLI still honors this exclude (No test files found).
export const VOICE_DIST_ARTIFACT_TEST_GLOB = "tests/release/**/*.dist.test.mjs";

// A test file touches OS behavior when it uses the filesystem, processes,
// paths, the environment, or branches on the platform.
const platformSensitive =
  /node:(fs|child_process|os|path|net|worker_threads|url)|process\.(platform|env|execPath|kill|pid)|win32|tmpdir|spawn|execFile|MappingStore|mkdtemp|\.exe\b|USERPROFILE|APPDATA|\\\\/;

// CODEXHOST_TEST_SCOPE=platform runs only platform-sensitive files. Secondary
// OS lanes (macOS and Windows) use it; Linux x64 covers pure-logic files.
// Linux ARM64 CI runs native checks and package smoke instead of TS tests.
function platformIndependentFiles() {
  return globSync(include, { cwd: root, exclude: (name) => name === "node_modules" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !isPlatformTest(path.join(root, file)));
}

const platformOnly = process.env.CODEXHOST_TEST_SCOPE === "platform";

export default defineConfig({
  root,
  test: {
    environment: "node",
    include,
    // Imported DSH packages expose their TypeScript sources; Vite must transform
    // them instead of handing them to Node's native loader.
    server: { deps: { inline: [/@deepseek-ai\//] } },
    // The Web Host owns Node test-runner suites, invoked by npm run test:web.
    exclude: [
      ...configDefaults.exclude,
      "tools/compat-daily/**",
      // Node's runner via `npm run voice:discovery:test`; Linux CI runs that
      // after the Renderer build. Vitest has no suite here.
      "tools/voice-discovery/**",
      "packages/web-server/test/**",
      // Native service tests use Node's runner after building the Rust Launcher.
      "packages/host-runtime/test/native/**",
      VOICE_DIST_ARTIFACT_TEST_GLOB,
      ...(platformOnly ? platformIndependentFiles() : []),
    ],
    // Hosted Windows runners (4 vCPUs + real-time scanning) contend heavily on
    // disk fsync and child process spawns at 4 workers, pushing unrelated
    // suites past 20s. Cap Windows at 2 workers with higher timeouts while
    // keeping Linux/macOS defaults tight so real hangs still fail fast.
    maxWorkers: process.platform === "win32" ? 2 : 4,
    passWithNoTests: false,
    // Hosted Windows runners need the wider disk-I/O budget; Intel macOS retains its
    // existing allowance. Keep the defaults elsewhere so real hangs still fail fast.
    ...(process.platform === "win32"
      ? { testTimeout: 45_000, hookTimeout: 45_000 }
      : process.platform === "darwin" && process.arch === "x64"
        ? { testTimeout: 20_000, hookTimeout: 30_000 }
        : {}),
  },
});
