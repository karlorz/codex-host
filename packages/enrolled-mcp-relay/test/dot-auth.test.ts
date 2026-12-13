import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DotStateStore } from "../src/dot-state.js";
import { describe, expect, it, vi } from "vitest";
import { createDotConnectorAuth, type DotVerifiedAccess } from "../src/dot-auth.js";

const policy = {
  issuer: "https://issuer.example.invalid",
  resource: "https://resource.example.invalid/mcp",
  subject: "fixture-owner",
  scopes: ["fixture.read", "fixture.reply"],
};
const claims: DotVerifiedAccess = {
  tokenUse: "access_token",
  active: true,
  issuer: policy.issuer,
  audiences: [policy.resource],
  subject: policy.subject,
  scopes: [...policy.scopes],
  expiresAt: 1100,
  session: "authenticated-session",
};
const request = (headers: Record<string, string[]>, url = "/mcp") =>
  ({ headersDistinct: headers, url }) as unknown as IncomingMessage;
const mcp = request({ authorization: ["Bearer fixture-access"] });
const owner = request({ authorization: ["OwnerFixture local"] });
const identity = { principal: policy.subject, session: claims.session };
function fixture() {
  let seconds = 1000;
  const verifyAccessToken = vi.fn(async (token: string): Promise<DotVerifiedAccess | undefined> =>
    token === "fixture-access" ? { ...claims } : undefined,
  );
  const checkEntitlement = vi.fn(async (): Promise<boolean | undefined> => true);
  const verifyLocalOwner = vi.fn(async (req: IncomingMessage) =>
    req.headersDistinct.authorization?.[0] === "OwnerFixture local"
      ? { ...identity, entitled: true }
      : undefined,
  );
  const dependencies = {
    verifyAccessToken,
    checkEntitlement,
    verifyLocalOwner,
    nowSeconds: () => seconds,
  };
  return {
    hooks: createDotConnectorAuth(policy, dependencies),
    dependencies,
    verifyAccessToken,
    checkEntitlement,
    verifyLocalOwner,
    time: (n: number) => {
      seconds = n;
    },
  };
}

describe("isolated Dot connector authorization hooks", () => {
  it("admits only verified, entitled token identity and a separately verified local owner", async () => {
    const f = fixture();
    await expect(f.hooks.authenticateMcp(mcp)).resolves.toEqual(identity);
    expect(f.verifyAccessToken).toHaveBeenCalledWith("fixture-access", {
      issuer: policy.issuer,
      resource: policy.resource,
    });
    expect(f.checkEntitlement).toHaveBeenCalledWith({
      issuer: policy.issuer,
      resource: policy.resource,
      subject: policy.subject,
      session: identity.session,
      scopes: policy.scopes,
    });
    expect(f.verifyLocalOwner).not.toHaveBeenCalled();
    await expect(f.hooks.authenticateOwner(owner)).resolves.toEqual(identity);
    await expect(f.hooks.authenticateOwner(mcp)).resolves.toBeUndefined();
    await expect(f.hooks.authenticateMcp(owner)).resolves.toBeUndefined();
    expect(f.verifyAccessToken).toHaveBeenCalledTimes(1);
  });

  it("preserves the existing owner-pairing challenge's authenticated session boundary", async () => {
    const f = fixture();
    const directory = mkdtempSync(join(tmpdir(), "codexhost-dot-auth-fixture-"));
    const state = new DotStateStore(directory);
    try {
      const ownerIdentity = await f.hooks.authenticateOwner(owner);
      expect(ownerIdentity).toEqual(identity);
      const { challenge } = state.createPairing(ownerIdentity!);
      f.verifyAccessToken.mockResolvedValueOnce({
        ...claims,
        session: "other-authenticated-session",
      });
      const other = await f.hooks.authenticateMcp(mcp);
      expect(other).toEqual({ ...identity, session: "other-authenticated-session" });
      expect(() => state.redeemPairing(other!, challenge)).toThrow(
        "pairing identity does not match",
      );
      const authorized = await f.hooks.authenticateMcp(mcp);
      expect(state.redeemPairing(authorized!, challenge).bindingId).toEqual(expect.any(String));
    } finally {
      state.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["inactive", { active: false }],
    ["wrong token use", { tokenUse: "id_token" }],
    ["issuer", { issuer: policy.issuer + "/other" }],
    ["audience", { audiences: [policy.resource + "/different"] }],
    ["additional audience", { audiences: [policy.resource, "other"] }],
    ["wrong subject", { subject: "another-account" }],
    ["missing scope", { scopes: ["fixture.read"] }],
    ["scope prefix", { scopes: ["fixture.reader", "fixture.reply"] }],
    ["additional scope", { scopes: [...policy.scopes, "admin"] }],
    ["duplicate scope", { scopes: ["fixture.read", "fixture.read"] }],
    ["incomplete scope array", { scopes: Array<string>(2).fill("fixture.read", 1) }],
    ["at expiry", { expiresAt: 1000 }],
    ["malformed expiry", { expiresAt: Infinity }],
    ["not yet valid", { notBefore: 1001 }],
    ["missing attested session", { session: "" }],
  ])("denies %s before asking about entitlement", async (_label, changed) => {
    const f = fixture();
    f.verifyAccessToken.mockResolvedValue({
      ...claims,
      ...(changed as object),
    } as DotVerifiedAccess);
    await expect(f.hooks.authenticateMcp(mcp)).resolves.toBeUndefined();
    expect(f.checkEntitlement).not.toHaveBeenCalled();
  });

  it("never substitutes hints, cookies, query or duplicate bearer values for one credential", async () => {
    const f = fixture();
    const hints = {
      cookie: ["fixture"],
      "x-session": [claims.session],
      "x-subject": [policy.subject],
    };
    for (const headers of [
      hints,
      { authorization: ["Basic fixture"] },
      { authorization: ["Bearer two tokens"] },
      { authorization: ["Bearer fixture-access", "Bearer fixture-access"] },
    ]) {
      await expect(
        f.hooks.authenticateMcp(request(headers, "/mcp?access_token=fixture-access")),
      ).resolves.toBeUndefined();
    }
    expect(f.verifyAccessToken).not.toHaveBeenCalled();
    expect(f.checkEntitlement).not.toHaveBeenCalled();
    await expect(
      f.hooks.authenticateMcp(request({ authorization: ["Bearer unrecognized-fixture"] })),
    ).resolves.toBeUndefined();
    expect(f.checkEntitlement).not.toHaveBeenCalled();
  });

  it("rejects absent or failed verification, missing or revoked entitlement, and expiry during the check", async () => {
    const f = fixture();
    f.verifyAccessToken
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("private fixture"));
    f.checkEntitlement
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("private fixture"));
    for (let i = 0; i < 5; i++) await expect(f.hooks.authenticateMcp(mcp)).resolves.toBeUndefined();
    f.checkEntitlement.mockImplementationOnce(async () => {
      f.time(1100);
      return true;
    });
    await expect(f.hooks.authenticateMcp(mcp)).resolves.toBeUndefined();
  });

  it("requires independently entitled owner, exact subject and an authenticated owner session", async () => {
    const f = fixture();
    for (const result of [
      { ...identity, entitled: false },
      { ...identity, principal: "other", entitled: true },
      { ...identity, session: "", entitled: true },
      undefined,
    ]) {
      f.verifyLocalOwner.mockResolvedValueOnce(result);
      await expect(f.hooks.authenticateOwner(owner)).resolves.toBeUndefined();
    }
    f.verifyLocalOwner.mockRejectedValueOnce(new Error("private fixture"));
    await expect(f.hooks.authenticateOwner(owner)).resolves.toBeUndefined();
    expect(f.verifyAccessToken).not.toHaveBeenCalled();
    expect(f.checkEntitlement).not.toHaveBeenCalled();
  });

  it("rejects an absent or ambiguous policy at startup and snapshots the reviewed scope list", async () => {
    const f = fixture();
    for (const bad of [
      { ...policy, subject: "" },
      { ...policy, scopes: [] },
      { ...policy, scopes: ["*"] },
      { ...policy, scopes: Array<string>(1) },
      { ...policy, scopes: ["fixture.read", "fixture.read"] },
    ]) {
      expect(() => createDotConnectorAuth(bad, f.dependencies)).toThrow();
    }
    const scopes = [...policy.scopes];
    const hooks = createDotConnectorAuth({ ...policy, scopes }, f.dependencies);
    scopes[0] = "admin";
    f.verifyAccessToken.mockResolvedValueOnce({ ...claims, scopes: [...policy.scopes].reverse() });
    await expect(hooks.authenticateMcp(mcp)).resolves.toEqual(identity);
  });
});
