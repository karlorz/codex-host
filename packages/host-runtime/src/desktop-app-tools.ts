import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import type { desktopStdioConfig } from "./desktop-mcp-config.js";
import type { z } from "zod";

const LAUNCHER = "scripts/launch_codex_app_tools_mcp";

/** Recognizes bundled tools and cache copies from the bridge's resolved Desktop runtime path. */
export function desktopAppToolsResolver(executable: string, environment: NodeJS.ProcessEnv) {
  let bundled: string;
  let launcher: Buffer;
  let server: Buffer;
  try {
    if (
      path.basename(executable) !== "node_repl" ||
      path.basename(path.dirname(executable)) !== "bin" ||
      path.basename(path.dirname(path.dirname(executable))) !== "cua_node"
    )
      return undefined;
    bundled = realpathSync(
      path.resolve(
        path.dirname(executable),
        "../../plugins/openai-bundled/plugins/codex-app-tools",
      ),
    );
    launcher = readFileSync(path.join(bundled, LAUNCHER));
    server = readFileSync(path.join(bundled, "server.mjs"));
  } catch {
    return undefined;
  }
  const cache = path.join(
    environment.CODEX_HOME ?? path.join(environment.HOME ?? homedir(), ".codex"),
    "plugins/cache/openai-bundled/codex-app-tools",
  );
  return (definition: z.infer<typeof desktopStdioConfig>, threadCwd?: string) => {
    try {
      const cwd = realpathSync(definition.cwd ?? threadCwd ?? ".");
      if (cwd !== bundled) {
        const relative = path.relative(realpathSync(cache), cwd);
        if (!/^[a-zA-Z0-9._-]+$/u.test(relative) || relative === "." || relative === "..")
          return undefined;
      }
      if (
        definition.enabled === false ||
        ["NODE_OPTIONS", "NODE_PATH"].some(
          (name) => name in definition.env || definition.env_vars.includes(name),
        ) ||
        definition.args.length !== 1 ||
        realpathSync(path.resolve(cwd, definition.command)) !== path.join(cwd, LAUNCHER) ||
        realpathSync(path.resolve(cwd, definition.args[0] ?? "")) !==
          path.join(cwd, "server.mjs") ||
        !readFileSync(path.join(cwd, LAUNCHER)).equals(launcher) ||
        !readFileSync(path.join(cwd, "server.mjs")).equals(server)
      )
        return undefined;
      // Execute only the current bundle, never mutable cache code or runtime-selector overrides.
      return { command: process.execPath, args: [path.join(bundled, "server.mjs")], cwd: bundled };
    } catch {
      return undefined;
    }
  };
}

/** Fixed fields only: no native pipe paths, bearer values, tool input or raw errors. */
export function desktopAppToolsDiagnostic(
  status: "registered" | "starting" | "ready" | "failed" | "closed" | "unavailable",
  reason?:
    | "definition-mismatch"
    | "pipe-unavailable"
    | "pipe-closed"
    | "broken-pipe"
    | "transport"
    | "initialize",
) {
  process.stderr.write(
    `codexhost: Desktop MCP kind=app-tools status=${status}${reason ? ` reason=${reason}` : ""}\n`,
  );
}
