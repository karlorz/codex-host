import { z } from "zod";
import {
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
} from "./ids.js";

export const THREAD_QUESTIONS_LIST_METHOD = "codexhost/thread/questions/list";
export const THREAD_QUESTIONS_PENDING_METHOD = "codexhost/thread/questions/pending";
export const THREAD_QUESTIONS_UPDATED_METHOD = "codexhost/thread/questions/updated";
export const THREAD_QUESTION_RESPOND_METHOD = "codexhost/thread/question/respond";
export const THREAD_QUESTION_ACTIVITY_METHOD = "codexhost/thread/question/activity";
export const THREAD_QUESTION_RECORDS_LIST_METHOD = "codexhost/thread/question-records/list";

const questionAlertTarget = { turnId: hostTurnIdSchema, interactionId: hostInteractionIdSchema };
export const threadQuestionsParamsSchema = z
  .strictObject({
    threadId: hostThreadIdSchema,
    unobserved: z.literal(true).optional(),
    alertSurface: z.literal("renderer").optional(),
    claimAlert: z
      .strictObject({ ...questionAlertTarget, lease: z.literal(true).optional() })
      .optional(),
    settleAlert: z
      .strictObject({ ...questionAlertTarget, token: z.uuid(), shown: z.boolean() })
      .optional(),
  })
  .refine(({ claimAlert, settleAlert }) => !(claimAlert && settleAlert));
export const threadQuestionsListParamsSchema = threadQuestionsParamsSchema;
const field = { id: z.string().min(1), prompt: z.string(), optional: z.boolean() };
export const questionAutoResolutionSchema = z.strictObject({
  deadlineUnixMs: z.number().int().min(0).max(8_640_000_000_000_000),
  action: z.enum(["recommended", "decline"]),
  resetOnActivity: z.boolean().optional(),
});
export type QuestionAutoResolution = z.infer<typeof questionAutoResolutionSchema>;
export const threadQuestionFieldSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...field,
    type: z.literal("choice"),
    multiple: z.boolean(),
    allowOther: z.boolean(),
    options: z
      .array(
        z.strictObject({
          value: z.string().min(1),
          label: z.string(),
          description: z.string().optional(),
        }),
      )
      .min(1),
  }),
  z.strictObject({
    ...field,
    type: z.literal("text"),
    multiline: z.boolean(),
    secret: z.literal(false),
    placeholder: z.string().optional(),
    prefill: z.string().optional(),
  }),
]);
export const threadQuestionSchema = z.strictObject({
  interactionId: hostInteractionIdSchema,
  turnId: hostTurnIdSchema,
  title: z.string().optional(),
  expiresAt: z.string().optional(),
  autoResolution: questionAutoResolutionSchema.optional(),
  questions: z.array(threadQuestionFieldSchema).min(1),
});
export const threadQuestionsResultSchema = z.strictObject({
  questions: z.array(threadQuestionSchema),
  alertClaimed: z.boolean().optional(),
  alertLease: z.uuid().optional(),
});
export const questionRecordOutcomeSchema = z.enum([
  "answered",
  "skipped",
  "closedByHarness",
  "expired",
  "turnEnded",
]);
export type QuestionRecordOutcome = z.infer<typeof questionRecordOutcomeSchema>;
export const threadQuestionRecordSchema = z.strictObject({
  interactionId: hostInteractionIdSchema,
  turnId: hostTurnIdSchema,
  itemId: hostItemIdSchema,
  title: z.string().optional(),
  questions: z.array(threadQuestionFieldSchema).min(1),
  outcome: questionRecordOutcomeSchema,
  answers: z.record(z.string(), z.array(z.string())),
});
export const threadQuestionPendingAnchorSchema = z.strictObject({
  interactionId: hostInteractionIdSchema,
  turnId: hostTurnIdSchema,
  itemId: hostItemIdSchema,
});
export const threadQuestionRecordsResultSchema = z.strictObject({
  records: z.array(threadQuestionRecordSchema),
  pendingAnchors: z.array(threadQuestionPendingAnchorSchema),
});
export type ThreadQuestionRecord = z.infer<typeof threadQuestionRecordSchema>;
export type ThreadQuestionPendingAnchor = z.infer<typeof threadQuestionPendingAnchorSchema>;
export const threadQuestionRespondParamsSchema = z.strictObject({
  threadId: hostThreadIdSchema,
  interactionId: hostInteractionIdSchema,
  turnId: hostTurnIdSchema,
  answers: z.record(z.string(), z.array(z.string())),
  cancelled: z.boolean().default(false),
});
export const threadQuestionRespondResultSchema = z.strictObject({ accepted: z.literal(true) });
export const threadQuestionActivityParamsSchema = z.strictObject({
  threadId: hostThreadIdSchema,
  interactionId: hostInteractionIdSchema,
  turnId: hostTurnIdSchema,
});
export const threadQuestionActivityResultSchema = z.strictObject({
  autoResolution: questionAutoResolutionSchema.nullable(),
});
export type ThreadQuestion = z.infer<typeof threadQuestionSchema>;
export type ThreadQuestionRespondParams = z.infer<typeof threadQuestionRespondParamsSchema>;

export const threadQuestionSummarySchema = z.object({
  interactionId: z.string().min(1),
  turnId: z.string().min(1),
  title: z.string().optional(),
  questionCount: z.number().int().nonnegative(),
  firstQuestion: z.string().optional(),
});
export type ThreadQuestionSummary = z.infer<typeof threadQuestionSummarySchema>;

export const threadQuestionsUpdatedParamsSchema = z.object({
  threadId: z.string().min(1),
  threadTitle: z.string().optional(),
  questions: z.array(threadQuestionSummarySchema),
  alertSurface: z.literal("renderer").optional(),
  leasedAlerts: z.literal(true).optional(),
});
export type ThreadQuestionsUpdatedParams = z.infer<typeof threadQuestionsUpdatedParamsSchema>;

export const threadQuestionsPendingParamsSchema = z.object({});
export const threadQuestionsPendingResultSchema = z.object({
  threads: z.array(threadQuestionsUpdatedParamsSchema),
  alertSurface: z.literal("renderer").optional(),
});
export type ThreadQuestionsPendingResult = z.infer<typeof threadQuestionsPendingResultSchema>;
