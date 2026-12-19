import { parseEnrollmentClientId } from "./client-enrollment.js";
import { DelegationControlError } from "./delegation-types.js";

export const ENROLLMENT_APPEND_ROUTE = "/v1/enroll/append";

type AppendVerb = "read" | "send";

export interface EnrollmentGrant {
  clientId: string;
  enrollmentId: string;
  threadId: string;
  verbs: AppendVerb[];
}

export type EnrollmentGrantReceipt = Omit<EnrollmentGrant, "verbs"> & {
  addedVerbs: AppendVerb[];
};

export type EnrollmentScopeChange = EnrollmentGrantReceipt & {
  changedAt: string;
  approvedBy: "host-session";
};

function exactId(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/u.test(value)) {
    throw new DelegationControlError("INVALID_ARGUMENT", `An exact ${label} ID is required`);
  }
  return value;
}

function isAppendVerb(value: unknown): value is AppendVerb {
  return value === "read" || value === "send";
}

export function parseEnrollmentGrant(input: Record<string, unknown>): EnrollmentGrant {
  if (
    Object.keys(input).some(
      (key) => !["clientId", "enrollmentId", "threadId", "verbs"].includes(key),
    )
  ) {
    throw new DelegationControlError("INVALID_ARGUMENT", "Expected one local Thread grant");
  }
  const { verbs } = input;
  if (!Array.isArray(verbs) || verbs.length === 0 || !verbs.every(isAppendVerb)) {
    throw new DelegationControlError("INVALID_ARGUMENT", "Select read, send, or both");
  }
  return {
    clientId: parseEnrollmentClientId(typeof input.clientId === "string" ? input.clientId : ""),
    enrollmentId: exactId(input.enrollmentId, "enrollment"),
    threadId: exactId(input.threadId, "local Thread"),
    verbs: [...new Set(verbs)],
  };
}
