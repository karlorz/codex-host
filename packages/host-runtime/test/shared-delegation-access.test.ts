import { expect, it } from "vitest";

import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import { sharedDelegationRegistration } from "../src/shared-delegation.js";
import type { SharedThreadBridge } from "../src/shared-thread-bridge.js";

it("does not use a local workspace path as authority for a shared-owner Thread", async () => {
  const local = {
    ownsThread: async (id: string) => id === "local" || id === "shared",
    threadWorkspace: async () => "/synthetic/same-spelling",
  } as unknown as DelegationControlRegistration;
  const bridge = {
    options: { delegateCreates: true },
    ownership: async ([id]: string[]) => {
      if (id === "unknown") throw new Error("owner unreachable");
      return new Map(id === "shared" ? [["shared", "fixture-harness"]] : []);
    },
  } as unknown as SharedThreadBridge;
  const registry = new DelegationControlRegistry();
  registry.register(sharedDelegationRegistration(local, bridge), { harnessCatalog: true });
  expect(await registry.threadWorkspace("local")).toBe("/synthetic/same-spelling");
  expect(await registry.threadWorkspace("shared")).toBeUndefined();
  expect(await registry.threadWorkspace("unknown")).toBeUndefined();
  registry.close();
});
