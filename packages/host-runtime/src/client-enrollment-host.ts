import {
  ENROLLMENT_APPEND_METHOD,
  ENROLLMENT_LIST_METHOD,
  ENROLLMENT_REVOKE_METHOD,
  enrollmentAppendParamsSchema,
  enrollmentAppendResultSchema,
  enrollmentListParamsSchema,
  enrollmentListResultSchema,
  enrollmentRevokeParamsSchema,
  enrollmentRevokeResultSchema,
} from "@codexhost/shared-contracts";

import type { EnrollmentAuthority } from "./client-enrollment-authority.js";

export function isEnrollmentHostMethod(method: string): boolean {
  return (
    method === ENROLLMENT_LIST_METHOD ||
    method === ENROLLMENT_REVOKE_METHOD ||
    method === ENROLLMENT_APPEND_METHOD
  );
}

export async function handleEnrollmentHostRequest(input: {
  enrollment: EnrollmentAuthority | undefined;
  method: string;
  params: unknown;
}): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
  if (!input.enrollment) {
    return { error: { code: -32000, message: "Enrollment is unavailable on this Host" } };
  }
  if (input.method === ENROLLMENT_LIST_METHOD) {
    const parsed = enrollmentListParamsSchema.safeParse(input.params ?? {});
    if (!parsed.success) {
      return { error: { code: -32602, message: "Invalid enrollment list request" } };
    }
    return {
      result: enrollmentListResultSchema.parse({ enrollments: input.enrollment.listPublic() }),
    };
  }
  if (input.method === ENROLLMENT_APPEND_METHOD) {
    const parsed = enrollmentAppendParamsSchema.safeParse(input.params ?? {});
    if (!parsed.success) {
      return { error: { code: -32602, message: "Invalid enrollment append request" } };
    }
    const current = input.enrollment
      .listPublic()
      .find((enrollment) => enrollment.enrollmentId === parsed.data.enrollmentId);
    if (!current) {
      return { error: { code: -32000, message: "Enrollment is not active" } };
    }
    try {
      await input.enrollment.appendGrant({
        clientId: current.clientId,
        enrollmentId: parsed.data.enrollmentId,
        threadId: parsed.data.threadId,
        verbs: ["read"],
      });
      return {
        result: enrollmentAppendResultSchema.parse({ enrollments: input.enrollment.listPublic() }),
      };
    } catch (error) {
      return {
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Enrollment could not be extended",
        },
      };
    }
  }
  const parsed = enrollmentRevokeParamsSchema.safeParse(input.params ?? {});
  if (!parsed.success) {
    return { error: { code: -32602, message: "Invalid enrollment revoke request" } };
  }
  try {
    return {
      result: enrollmentRevokeResultSchema.parse(
        await input.enrollment.revokeEnrollment(parsed.data.enrollmentId),
      ),
    };
  } catch (error) {
    return {
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : "Enrollment is not active",
      },
    };
  }
}
