import { createHash, timingSafeEqual } from "node:crypto";

export function requireValue(condition, message = "Invalid parameters") {
  if (!condition) throw new Error(message);
}

export function equal(a, b) {
  const digest = (s) => createHash("sha256").update(s).digest();
  return typeof a === "string" && typeof b === "string" && timingSafeEqual(digest(a), digest(b));
}

export const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const identifier = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(s);
export const text = (s) =>
  typeof s === "string" && s.trim().length > 0 && Buffer.byteLength(s) <= 4096;

export function fields(value, names) {
  requireValue(value && typeof value === "object" && !Array.isArray(value));
  requireValue(Object.keys(value).every((key) => names.includes(key)));
}

export function validateConfig(config, now) {
  fields(config, ["ownerToken", "pluginToken", "scope", "expiresAt"]);
  requireValue(
    [config.ownerToken, config.pluginToken].every((s) => typeof s === "string" && s.length >= 32),
  );
  requireValue(
    !equal(config.ownerToken, config.pluginToken),
    "Separate owner and plugin credentials required",
  );
  fields(config.scope, ["account", "workspace", "dot", "room", "consentId"]);
  const scope = Object.fromEntries(
    ["account", "workspace", "dot", "room", "consentId"].map((k) => {
      requireValue(identifier(config.scope[k]));
      return [k, config.scope[k]];
    }),
  );
  requireValue(
    Number.isSafeInteger(config.expiresAt) &&
      config.expiresAt > 0 &&
      config.expiresAt <= now + 3600000,
    "Local grant must expire within one hour",
  );
  return { ...config, scope };
}
