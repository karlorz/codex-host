import type { JsonObject, JsonValue } from "@codexhost/protocol-core";

const plugin = "codex-app-tools@openai-bundled";
const pluginPrefix = `plugins.${plugin}`;
const serverPrefix = `${pluginPrefix}.mcp_servers.codex_app`;
const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface DesktopAppToolsCapability {
  template: JsonObject;
  enabledOverride?: boolean;
}

/** Retain only the one Desktop flag whose effect can be reproduced per thread. */
export function desktopAppToolsFlags(
  args: readonly string[],
): { enabledOverride?: boolean } | undefined {
  let enabledOverride: boolean | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg.startsWith("-p") || arg === "--profile" || arg.startsWith("--profile="))
      return undefined;
    let config: string | undefined;
    if (arg === "-c" || arg === "--config") config = args[++i];
    else if (arg.startsWith("--config=")) config = arg.slice("--config=".length);
    else if (arg.startsWith("-c=")) config = arg.slice(3);
    else if (arg.startsWith("-c")) config = arg.slice(2);
    else if (arg === "--enable" || arg === "--disable") {
      const feature = args[++i];
      if (!feature || feature === "plugins") return undefined;
      continue;
    } else if (/^--(?:enable|disable)=plugins$/u.test(arg)) return undefined;
    if (config === undefined) {
      if (arg === "-c" || arg === "--config") return undefined;
      continue;
    }
    const separator = config.indexOf("=");
    if (separator < 0) return undefined;
    const key = config.slice(0, separator).trim();
    const value = config.slice(separator + 1).trim();
    if (key === `${serverPrefix}.enabled` && (value === "true" || value === "false")) {
      enabledOverride = value === "true";
    } else if (
      key === "plugins" ||
      key.startsWith("plugins.") ||
      key === "mcp_servers" ||
      key.startsWith("mcp_servers.") ||
      key === "features" ||
      key === "features.plugins"
    )
      return undefined;
  }
  return enabledOverride === undefined ? {} : { enabledOverride };
}

export function parseDesktopAppToolsCapability(
  raw: string | undefined,
): DesktopAppToolsCapability | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !object(value) ||
      !object(value.template) ||
      (value.enabledOverride !== undefined && typeof value.enabledOverride !== "boolean") ||
      Object.keys(value).some((key) => key !== "template" && key !== "enabledOverride") ||
      typeof value.template.command !== "string" ||
      !value.template.command ||
      !Array.isArray(value.template.args) ||
      !value.template.args.every((entry) => typeof entry === "string")
    )
      return undefined;
    return value as unknown as DesktopAppToolsCapability;
  } catch {
    return undefined;
  }
}

const approvals = new Set(["auto", "prompt", "writes", "approve"]);
function policy(value: JsonObject): boolean {
  for (const [key, entry] of Object.entries(value)) {
    if (key === "enabled") {
      if (typeof entry !== "boolean") return false;
    } else if (["enabled_tools", "disabled_tools", "omit_tools_from"].includes(key)) {
      if (!Array.isArray(entry) || !entry.every((item) => typeof item === "string")) return false;
    } else if (key === "default_tools_approval_mode") {
      if (typeof entry !== "string" || !approvals.has(entry)) return false;
    } else if (key === "startup_timeout_sec" || key === "tool_timeout_sec") {
      if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) return false;
    } else if (key === "tools") {
      if (!object(entry)) return false;
      for (const setting of Object.values(entry)) {
        if (!object(setting)) return false;
        for (const [field, fieldValue] of Object.entries(setting)) {
          if (field === "enabled" && typeof fieldValue === "boolean") continue;
          if (
            field === "approval_mode" &&
            typeof fieldValue === "string" &&
            approvals.has(fieldValue)
          )
            continue;
          return false;
        }
      }
    } else return false;
  }
  return true;
}

function mergePolicy(base: JsonObject, next: JsonObject): JsonObject {
  const merged: JsonObject = { ...base, ...next };
  if (object(base.tools) && object(next.tools)) {
    const tools: JsonObject = { ...base.tools };
    for (const [name, value] of Object.entries(next.tools))
      tools[name] = object(value) && object(tools[name]) ? { ...tools[name], ...value } : value;
    merged.tools = tools;
  }
  return merged;
}

/** Bind a verified Desktop transport only when every relevant native policy is understood. */
export function bindDesktopAppTools(
  params: JsonObject,
  read: JsonObject,
  capability: DesktopAppToolsCapability,
): JsonObject {
  if (
    typeof params.cwd !== "string" ||
    !params.cwd ||
    !object(read.config) ||
    !Array.isArray(read.layers)
  )
    return params;
  const command = capability.template.command;
  const args = capability.template.args;
  if (
    typeof command !== "string" ||
    !command ||
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === "string")
  )
    return params;
  if (params.config != null && !object(params.config)) return params;
  const config = object(params.config) ? params.config : {};
  const native = read.config;
  if (!object(native.plugins) || !object(native.plugins[plugin])) return params;
  const pluginConfig = native.plugins[plugin];
  if (
    pluginConfig.enabled === false ||
    (pluginConfig.enabled !== undefined && pluginConfig.enabled !== true)
  )
    return params;
  if (Object.keys(pluginConfig).some((key) => key !== "enabled" && key !== "mcp_servers"))
    return params;
  if (pluginConfig.mcp_servers !== undefined && !object(pluginConfig.mcp_servers)) return params;
  const effectiveServer = object(pluginConfig.mcp_servers)
    ? pluginConfig.mcp_servers.codex_app
    : undefined;
  if (effectiveServer !== undefined && !object(effectiveServer)) return params;
  if (
    native.mcp_servers !== undefined &&
    (!object(native.mcp_servers) || native.mcp_servers.codex_app !== undefined)
  )
    return params;
  if (object(native.features) && native.features.plugins === false) return params;
  let backendOverride: boolean | undefined;
  for (const layer of read.layers) {
    if (!object(layer) || !object(layer.name) || typeof layer.name.type !== "string") return params;
    if (layer.name.type === "user" && layer.name.profile != null) return params;
    if (layer.name.type !== "sessionFlags" || layer.disabledReason != null) continue;
    if (!object(layer.config)) return params;
    if (object(layer.config.features) && layer.config.features.plugins !== undefined) return params;
    if (object(layer.config.mcp_servers) && layer.config.mcp_servers.codex_app !== undefined)
      return params;
    const flags = object(layer.config.plugins) ? layer.config.plugins[plugin] : undefined;
    if (flags !== undefined) {
      if (
        !object(flags) ||
        Object.keys(flags).some((key) => key !== "mcp_servers") ||
        !object(flags.mcp_servers)
      )
        return params;
      const server = flags.mcp_servers.codex_app;
      if (
        !object(server) ||
        Object.keys(server).some((key) => key !== "enabled") ||
        typeof server.enabled !== "boolean"
      )
        return params;
      backendOverride = server.enabled;
    }
  }
  if (backendOverride !== undefined && capability.enabledOverride === undefined) return params;
  const base: JsonObject = {};
  for (const [key, value] of Object.entries(capability.template)) {
    if (key !== "command" && key !== "args") base[key] = value;
  }
  if (!policy(base)) return params;
  let selected: JsonObject = { ...base, ...(effectiveServer ?? {}) };
  if (object(base.tools) && object(effectiveServer?.tools))
    selected = mergePolicy(base, effectiveServer);
  if (backendOverride !== undefined && capability.enabledOverride !== undefined)
    selected.enabled = capability.enabledOverride;
  if (capability.enabledOverride === false || selected.enabled === false || !policy(selected))
    return params;
  const threadPolicy: JsonObject = {};
  for (const [key, value] of Object.entries(config)) {
    if (
      key === "plugins" ||
      key === pluginPrefix ||
      key === "mcp_servers.codex_app" ||
      key.startsWith("mcp_servers.codex_app.") ||
      (key === "mcp_servers" && (!object(value) || value.codex_app !== undefined))
    )
      return params;
    if (key === `${pluginPrefix}.enabled`) {
      if (value !== true) return params;
    } else if (key.startsWith(`${serverPrefix}.`)) {
      const field = key.slice(serverPrefix.length + 1);
      if (field.includes(".")) return params;
      threadPolicy[field] = value as JsonValue;
    } else if (key.startsWith(`${pluginPrefix}.`)) return params;
  }
  if (!policy(threadPolicy) || threadPolicy.enabled === false) return params;
  selected = mergePolicy(selected, threadPolicy);
  return {
    ...params,
    config: {
      ...config,
      "mcp_servers.codex_app": {
        ...selected,
        command,
        args,
      },
    },
  };
}
