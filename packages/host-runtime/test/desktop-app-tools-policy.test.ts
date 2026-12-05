import { describe, expect, it } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  bindDesktopAppTools,
  desktopAppToolsFlags,
  parseDesktopAppToolsCapability,
} from "../src/desktop-app-tools-policy.js";

const plugin = "codex-app-tools@openai-bundled";
const prefix = `plugins.${plugin}.mcp_servers.codex_app`;
const capability = {
  template: {
    command: "/fixture/node",
    args: ["bridge-client", "fixture-token"],
    enabled: true,
    default_tools_approval_mode: "approve",
    tools: { sensitive: { approval_mode: "prompt" } },
  },
  enabledOverride: true,
};
const effective = {
  config: { plugins: { [plugin]: { enabled: true, mcp_servers: { codex_app: {} } } } },
  layers: [{ name: { type: "sessionFlags" }, config: {} }],
};

describe("Desktop app-tools policy", () => {
  it("retains only the supported enabling flag and never copies other native arguments", () => {
    expect(
      desktopAppToolsFlags([
        "-c",
        `${prefix}.enabled=true`,
        "-c",
        'model="private"',
        "-c",
        "features.code_mode_host=true",
      ]),
    ).toEqual({ enabledOverride: true });
    expect(
      desktopAppToolsFlags(["--config", `${prefix}.enabled_tools=[\"capture\"]`]),
    ).toBeUndefined();
    expect(desktopAppToolsFlags(["--profile", "private"])).toBeUndefined();
    expect(desktopAppToolsFlags(["-pprivate"])).toBeUndefined();
    expect(desktopAppToolsFlags(["--enable"])).toBeUndefined();
    expect(desktopAppToolsFlags([`-c${prefix}.enabled=false`])).toEqual({ enabledOverride: false });
    expect(
      parseDesktopAppToolsCapability(JSON.stringify({ ...capability, arguments: ["secret"] })),
    ).toBeUndefined();
  });
  it("retains manifest approvals and translates the thread's plugin allowlist", () => {
    const params = { cwd: "/fixture", config: { [`${prefix}.enabled_tools`]: ["capture"] } };
    const result = bindDesktopAppTools(params, effective, capability);
    expect(result).toEqual({
      ...params,
      config: {
        ...params.config,
        "mcp_servers.codex_app": { ...capability.template, enabled_tools: ["capture"] },
      },
    });
    expect(params.config).toEqual({ [`${prefix}.enabled_tools`]: ["capture"] });
  });

  it("applies thread policy over workspace policy using native precedence", () => {
    const params = { cwd: "/fixture", config: { [`${prefix}.enabled_tools`]: ["capture"] } };
    const configured = structuredClone(effective);
    configured.config.plugins[plugin].mcp_servers.codex_app = {
      enabled_tools: ["other"],
      disabled_tools: ["dangerous"],
      tools: { edit: { approval_mode: "prompt" } },
    };
    expect(bindDesktopAppTools(params, configured, capability)).toMatchObject({
      config: {
        "mcp_servers.codex_app": {
          enabled_tools: ["capture"],
          disabled_tools: ["dangerous"],
          tools: { sensitive: { approval_mode: "prompt" }, edit: { approval_mode: "prompt" } },
        },
      },
    });
  });

  it.each([
    { [`${prefix}.enabled`]: false },
    { [`plugins.${plugin}.enabled`]: false },
    { [`${prefix}.enabled_tools`]: "invalid" },
    { [`${prefix}.future_policy`]: true },
    { plugins: { [plugin]: { enabled: false } } },
    { "mcp_servers.codex_app": { enabled: false, command: "" } },
    { "mcp_servers.codex_app": { command: "/other" } },
    { "mcp_servers.codex_app.enabled_tools": ["a"], [`${prefix}.enabled_tools`]: ["b"] },
  ])("leaves disabled, explicit, conflicting, or unknown policy with native Codex", (config) => {
    const params = { cwd: "/fixture", config };
    expect(bindDesktopAppTools(params, effective, capability)).toBe(params);
  });

  it("rejects unknown session flags from a different backend generation", () => {
    const params = { cwd: "/fixture", config: {} };
    const configured = {
      ...effective,
      layers: [
        { name: { type: "sessionFlags" }, config: { plugins: { [plugin]: { future: true } } } },
      ],
    };
    expect(bindDesktopAppTools(params, configured, capability)).toBe(params);
  });

  it("keeps native configuration when the workspace or effective configuration is unavailable", () => {
    const withoutCwd: JsonObject = { config: {} };
    const params: JsonObject = { cwd: "/fixture", config: {} };
    expect(bindDesktopAppTools(withoutCwd, effective, capability)).toBe(withoutCwd);
    expect(bindDesktopAppTools(params, {}, capability)).toBe(params);
  });
});
