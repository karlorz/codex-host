import type { IncomingMessage } from "node:http";
import type { DotConnectorOptions } from "./dot-connector.js";
import type { DotIdentity } from "./dot-state.js";

type Awaitable<T> = T | Promise<T>;
export interface DotAuthPolicy {
  readonly issuer: string;
  readonly resource: string;
  readonly subject: string;
  /** Exact whole-connector grant, not per-method authorization. */
  readonly scopes: readonly string[];
}

export interface DotVerifiedAccess {
  readonly tokenUse: "access_token";
  readonly active: boolean;
  readonly issuer: string;
  readonly audiences: readonly string[];
  readonly subject: string;
  readonly scopes: readonly string[];
  /** UTC epoch seconds. */
  readonly expiresAt: number;
  readonly notBefore?: number;
  /** Credential-bound, server-authenticated correlation only. Never a room selector. */
  readonly session: string;
}

export interface DotAuthAuthorities {
  /** Validate the credential with a pinned authority. Never return decoded-but-unverified
   * claims. Supply the complete audience/scope sets, active access-token status, and
   * a session attested by the authority. Return undefined if any is unavailable. */
  verifyAccessToken(
    token: string,
    expected: Readonly<Pick<DotAuthPolicy, "issuer" | "resource">>,
  ): Awaitable<DotVerifiedAccess | undefined>;
  /** Must establish this subject and session's current entitlement to this exact grant. */
  checkEntitlement(
    grant: DotAuthPolicy & { readonly session: string },
  ): Awaitable<boolean | undefined>;
  /** Independent owner authentication + entitlement. Loopback locality alone is not evidence. */
  verifyLocalOwner(
    request: IncomingMessage,
  ): Awaitable<(DotIdentity & { entitled: boolean }) | undefined>;
  nowSeconds?: () => number;
}

function clean(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    Buffer.byteLength(value) <= limit
  );
}
function scope(value: unknown): value is string {
  return clean(value, 256) && !value.includes("*") && /^[\x21\x23-\x5b\x5d-\x7e]+$/u.test(value);
}
function exactGrant(input: unknown, scopes: readonly string[]): boolean {
  if (!Array.isArray(input) || input.length !== scopes.length) return false;
  const supplied = new Set(input);
  return scopes.every((required) => supplied.has(required));
}
function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function bearer(request: IncomingMessage): string | undefined {
  // headersDistinct preserves duplicates that the normalized authorization field can hide.
  const auth = request.headersDistinct.authorization;
  if (!Array.isArray(auth) || auth.length !== 1) return;
  const value = auth[0];
  if (typeof value !== "string" || value.length > 8192) return;
  return /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(value)?.[1];
}

/** Opt-in hooks. No issuer discovery, key management, network calls, or production wiring. */
export function createDotConnectorAuth(
  policy: DotAuthPolicy,
  authorities: DotAuthAuthorities,
): Pick<DotConnectorOptions, "authenticateMcp" | "authenticateOwner"> {
  const { issuer, resource, subject } = policy;
  if (
    !clean(issuer, 2048) ||
    !clean(resource, 2048) ||
    !clean(subject, 256) ||
    !Array.isArray(policy.scopes) ||
    policy.scopes.length < 1 ||
    policy.scopes.length > 32 ||
    ![...policy.scopes].every(scope) ||
    new Set(policy.scopes).size !== policy.scopes.length
  ) {
    throw new Error("Invalid Dot authorization policy");
  }
  const scopes = Object.freeze([...policy.scopes]);
  const expected = Object.freeze({ issuer, resource });
  const {
    verifyAccessToken,
    checkEntitlement,
    verifyLocalOwner,
    nowSeconds = () => Math.floor(Date.now() / 1000),
  } = authorities;
  if (
    [verifyAccessToken, checkEntitlement, verifyLocalOwner, nowSeconds].some(
      (f) => typeof f !== "function",
    )
  ) {
    throw new Error("Dot authorization authorities are required");
  }
  return {
    async authenticateMcp(request) {
      try {
        const token = bearer(request);
        if (!token) return;
        const access = await verifyAccessToken(token, expected);
        if (
          !access ||
          access.tokenUse !== "access_token" ||
          access.active !== true ||
          access.issuer !== issuer ||
          access.subject !== subject ||
          !Array.isArray(access.audiences) ||
          access.audiences.length !== 1 ||
          access.audiences[0] !== resource ||
          !exactGrant(access.scopes, scopes) ||
          !clean(access.session, 256)
        )
          return;
        const { session, expiresAt, notBefore } = access;
        const validNow = () => {
          const now = nowSeconds();
          return (
            timestamp(now) &&
            timestamp(expiresAt) &&
            now < expiresAt &&
            (notBefore === undefined || (timestamp(notBefore) && now >= notBefore))
          );
        };
        if (!validNow()) return;
        if (
          (await checkEntitlement({ issuer, resource, subject, scopes, session })) !== true ||
          !validNow()
        )
          return;
        return { principal: subject, session };
      } catch {
        // Unknown verification or entitlement is a denial. Do not surface provider data/tokens.
        return undefined;
      }
    },
    async authenticateOwner(request) {
      try {
        const owner = await verifyLocalOwner(request);
        if (owner?.entitled === true && owner.principal === subject && clean(owner.session, 256)) {
          return { principal: subject, session: owner.session };
        }
      } catch {
        // A rejected owner credential never falls back to the MCP verifier.
      }
      return undefined;
    },
  };
}
