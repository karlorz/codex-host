import { MailboxError } from "./mailbox.mjs";

const fields = ["account", "workspace", "dot", "thread", "subscription"];
const permissions = {
  owner: ["grant", "revoke"],
  requester: ["create", "inspect", "dispatch", "wait"],
  plugin: ["reply"],
};
const deny = () => {
  throw new MailboxError("FORBIDDEN");
};

// Handles are supplied by the trusted synthetic adapter, never decoded from a body.
export function createAuthorizationBoundary(mailbox, allowlist, { clock = Date.now } = {}) {
  if (!Array.isArray(allowlist) || allowlist.length > 100 || typeof clock !== "function") deny();
  const handles = new Map();
  const identities = new WeakMap();
  for (const entry of allowlist) {
    if (
      !entry ||
      typeof entry.reference !== "string" ||
      !entry.reference ||
      handles.has(entry.reference) ||
      typeof entry.principal !== "string" ||
      !entry.principal ||
      !permissions[entry.role] ||
      !Array.isArray(entry.operations) ||
      !entry.operations.length ||
      entry.operations.some((operation) => !permissions[entry.role].includes(operation)) ||
      !Number.isSafeInteger(entry.expiresAt) ||
      entry.expiresAt < 0 ||
      !entry.target ||
      fields.some((field) => typeof entry.target[field] !== "string" || !entry.target[field]) ||
      typeof entry.requester !== "string" ||
      !entry.requester ||
      typeof entry.plugin !== "string" ||
      !entry.plugin
    )
      deny();
    const grant = structuredClone(entry);
    const handle = Object.freeze({ reference: entry.reference });
    handles.set(entry.reference, handle);
    identities.set(handle, grant);
  }

  function authorize(handle, operation, input) {
    const grant = handle && typeof handle === "object" ? identities.get(handle) : undefined;
    const at = clock();
    if (
      !grant ||
      !Number.isSafeInteger(at) ||
      grant.revokedAt != null ||
      at >= grant.expiresAt ||
      !grant.operations.includes(operation) ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input)
    )
      deny();
    if (
      ["principal", "role", "context", "identity", "destination"].some((field) =>
        Object.hasOwn(input, field),
      )
    )
      deny();
    let stored = input;
    if (operation !== "grant") {
      try {
        stored = mailbox.bindingTarget(input.bindingId);
      } catch {
        deny();
      }
    }
    if (
      !stored ||
      fields.some((field) => stored[field] !== grant.target[field]) ||
      stored.requester !== grant.requester ||
      stored.plugin !== grant.plugin ||
      (operation === "grant" && input.expiresAt > grant.expiresAt)
    )
      deny();
    const proposed = input.binding;
    if (proposed && fields.some((field) => proposed[field] !== grant.target[field])) deny();
    if (operation !== "grant" && grant.role === "owner" && stored.owner !== grant.principal) deny();
    if (grant.role === "requester" && stored.requester !== grant.principal) deny();
    if (grant.role === "plugin" && stored.plugin !== grant.principal) deny();
    return Object.freeze({ principal: grant.principal, role: grant.role });
  }

  const service = {};
  for (const operation of Object.values(permissions).flat()) {
    service[operation] = (handle, input) => {
      let safe;
      try {
        safe = structuredClone(input);
      } catch {
        deny();
      }
      return mailbox[operation](authorize(handle, operation, safe), safe);
    };
  }
  return Object.freeze({
    mailbox: Object.freeze(service),
    resolve(reference) {
      const handle = handles.get(reference);
      if (!handle) deny();
      return handle;
    },
  });
}
