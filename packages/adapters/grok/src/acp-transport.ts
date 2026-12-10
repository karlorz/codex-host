import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import {
  questionAutoResolutionSchema,
  type QuestionAutoResolution,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
  type Client,
  type InitializeResponse,
  type NewSessionResponse,
  type LoadSessionResponse,
  type PermissionOption,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

import { parseGrokAvailableCommands, type GrokAvailableCommand } from "./grok-slash-commands.js";
import { parseGrokModelState } from "./grok-models.js";
import { GrokExecutableError, grokInvocation, resolveGrokExecutable } from "./command.js";
import {
  GROK_SESSION_DELETE_METHOD,
  GROK_SESSION_FORK_METHOD,
  isGrokMethodNotFound,
  parseGrokForkResponse,
  type GrokForkParams,
} from "./grok-fork.js";
import {
  grokCompactionEventFromUpdate,
  isGrokExtensionSessionUpdateMethod,
} from "./grok-compaction.js";
import {
  GROK_SCHEDULER_DELETE_METHOD,
  GROK_TASK_KILL_METHOD,
  GROK_TASK_LIST_METHOD,
  grokBackgroundEventFromUpdate,
  isGrokBackgroundNotificationMethod,
  type GrokBackgroundTransportEvent,
} from "./grok-background.js";
import { grokSubagentEventFromUpdate } from "./grok-subagent.js";
import {
  GROK_COMPACT_CONVERSATION_FALLBACK_METHOD,
  GROK_COMPACT_CONVERSATION_METHOD,
  parseGrokCompactResult,
  type GrokCompactResult,
} from "./grok-manual-compaction.js";
import {
  GROK_REWIND_EXECUTE_METHOD,
  parseGrokRewindResponse,
  type GrokRewindParams,
} from "./grok-rewind.js";
import {
  GROK_MCP_ELICIT_METHOD,
  grokElicitationResolvedToolCallId,
  grokMcpElicitCancel,
  parseGrokMcpElicitParams,
  type GrokMcpElicitFormRequest,
  type GrokMcpElicitResponse,
} from "./grok-elicitation.js";
import { grokCodexhostSessionMeta } from "./grok-codexhost-session-rules.js";
import {
  decodeGrokPermissionModeId,
  grokOpenPermissionPolicy,
  grokPermissionModeSessionMeta,
  type GrokSessionMode,
} from "./permission-modes.js";
import {
  GROK_PERMISSION_MODE_METHOD,
  GrokPermissionConfirmation,
  grokPermissionLogFilter,
} from "./permission-confirmation.js";
import {
  GROK_ASK_USER_QUESTION_METHOD,
  GROK_QUESTION_ACTIVITY_METHOD,
  parseGrokQuestionRequest,
  type GrokQuestionRequest,
  type GrokQuestionResponse,
} from "./grok-questions.js";
import {
  isGrokExitPlanModeMethod,
  parseGrokPlanApprovalRequest,
  type GrokPlanApprovalRequest,
  type GrokPlanApprovalResponse,
} from "./grok-plan-approval.js";
import {
  GROK_INTERJECT_FALLBACK_METHOD,
  GROK_INTERJECT_METHOD,
  GrokSteerMissedTurnError,
  parseGrokInterjectResult,
} from "./grok-interject.js";

export type GrokTransportFaultKind =
  | "notInstalled"
  | "authenticationRequired"
  | "unavailable"
  | "protocolError"
  | "processExited"
  | "unsupported";

export class GrokTransportError extends Error {
  readonly diagnostic: string | undefined;

  constructor(
    readonly kind: GrokTransportFaultKind,
    message: string,
    options?: ErrorOptions & { diagnostic?: string },
  ) {
    super(message, options);
    this.diagnostic = options?.diagnostic;
    this.name = "GrokTransportError";
  }
}

export type GrokTransportEvent =
  | {
      type: "goal.changed";
      update: Record<string, unknown> | null;
      metadata?: Record<string, unknown>;
    }
  | { type: "user.text"; text: string; messageId?: string; metadata?: Record<string, unknown> }
  | { type: "agent.text"; text: string; messageId?: string; metadata?: Record<string, unknown> }
  | { type: "agent.thought"; text: string; messageId?: string; metadata?: Record<string, unknown> }
  | {
      type: "tool.call";
      callId: string;
      title: string;
      name?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown[];
      metadata?: Record<string, unknown>;
    }
  | {
      type: "tool.update";
      callId: string;
      title?: string | null;
      name?: string | null;
      kind?: string | null;
      status?: string | null;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown[] | null;
      metadata?: Record<string, unknown>;
    }
  | { type: "usage"; update: SessionUpdate; metadata?: Record<string, unknown> }
  | { type: "tool.input.delta"; text: string; metadata?: Record<string, unknown> }
  | {
      type: "response.completed";
      usage?: unknown;
      messageId?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      type: "turn.completed";
      nativeTurnKey: string;
      stopReason: string;
      usage?: unknown;
      metadata?: Record<string, unknown>;
    }
  | { type: "rewind.marker"; targetPromptIndex: number; metadata?: Record<string, unknown> }
  | {
      type: "compaction.started";
      tokensUsed?: number;
      contextWindowTokens?: number;
      metadata?: Record<string, unknown>;
    }
  | {
      type: "compaction.completed";
      outcome: "succeeded" | "cancelled" | "failed";
      tokensBefore?: number;
      tokensAfter?: number;
      contextWindowTokens?: number;
      errorMessage?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      type: "subagent.spawned";
      nativeSubagentId: string;
      parentPromptId?: string;
      childSessionId?: string;
      attemptId?: string;
      description?: string;
      role?: string;
      model?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      type: "subagent.finished";
      nativeSubagentId: string;
      status: "completed" | "failed" | "interrupted";
      resultSummary?: string;
      output?: string;
      metadata?: Record<string, unknown>;
    }
  | { type: "interaction.resolved"; toolCallId: string; metadata?: Record<string, unknown> }
  | { type: "session.mode"; modeId: string; metadata?: Record<string, unknown> }
  | GrokBackgroundTransportEvent;

export interface GrokPermissionRequest {
  request: RequestPermissionRequest;
  options: PermissionOption[];
}

export interface GrokAcpTransportOptions {
  cwd: string;
  command?: string;
  environment?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
  closeTimeoutMs?: number;
  onFault?: (error: GrokTransportError) => void;
}

export interface GrokForkOpenInput {
  kind: "fork";
  sourceSessionId: string;
  sourceCwd: string;
  targetPromptIndex: number;
  sessionKind?: string;
  sourceWorkspaceDir?: string;
}

export interface GrokRewindOpenInput {
  kind: "rewind";
  sessionId: string;
  targetPromptIndex: number;
}

export interface GrokNativeSessionLocation {
  cwd: string;
  sourceWorkspaceDir?: string;
}

export type GrokOpenInput =
  | { kind: "create"; permissionModeId: HarnessPermissionModeId; modelId?: string }
  | { kind: "resume"; sessionId: string; permissionModeId: HarnessPermissionModeId }
  | GrokForkOpenInput
  | GrokRewindOpenInput;

export interface GrokOpenResult {
  initialize: InitializeResponse;
  session: NewSessionResponse | LoadSessionResponse;
  sessionId: string;
  replay: GrokTransportEvent[];
  signals?: unknown;
}
interface ActivePrompt {
  onEvent(event: GrokTransportEvent): void;
  onPermission(request: GrokPermissionRequest): Promise<RequestPermissionResponse>;
  onElicitation(request: GrokMcpElicitFormRequest): Promise<GrokMcpElicitResponse>;
  onQuestion(request: GrokQuestionRequest): Promise<GrokQuestionResponse>;
  onPlanApproval?(request: GrokPlanApprovalRequest): Promise<GrokPlanApprovalResponse>;
}

interface ActiveCompact {
  onEvent(event: GrokTransportEvent): void;
  cancellationRequested: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function acpToolName(update: unknown, metadata?: Record<string, unknown>): string | undefined {
  if (!isRecord(update)) return undefined;
  if (typeof update.name === "string" && update.name.length > 0) return update.name;
  const meta = isRecord(update._meta) ? update._meta : metadata;
  const tool = meta && isRecord(meta["x.ai/tool"]) ? meta["x.ai/tool"] : undefined;
  return tool && typeof tool.name === "string" && tool.name.length > 0 ? tool.name : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyStartupError(error: unknown): GrokTransportError {
  if (error instanceof GrokTransportError) return error;
  if (error instanceof GrokExecutableError) {
    return new GrokTransportError("notInstalled", error.message, { cause: error });
  }
  const text = errorText(error).toLowerCase();
  if (
    text.includes("auth_required") ||
    text.includes("authentication") ||
    text.includes("not logged in") ||
    text.includes("sign in")
  ) {
    return new GrokTransportError("authenticationRequired", "Grok CLI authentication is required", {
      cause: error,
    });
  }
  return new GrokTransportError("unavailable", "Grok CLI could not start", { cause: error });
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, operation: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(
        () => reject(new GrokTransportError("unavailable", `${operation} timed out`)),
        milliseconds,
      );
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
export interface GrokShutdownChild {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: { readonly destroyed: boolean };
  readonly stderr: { readonly destroyed: boolean };
  once(event: "exit" | "close", listener: () => void): unknown;
  removeListener(event: "exit" | "close", listener: () => void): unknown;
  kill?(signal: NodeJS.Signals): boolean;
}

export interface GrokProcessSignalOutcome {
  readonly pid: number | undefined;
  readonly signal: NodeJS.Signals;
  readonly delivered: boolean;
  readonly status: number | null;
  readonly resultSignal: NodeJS.Signals | null;
  readonly errorCode: string | null;
}

function errorCodeOf(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const code = error.code;
  return typeof code === "string" || typeof code === "number" ? String(code) : null;
}

function stdioClosed(child: GrokShutdownChild): boolean {
  return child.stdout.destroyed && child.stderr.destroyed;
}

/**
 * Bounded confirmation that the child is terminal and its stdio is closed. A Windows wrapper
 * process can exit before descendants release inherited pipes, so `exit` alone is not enough.
 */
export function waitForExit(child: GrokShutdownChild, timeoutMs: number): Promise<boolean> {
  if ((child.exitCode !== null || child.signalCode !== null) && stdioClosed(child)) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    const finish = (confirmed: boolean): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      resolve(confirmed);
    };
    const onExit = (): void => {
      if (stdioClosed(child)) finish(true);
    };
    const onClose = (): void => finish(true);
    timeout = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

/** Keeps a failed `taskkill` inspectable without reading its stderr. */
export function signalProcessTree(
  child: GrokShutdownChild,
  signal: NodeJS.Signals,
): GrokProcessSignalOutcome {
  const pid = child.pid;
  if (pid === undefined) {
    return { pid, signal, delivered: false, status: null, resultSignal: null, errorCode: "ESRCH" };
  }
  if (process.platform === "win32") {
    try {
      const result = spawnSync("taskkill.exe", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return {
        pid,
        signal,
        delivered: result.status === 0 && result.error === undefined,
        status: result.status,
        resultSignal: result.signal,
        errorCode: errorCodeOf(result.error),
      };
    } catch (error) {
      return {
        pid,
        signal,
        delivered: false,
        status: null,
        resultSignal: null,
        errorCode: errorCodeOf(error) ?? "spawnError",
      };
    }
  }
  try {
    return {
      pid,
      signal,
      delivered: process.kill(-pid, signal),
      status: null,
      resultSignal: null,
      errorCode: null,
    };
  } catch (error) {
    const errorCode = errorCodeOf(error);
    if (errorCode === "ESRCH") {
      return { pid, signal, delivered: false, status: null, resultSignal: null, errorCode };
    }
    // macOS can reject a negative-PID signal with EPERM after the detached
    // group leader has exited; fall back to the child handle.
    try {
      return {
        pid,
        signal,
        delivered: child.kill?.(signal) ?? false,
        status: null,
        resultSignal: null,
        errorCode,
      };
    } catch (fallback) {
      return {
        pid,
        signal,
        delivered: false,
        status: null,
        resultSignal: null,
        errorCode: errorCodeOf(fallback) ?? errorCode,
      };
    }
  }
}

function shutdownError(
  child: GrokShutdownChild,
  signal: GrokProcessSignalOutcome,
): GrokTransportError {
  const detail = [
    `pid=${child.pid ?? "unknown"}`,
    `exitCode=${child.exitCode ?? "null"}`,
    `signalCode=${child.signalCode ?? "null"}`,
    `lastSignal=${signal.signal}`,
    `delivered=${signal.delivered}`,
    `taskkillStatus=${signal.status ?? "null"}`,
    `taskkillSignal=${signal.resultSignal ?? "null"}`,
    `errorCode=${signal.errorCode ?? "null"}`,
  ].join(", ");
  return new GrokTransportError(
    "unavailable",
    `Grok CLI process did not confirm shutdown (${detail})`,
    { diagnostic: detail },
  );
}

/** Escalates a live child and only resolves once its exit and stdio close are confirmed. */
export async function closeGrokProcess(
  child: GrokShutdownChild,
  timeoutMs: number,
  signalTree: (
    child: GrokShutdownChild,
    signal: NodeJS.Signals,
  ) => GrokProcessSignalOutcome = signalProcessTree,
): Promise<void> {
  if (await waitForExit(child, timeoutMs)) return;
  let outcome = signalTree(child, "SIGTERM");
  if (await waitForExit(child, timeoutMs)) return;
  outcome = signalTree(child, "SIGKILL");
  if (await waitForExit(child, timeoutMs)) return;
  throw shutdownError(child, outcome);
}

function grokNotificationMetadata(
  envelope: unknown,
  update: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(envelope) && !isRecord(update)) return undefined;
  return { ...(isRecord(update) ? update : {}), ...(isRecord(envelope) ? envelope : {}) };
}

function transportEvent(
  update: SessionUpdate,
  metadata?: Record<string, unknown>,
): GrokTransportEvent | null {
  const extension = update as unknown as Record<string, unknown>;
  if (extension.sessionUpdate === "goal_updated")
    return { type: "goal.changed", update: extension };
  if (extension.sessionUpdate === "goal_cleared") return { type: "goal.changed", update: null };
  if (extension.sessionUpdate === "response_completed") {
    return {
      type: "response.completed",
      ...(extension.usage !== undefined ? { usage: extension.usage } : {}),
      ...(typeof extension.message_id === "string" && extension.message_id
        ? { messageId: extension.message_id }
        : {}),
      ...(metadata ? { metadata } : {}),
    };
  }
  if (
    extension.sessionUpdate === "tool_call_delta_chunk" &&
    typeof extension.arguments_delta === "string"
  ) {
    return {
      type: "tool.input.delta",
      text: extension.arguments_delta,
      ...(metadata ? { metadata } : {}),
    };
  }
  if (
    extension.sessionUpdate === "turn_completed" &&
    typeof extension.prompt_id === "string" &&
    extension.prompt_id.length > 0 &&
    typeof extension.stop_reason === "string"
  ) {
    return {
      type: "turn.completed",
      nativeTurnKey: extension.prompt_id,
      stopReason: extension.stop_reason,
      ...(extension.usage !== undefined ? { usage: extension.usage } : {}),
      ...(metadata ? { metadata } : {}),
    };
  }
  if (extension.sessionUpdate === "current_mode_update") {
    const modeId =
      typeof extension.currentModeId === "string"
        ? extension.currentModeId
        : typeof extension.current_mode_id === "string"
          ? extension.current_mode_id
          : "";
    if (!modeId) return null;
    return { type: "session.mode", modeId, ...(metadata ? { metadata } : {}) };
  }
  if (extension.sessionUpdate === "rewind_marker") {
    const targetPromptIndex =
      typeof extension.targetPromptIndex === "number"
        ? extension.targetPromptIndex
        : typeof extension.target_prompt_index === "number"
          ? extension.target_prompt_index
          : null;
    if (
      targetPromptIndex === null ||
      !Number.isInteger(targetPromptIndex) ||
      targetPromptIndex < 0
    ) {
      return null;
    }
    return { type: "rewind.marker", targetPromptIndex, ...(metadata ? { metadata } : {}) };
  }
  const compaction = grokCompactionEventFromUpdate(extension);
  if (compaction) return compaction;
  const background = grokBackgroundEventFromUpdate(extension);
  if (background) return { ...background, ...(metadata ? { metadata } : {}) };
  const subagent = grokSubagentEventFromUpdate(extension);
  if (subagent) return subagent;
  const resolvedToolCallId = grokElicitationResolvedToolCallId(extension);
  if (resolvedToolCallId) {
    return {
      type: "interaction.resolved",
      toolCallId: resolvedToolCallId,
      ...(metadata ? { metadata } : {}),
    };
  }
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk":
      if (update.content.type !== "text" || update.content.text.length === 0) return null;
      return {
        type:
          update.sessionUpdate === "user_message_chunk"
            ? "user.text"
            : update.sessionUpdate === "agent_message_chunk"
              ? "agent.text"
              : "agent.thought",
        text: update.content.text,
        ...(update.messageId ? { messageId: update.messageId } : {}),
      };
    case "tool_call": {
      const name = acpToolName(update, metadata);
      return {
        type: "tool.call",
        callId: update.toolCallId,
        title: update.title,
        ...(name ? { name } : {}),
        ...(update.kind ? { kind: update.kind } : {}),
        ...(update.status ? { status: update.status } : {}),
        ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
        ...(update.content ? { content: update.content } : {}),
      };
    }
    case "tool_call_update": {
      const name = acpToolName(update, metadata);
      return {
        type: "tool.update",
        callId: update.toolCallId,
        ...(update.title !== undefined ? { title: update.title } : {}),
        ...(name ? { name } : {}),
        ...(update.kind !== undefined ? { kind: update.kind } : {}),
        ...(update.status !== undefined ? { status: update.status } : {}),
        ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
        ...(update.content !== undefined ? { content: update.content } : {}),
      };
    }
    case "usage_update":
      return { type: "usage", update, ...(metadata ? { metadata } : {}) };
    default:
      return metadata && typeof metadata.totalTokens === "number"
        ? { type: "usage", update, metadata }
        : null;
  }
}

export function grokHomeDir(options: Pick<GrokAcpTransportOptions, "environment">): string {
  const environment = { ...process.env, ...options.environment };
  const home = environment.HOME ?? environment.USERPROFILE ?? os.homedir();
  return environment.GROK_HOME ?? path.join(home, ".grok");
}

export function grokNativeSessionDirectory(
  options: Pick<GrokAcpTransportOptions, "cwd" | "environment">,
  sessionId: string,
): string {
  return path.join(
    grokHomeDir(options),
    "sessions",
    encodeURIComponent(path.resolve(options.cwd)),
    sessionId,
  );
}

function nativeSessionFile(
  options: GrokAcpTransportOptions,
  sessionId: string,
  fileName: string,
): string {
  return path.join(grokNativeSessionDirectory(options, sessionId), fileName);
}

function nativeHistoryPath(options: GrokAcpTransportOptions, sessionId: string): string {
  return nativeSessionFile(options, sessionId, "updates.jsonl");
}

async function readNativeSignals(
  options: GrokAcpTransportOptions,
  sessionId: string,
): Promise<unknown | undefined> {
  try {
    return JSON.parse(
      await readFile(nativeSessionFile(options, sessionId, "signals.json"), "utf8"),
    );
  } catch {
    return undefined;
  }
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

export async function locateGrokNativeSession(
  options: Pick<GrokAcpTransportOptions, "environment">,
  sessionId: string,
): Promise<GrokNativeSessionLocation | null> {
  if (sessionId.length === 0) return null;
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await readdir(path.join(grokHomeDir(options), "sessions"), { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw new GrokTransportError("unavailable", "Grok Native Session directory could not be read", {
      cause: error,
    });
  }
  const matches: GrokNativeSessionLocation[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let summaryRaw: string;
    try {
      summaryRaw = await readFile(
        path.join(grokHomeDir(options), "sessions", entry.name, sessionId, "summary.json"),
        "utf8",
      );
    } catch (error) {
      if (isMissingFile(error) || (isRecord(error) && error.code === "ENOTDIR")) continue;
      throw new GrokTransportError(
        "unavailable",
        "Grok Native Session metadata could not be read",
        {
          cause: error,
        },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(summaryRaw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const info = parsed.info;
    const cwd =
      isRecord(info) && typeof info.cwd === "string" && info.cwd.length > 0
        ? path.resolve(info.cwd)
        : path.resolve(decodeURIComponent(entry.name));
    const sourceWorkspaceDir =
      typeof parsed.source_workspace_dir === "string" && parsed.source_workspace_dir.length > 0
        ? path.resolve(parsed.source_workspace_dir)
        : undefined;
    matches.push({
      cwd,
      ...(sourceWorkspaceDir ? { sourceWorkspaceDir } : {}),
    });
  }
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export async function readGrokNativeHistory(
  options: GrokAcpTransportOptions,
  sessionId: string,
): Promise<GrokTransportEvent[]> {
  try {
    return parseNativeHistory(
      await readFile(
        nativeHistoryPath({ ...options, cwd: path.resolve(options.cwd) }, sessionId),
        "utf8",
      ),
      sessionId,
    );
  } catch (error) {
    if (isMissingFile(error)) return [];
    if (error instanceof GrokTransportError) throw error;
    throw new GrokTransportError("unavailable", "Grok Native history could not be read", {
      cause: error,
    });
  }
}

function parseNativeHistory(contents: string, sessionId: string): GrokTransportEvent[] {
  const events: GrokTransportEvent[] = [];
  for (const line of contents.split("\n")) {
    if (line.length === 0) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new GrokTransportError("protocolError", "Grok Native history contains invalid JSON");
    }
    if (!isRecord(record) || !isRecord(record.params)) continue;
    const params = record.params;
    if (params.sessionId !== sessionId || !isRecord(params.update)) continue;
    let metadata = grokNotificationMetadata(params._meta, params.update._meta);
    if (typeof record.timestamp === "number" && Number.isFinite(record.timestamp))
      metadata = { nativeTimestampMs: record.timestamp * 1000, ...metadata };
    const event = transportEvent(params.update as SessionUpdate, metadata);
    if (event) events.push(metadata ? { ...event, metadata } : event);
  }
  return events;
}

export class GrokAcpTransport {
  readonly #options: Required<
    Pick<GrokAcpTransportOptions, "commandTimeoutMs" | "closeTimeoutMs">
  > &
    GrokAcpTransportOptions;
  #activeCompact: ActiveCompact | null = null;
  #activePrompt: ActivePrompt | null = null;
  #background: ActivePrompt | null = null;
  #goalPrompts = 0;
  #child: ChildProcessWithoutNullStreams | null = null;
  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | null = null;
  #permissionConfirmation: GrokPermissionConfirmation | null = null;
  #connection: ClientSideConnection | null = null;
  #initialize: InitializeResponse | null = null;
  #replay: GrokTransportEvent[] | null = null;
  #sessionId: string | null = null;
  #availableCommands: GrokAvailableCommand[] | null = null;
  #startupModelId: string | undefined;
  #stderrTail = "";

  constructor(options: GrokAcpTransportOptions) {
    this.#options = {
      commandTimeoutMs: 30_000,
      closeTimeoutMs: 2_000,
      ...options,
    };
  }

  get sessionId(): string {
    if (!this.#sessionId) throw new Error("Grok ACP Session is not open");
    return this.#sessionId;
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  async inspect(): Promise<InitializeResponse> {
    if (this.#sessionId) throw new Error("Grok ACP inspection cannot reuse an open Session");
    try {
      const initialize = await this.#ensureInitialized();
      const connection = this.#connection;
      if (!connection) throw new GrokTransportError("unavailable", "Grok ACP is unavailable");
      if (initialize.agentCapabilities?.sessionCapabilities?.list) {
        await withTimeout(
          connection.listSessions({ cwd: this.#options.cwd }),
          this.#options.commandTimeoutMs,
          "Grok Session inspection",
        );
      }
      // initialize can contain the fallback catalog from before authentication recovered.
      // Read the native catalog again after the startup round trips have completed.
      try {
        const response = await withTimeout(
          connection.request("_x.ai/models/list", {}),
          this.#options.commandTimeoutMs,
          "Grok Model inspection",
        );
        const modelState = isRecord(response) ? response.result : undefined;
        if (!parseGrokModelState(modelState))
          throw new GrokTransportError("protocolError", "Grok returned an invalid Model catalog");
        return { ...initialize, _meta: { ...initialize._meta, modelState } };
      } catch (error) {
        if (isGrokMethodNotFound(error)) return initialize;
        throw error;
      }
    } catch (error) {
      const classified = classifyStartupError(error);
      await this.close().catch(() => undefined);
      throw classified;
    }
  }

  async getHistory(): Promise<GrokTransportEvent[]> {
    return this.readHistory(this.sessionId);
  }

  /** Native cumulative usage since this process attached, not persisted Session totals. */
  async getUsage(): Promise<unknown> {
    if (!this.#connection) throw new GrokTransportError("unavailable", "Grok ACP is unavailable");
    const result = await withTimeout(
      this.#connection.request("_x.ai/session/usage", { sessionId: this.sessionId }),
      this.#options.commandTimeoutMs,
      "Grok Session usage",
    );
    return isRecord(result) ? result.usage : undefined;
  }

  async readHistory(sessionId: string, cwd = this.#options.cwd): Promise<GrokTransportEvent[]> {
    return readGrokNativeHistory({ ...this.#options, cwd }, sessionId);
  }

  async locateSession(sessionId: string): Promise<GrokNativeSessionLocation | null> {
    return locateGrokNativeSession(this.#options, sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.#ensureInitialized();
    if (!this.#connection) throw new GrokTransportError("unavailable", "Grok ACP is unavailable");
    await withTimeout(
      this.#connection.request(GROK_SESSION_DELETE_METHOD, {
        sessionId,
        cwd: this.#options.cwd,
      }),
      this.#options.commandTimeoutMs,
      "Grok Session delete",
    );
  }

  async open(input: GrokOpenInput): Promise<GrokOpenResult> {
    if (this.#sessionId || this.#closed)
      throw new Error("Grok ACP Transport cannot be opened twice");
    try {
      if (input.kind === "create") this.#startupModelId = input.modelId;
      const initialize = await this.#ensureInitialized();
      const connection = this.#connection;
      if (!connection) throw new GrokTransportError("unavailable", "Grok ACP is unavailable");
      this.#replay =
        input.kind === "resume" || input.kind === "fork" || input.kind === "rewind" ? [] : null;
      let session: NewSessionResponse | LoadSessionResponse;
      let sessionId: string;
      if (input.kind === "create") {
        const permissionMode = grokOpenPermissionPolicy(input.permissionModeId, "create");
        const created = await withTimeout(
          connection.newSession({
            cwd: this.#options.cwd,
            mcpServers: [],
            _meta: grokCodexhostSessionMeta(permissionMode),
          }),
          this.#options.commandTimeoutMs,
          "Grok Session creation",
        );
        session = created;
        sessionId = created.sessionId;
      } else if (input.kind === "fork") {
        const forked = await this.#forkSession({
          sourceSessionId: input.sourceSessionId,
          sourceCwd: input.sourceCwd,
          newCwd: this.#options.cwd,
          targetPromptIndex: input.targetPromptIndex,
          ...(input.sessionKind ? { sessionKind: input.sessionKind } : {}),
          ...(input.sourceWorkspaceDir ? { sourceWorkspaceDir: input.sourceWorkspaceDir } : {}),
        });
        try {
          session = await withTimeout(
            connection.loadSession({
              cwd: this.#options.cwd,
              mcpServers: [],
              sessionId: forked.newSessionId,
              _meta: grokCodexhostSessionMeta(),
            }),
            this.#options.commandTimeoutMs,
            "Grok Session load",
          );
        } catch (error) {
          throw new GrokTransportError(
            "unavailable",
            `Grok Fork succeeded as ${forked.newSessionId} but session/load failed`,
            { cause: error },
          );
        }
        sessionId = forked.newSessionId;
      } else {
        const permissionMode =
          input.kind === "resume"
            ? grokOpenPermissionPolicy(input.permissionModeId, "resume")
            : undefined;
        session = await withTimeout(
          connection.loadSession({
            cwd: this.#options.cwd,
            mcpServers: [],
            sessionId: input.sessionId,
            _meta: grokCodexhostSessionMeta(permissionMode),
          }),
          this.#options.commandTimeoutMs,
          "Grok Session load",
        );
        sessionId = input.sessionId;
        if (input.kind === "rewind") {
          await this.#rewindSession({
            sessionId,
            targetPromptIndex: input.targetPromptIndex,
            force: true,
            mode: "conversation_only",
          });
        }
      }
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new GrokTransportError("protocolError", "Grok ACP returned no Session identity");
      }
      this.#sessionId = sessionId;
      const replay = this.#replay ?? [];
      this.#replay = null;
      const signals =
        input.kind === "resume" || input.kind === "fork" || input.kind === "rewind"
          ? await readNativeSignals(this.#options, sessionId)
          : undefined;
      return {
        initialize,
        session,
        sessionId,
        replay,
        ...(signals !== undefined ? { signals } : {}),
      };
    } catch (error) {
      const classified = classifyStartupError(error);
      await this.close().catch(() => undefined);
      throw classified;
    }
  }

  async questionActivity(toolCallId: string): Promise<QuestionAutoResolution | null> {
    if (
      !this.#connection ||
      !this.#sessionId ||
      (!this.#activePrompt && !this.#background) ||
      this.#closed ||
      this.#closing
    )
      return null;
    try {
      const raw = await withTimeout(
        this.#connection.request(GROK_QUESTION_ACTIVITY_METHOD, {
          sessionId: this.#sessionId,
          toolCallId,
        }),
        3000,
        "Grok question activity",
      );
      if (!isRecord(raw) || !("timeout" in raw))
        throw new GrokTransportError("protocolError", "Invalid Grok activity acknowledgement");
      return raw.timeout === null ? null : questionAutoResolutionSchema.parse(raw.timeout);
    } catch (error) {
      if (isGrokMethodNotFound(error)) return null;
      throw error;
    }
  }

  async #rewindSession(params: GrokRewindParams): Promise<void> {
    if (!this.#connection) throw new GrokTransportError("unavailable", "Grok ACP is unavailable");
    try {
      const before = await this.readHistory(params.sessionId);
      const markerCount = before.filter((event) => event.type === "rewind.marker").length;
      const raw = await withTimeout(
        this.#connection.request(GROK_REWIND_EXECUTE_METHOD, params),
        this.#options.commandTimeoutMs,
        "Grok Session rewind",
      );
      const parsed = parseGrokRewindResponse(raw);
      if (!parsed) {
        throw new GrokTransportError("protocolError", "Grok Rewind returned an invalid result");
      }
      if (!parsed.success) {
        throw new GrokTransportError(
          "unavailable",
          parsed.error && parsed.error.length > 0
            ? `Grok Native Rewind failed: ${parsed.error}`
            : "Grok Native Rewind did not truncate history",
        );
      }
      if (
        parsed.targetPromptIndex !== params.targetPromptIndex ||
        (parsed.mode !== undefined && parsed.mode !== params.mode)
      ) {
        throw new GrokTransportError(
          "protocolError",
          "Grok Rewind did not confirm the requested conversation boundary",
        );
      }
      const deadline = Date.now() + 3_000;
      for (;;) {
        const markers = (await this.readHistory(params.sessionId)).filter(
          (event) => event.type === "rewind.marker",
        );
        if (
          markers.length > markerCount &&
          markers.at(-1)?.targetPromptIndex === params.targetPromptIndex
        )
          break;
        if (this.#closing || this.#closed || Date.now() >= deadline) {
          throw new GrokTransportError(
            "protocolError",
            "Grok Rewind marker is not available in Native history",
          );
        }
        await delay(25);
      }
    } catch (error) {
      if (error instanceof GrokTransportError) throw error;
      if (error instanceof RequestError && error.code === -32601) {
        throw new GrokTransportError(
          "protocolError",
          `Grok ACP Method Not Found: ${GROK_REWIND_EXECUTE_METHOD}`,
          { cause: error },
        );
      }
      throw new GrokTransportError("unavailable", "Grok Native Rewind failed", { cause: error });
    }
  }

  async #forkSession(params: GrokForkParams): Promise<{ newSessionId: string }> {
    if (!this.#connection) throw new GrokTransportError("unavailable", "Grok ACP is unavailable");
    try {
      const raw = await withTimeout(
        this.#connection.request(GROK_SESSION_FORK_METHOD, params),
        this.#options.commandTimeoutMs,
        "Grok Session fork",
      );
      const parsed = parseGrokForkResponse(raw);
      if (!parsed) {
        throw new GrokTransportError("protocolError", "Grok Fork returned no Session identity");
      }
      if (parsed.newSessionId === params.sourceSessionId) {
        throw new GrokTransportError(
          "protocolError",
          "Grok Fork returned the source Session identity",
        );
      }
      return parsed;
    } catch (error) {
      if (error instanceof GrokTransportError) throw error;
      if (error instanceof RequestError && error.code === -32601) {
        throw new GrokTransportError(
          "protocolError",
          `Grok ACP Method Not Found: ${GROK_SESSION_FORK_METHOD}`,
          { cause: error },
        );
      }
      throw new GrokTransportError("unavailable", "Grok Native Fork failed", { cause: error });
    }
  }

  async #ensureInitialized(): Promise<InitializeResponse> {
    if (this.#initialize) return this.#initialize;
    if (this.#child || this.#closed) throw new Error("Grok ACP Transport cannot be started twice");
    const executable = resolveGrokExecutable({
      ...(this.#options.command ? { command: this.#options.command } : {}),
      environment: this.#options.environment ?? process.env,
    });
    const invocation = grokInvocation(executable, process.platform, this.#startupModelId);
    const child = spawn(invocation.command, invocation.arguments, {
      cwd: this.#options.cwd,
      env: {
        ...process.env,
        ...this.#options.environment,
        RUST_LOG: grokPermissionLogFilter(
          this.#options.environment?.RUST_LOG ?? process.env.RUST_LOG,
        ),
      },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    this.#child = child;
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderrTail = sanitizeDiagnosticTail(`${this.#stderrTail}${chunk.toString()}`);
      this.#permissionConfirmation?.accept(chunk.toString());
    });
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      }),
      this.#options.commandTimeoutMs,
      "Grok CLI startup",
    );
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const connection = new ClientSideConnection(
      () =>
        ({
          sessionUpdate: (params) => this.#handleUpdate(params),
          requestPermission: (params) => this.#handlePermission(params),
          extMethod: (method, params) => this.#handleExtMethod(method, params),
          extNotification: (method, params) => this.#handleExtensionNotification(method, params),
        }) satisfies Client,
      stream,
    );
    this.#connection = connection;
    child.once("error", (error) =>
      this.#fault(new GrokTransportError("processExited", error.message)),
    );
    child.once("exit", (code, signal) => {
      if (!this.#closing && !this.#closed) {
        this.#fault(
          new GrokTransportError(
            "processExited",
            `Grok ACP exited (code=${code}, signal=${signal})`,
          ),
        );
      }
    });
    const initialize = await withTimeout(
      connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "codexhost", version: "0.1.6" },
      }),
      this.#options.commandTimeoutMs,
      "Grok ACP initialize",
    );
    if (initialize.protocolVersion !== PROTOCOL_VERSION) {
      throw new GrokTransportError(
        "protocolError",
        `Grok ACP negotiated unsupported protocol version ${initialize.protocolVersion}`,
      );
    }
    this.#initialize = initialize;
    return initialize;
  }

  observeBackground(observer: ActivePrompt): void {
    this.#background = observer;
  }

  async goalControl(text: string): Promise<PromptResponse> {
    if (!this.#connection || !this.#sessionId || this.#closed || this.#closing)
      throw new GrokTransportError("unavailable", "Grok goal Session is unavailable");
    if (this.#goalPrompts > 0 && ["/goal pause", "/goal clear"].includes(text)) {
      await this.#connection.cancel({ sessionId: this.#sessionId });
    }
    this.#goalPrompts++;
    try {
      return await this.#connection.prompt({
        sessionId: this.#sessionId,
        prompt: [{ type: "text", text }],
      });
    } finally {
      this.#goalPrompts--;
    }
  }

  async runTurn(
    text: string,
    onEvent: ActivePrompt["onEvent"],
    onPermission: ActivePrompt["onPermission"],
    onElicitation: ActivePrompt["onElicitation"],
    onQuestion: ActivePrompt["onQuestion"] = async () => ({ outcome: "cancelled" }),
    onPlanApproval: ActivePrompt["onPlanApproval"] = async () => ({ outcome: "cancelled" }),
  ): Promise<PromptResponse> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId || this.#closed || this.#closing) {
      throw new GrokTransportError("unavailable", "Grok ACP Session is unavailable");
    }
    if (this.#activePrompt) throw new Error("Grok ACP Session already has an active Prompt");
    if (this.#permissionConfirmation)
      throw new GrokTransportError("unavailable", "Grok ACP Session has an active operation");
    const active = { onEvent, onPermission, onElicitation, onQuestion, onPlanApproval };
    this.#activePrompt = active;
    try {
      const historyStart = (await this.getHistory()).length;
      const response = await connection.prompt({
        sessionId: this.#sessionId,
        prompt: [{ type: "text", text }],
      });
      // Prompt replies can precede the persistence actor's durable TurnCompleted append.
      const promptId = response._meta?.promptId;
      if (
        response.stopReason === "end_turn" &&
        typeof promptId === "string" &&
        promptId.length > 0
      ) {
        const deadline = Date.now() + 3_000;
        for (;;) {
          const history = await this.getHistory();
          if (
            history
              .slice(historyStart)
              .some((event) => event.type === "turn.completed" && event.nativeTurnKey === promptId)
          )
            break;
          if (this.#closing || this.#closed || Date.now() >= deadline) {
            throw new GrokTransportError(
              "protocolError",
              "Grok completed Prompt is not available in Native history",
            );
          }
          await delay(25);
        }
      }
      return response;
    } finally {
      // The SDK can resolve prompt before dispatching notifications from the same read.
      await yieldToEventLoop();
      if (this.#activePrompt === active) this.#activePrompt = null;
    }
  }

  async compact(
    userContext: string | undefined,
    onEvent: (event: GrokTransportEvent) => void,
  ): Promise<GrokCompactResult> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId || this.#closed || this.#closing) {
      throw new GrokTransportError("unavailable", "Grok ACP Session is unavailable");
    }
    if (this.#activePrompt || this.#activeCompact || this.#permissionConfirmation) {
      throw new GrokTransportError(
        "unavailable",
        "Grok ACP Session already has an active operation",
      );
    }
    const active: ActiveCompact = { onEvent, cancellationRequested: false };
    this.#activeCompact = active;
    try {
      const params = {
        sessionId: this.#sessionId,
        ...(userContext !== undefined ? { userContext } : {}),
      };
      let raw: unknown;
      try {
        raw = await connection.request<unknown, unknown>(GROK_COMPACT_CONVERSATION_METHOD, params);
      } catch (error) {
        if (!isGrokMethodNotFound(error)) throw error;
        raw = await connection.request<unknown, unknown>(
          GROK_COMPACT_CONVERSATION_FALLBACK_METHOD,
          params,
        );
      }
      await yieldToEventLoop();
      return parseGrokCompactResult(raw, active.cancellationRequested);
    } catch (error) {
      if (error instanceof GrokTransportError) throw error;
      throw new GrokTransportError("unavailable", "Grok Native Compact failed", { cause: error });
    } finally {
      if (this.#activeCompact === active) this.#activeCompact = null;
    }
  }
  async interject(text: string, interjectionId?: string): Promise<{ status: "queued" }> {
    const connection = this.#connection;
    const sessionId = this.#sessionId;
    if (!connection || !sessionId || this.#closed || this.#closing) {
      throw new GrokTransportError("unavailable", "Grok ACP Session is unavailable");
    }
    if (!this.#activePrompt) {
      const deadline = Date.now() + 2_000;
      while (!this.#activePrompt && Date.now() < deadline) await delay(25);
    }
    if (!this.#activePrompt) throw new GrokSteerMissedTurnError();
    const params = {
      sessionId,
      text,
      ...(interjectionId ? { interjectionId } : {}),
    };
    let raw: unknown;
    try {
      raw = await connection.request<unknown, unknown>(GROK_INTERJECT_METHOD, params);
    } catch (error) {
      if (!isGrokMethodNotFound(error)) {
        throw new GrokTransportError("unavailable", "Grok Native Interject failed", {
          cause: error,
        });
      }
      try {
        raw = await connection.request<unknown, unknown>(GROK_INTERJECT_FALLBACK_METHOD, params);
      } catch (fallback) {
        if (isGrokMethodNotFound(fallback)) {
          throw new GrokTransportError(
            "protocolError",
            `Grok ACP Method Not Found: ${GROK_INTERJECT_METHOD}`,
            { cause: fallback },
          );
        }
        throw new GrokTransportError("unavailable", "Grok Native Interject failed", {
          cause: fallback,
        });
      }
    }
    const parsed = parseGrokInterjectResult(raw);
    if (!parsed) throw new GrokSteerMissedTurnError();
    return parsed;
  }

  async setModel(
    modelId: string,
    reasoningEffort?: string,
    contextWindowTokens?: number,
  ): Promise<void> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId) throw new Error("Grok ACP Session is unavailable");
    if (this.#permissionConfirmation)
      throw new GrokTransportError("unavailable", "Grok ACP Session has an active operation");
    const response = await connection.request<unknown, Record<string, unknown>>(
      "session/set_model",
      {
        sessionId: this.#sessionId,
        modelId,
        ...(reasoningEffort || contextWindowTokens !== undefined
          ? {
              _meta: {
                ...(reasoningEffort ? { reasoningEffort } : {}),
                ...(contextWindowTokens !== undefined
                  ? { contextWindow: contextWindowTokens }
                  : {}),
              },
            }
          : {}),
      },
    );
    if (!isRecord(response) || !isRecord(response._meta)) {
      throw new GrokTransportError("protocolError", "Grok rejected Model configuration");
    }
    const selected = isRecord(response._meta.model)
      ? response._meta.model.Ok
      : isRecord(response._meta.modelState)
        ? response._meta.modelState.currentModelId
        : undefined;
    if (typeof selected !== "string" || selected.trim().length === 0) {
      throw new GrokTransportError("protocolError", "Grok rejected Model configuration");
    }
  }

  cancel(): Promise<void> {
    const connection = this.#connection;
    if (
      !connection ||
      !this.#sessionId ||
      (!this.#activePrompt && !this.#activeCompact && !this.#background && !this.#goalPrompts)
    ) {
      return Promise.reject(new Error("Grok ACP Session has no cancellable operation"));
    }
    if (this.#activeCompact) this.#activeCompact.cancellationRequested = true;
    return connection.cancel({ sessionId: this.#sessionId });
  }

  async setPermissionMode(permissionModeId: HarnessPermissionModeId): Promise<void> {
    const mode = decodeGrokPermissionModeId(permissionModeId);
    const connection = this.#connection;
    const sessionId = this.#sessionId;
    if (!connection || !sessionId || this.#closed || this.#closing) {
      throw new GrokTransportError("unavailable", "Grok ACP Session is unavailable");
    }
    if (this.#activePrompt || this.#activeCompact || this.#permissionConfirmation) {
      throw new GrokTransportError("unavailable", "Grok ACP Session has an active operation");
    }
    try {
      const outcome = await this.#confirmPermissionMode(mode, sessionId);
      if (outcome === "unchanged" && mode !== "ask") {
        // Unified Grok also reports Unchanged when policy refuses a more permissive mode.
        await this.#confirmPermissionMode("ask", sessionId);
        if ((await this.#confirmPermissionMode(mode, sessionId)) !== "applied")
          throw new Error("Grok did not apply the requested Permission Mode");
      }
      if (this.#closed || this.#closing)
        throw new Error("Grok Session closed during configuration");
    } catch (cause) {
      const error = new GrokTransportError(
        "protocolError",
        "Grok Permission Mode could not be confirmed; reopen the Session to continue",
        { cause },
      );
      this.#fault(error);
      await this.close();
      throw error;
    } finally {
      this.#permissionConfirmation = null;
    }
  }

  async setSessionMode(modeId: GrokSessionMode): Promise<void> {
    const connection = this.#connection;
    const sessionId = this.#sessionId;
    if (!connection || !sessionId || this.#closed || this.#closing) {
      throw new GrokTransportError("unavailable", "Grok ACP Session is unavailable");
    }
    if (this.#activePrompt || this.#activeCompact || this.#permissionConfirmation) {
      throw new GrokTransportError("unavailable", "Grok ACP Session has an active operation");
    }
    await withTimeout(
      connection.request("session/set_mode", { sessionId, modeId }),
      this.#options.commandTimeoutMs,
      "Grok Session Mode",
    );
  }

  async #confirmPermissionMode(
    mode: ReturnType<typeof decodeGrokPermissionModeId>,
    sessionId: string,
  ): Promise<"applied" | "unchanged"> {
    const connection = this.#connection!;
    const confirmation = new GrokPermissionConfirmation(mode, sessionId);
    this.#permissionConfirmation = confirmation;
    const [outcome] = await withTimeout(
      Promise.all([
        confirmation.completed,
        (async () => {
          const flags = grokPermissionModeSessionMeta(mode);
          await connection.notify(GROK_PERMISSION_MODE_METHOD, {
            sessionId,
            yolo_mode: flags.yoloMode,
            auto_mode: flags.autoMode,
            permission_mode: mode,
          });
          const response = await connection.request("_x.ai/session/info", { sessionId });
          if (
            !isRecord(response) ||
            !isRecord(response.result) ||
            response.result.sessionId !== sessionId
          ) {
            throw new Error("Grok did not confirm the target Session");
          }
        })(),
      ]),
      this.#options.commandTimeoutMs,
      "Grok Permission Mode confirmation",
    );
    if (this.#closed || this.#closing) throw new Error("Grok Session closed during configuration");
    return outcome;
  }

  close(): Promise<void> {
    return (this.#closePromise ??= this.#close());
  }

  async #close(): Promise<void> {
    if (this.#closed) return;
    this.#closing = true;
    this.#permissionConfirmation?.reject(new Error("Grok Session closed during configuration"));
    const child = this.#child;
    const connection = this.#connection;
    if (
      connection &&
      this.#sessionId &&
      this.#initialize?.agentCapabilities?.sessionCapabilities?.close
    ) {
      await withTimeout(
        connection.closeSession({ sessionId: this.#sessionId }),
        this.#options.closeTimeoutMs,
        "Grok Session close",
      ).catch(() => undefined);
    }
    if (child?.stdin.writable) child.stdin.end();
    if (child) await closeGrokProcess(child, this.#options.closeTimeoutMs);
    this.#closed = true;
    this.#closing = false;
    this.#activePrompt = null;
    this.#activeCompact = null;
  }

  /** Latest ACP `available_commands_update` of the open Session, if any. */
  get availableCommands(): readonly GrokAvailableCommand[] | null {
    return this.#availableCommands;
  }

  #handleUpdate(notification: SessionNotification): void {
    if (this.#sessionId && notification.sessionId !== this.#sessionId) return;
    const update = notification.update as { sessionUpdate?: unknown; availableCommands?: unknown };
    if (update.sessionUpdate === "available_commands_update") {
      // Command catalog state, not Turn or replay content.
      this.#availableCommands = parseGrokAvailableCommands(update.availableCommands);
      return;
    }
    const metadata = grokNotificationMetadata(
      notification._meta,
      (notification.update as unknown as Record<string, unknown>)._meta,
    );
    const event = transportEvent(notification.update, metadata);
    if (!event) return;
    const enriched = metadata ? { ...event, metadata } : event;
    if (this.#replay) this.#replay.push(enriched);
    else if (this.#activePrompt) this.#activePrompt.onEvent(enriched);
    else if (this.#activeCompact) this.#activeCompact.onEvent(enriched);
    else this.#background?.onEvent(enriched);
    if (event.type === "goal.changed" && (this.#activePrompt || this.#activeCompact))
      this.#background?.onEvent(enriched);
  }

  #handleExtensionNotification(method: string, params: Record<string, unknown>): void {
    if (
      !isGrokExtensionSessionUpdateMethod(method) &&
      !isGrokBackgroundNotificationMethod(method)
    ) {
      return;
    }
    if (typeof params.sessionId !== "string" || !isRecord(params.update)) return;
    this.#handleUpdate(params as SessionNotification);
  }

  async killTask(
    taskId: string,
    source: "clientUi" | "teardown" = "clientUi",
  ): Promise<"killed" | "already_exited" | "not_found"> {
    const result = await this.#extResult(GROK_TASK_KILL_METHOD, {
      sessionId: this.sessionId,
      taskId,
      source,
    });
    if (
      !isRecord(result) ||
      result.taskId !== taskId ||
      !["killed", "already_exited", "not_found"].includes(String(result.outcome))
    )
      throw new GrokTransportError("protocolError", "Malformed Grok task kill response");
    return result.outcome as "killed" | "already_exited" | "not_found";
  }

  async listTasks(): Promise<unknown> {
    return this.#extResult(GROK_TASK_LIST_METHOD, { sessionId: this.sessionId });
  }

  async getSubagent(id: string): Promise<unknown> {
    return this.#extResult("x.ai/subagent/get", { subagentId: id, block: false });
  }

  async deleteScheduledTask(taskId: string): Promise<boolean> {
    const result = await this.#extResult(GROK_SCHEDULER_DELETE_METHOD, {
      sessionId: this.sessionId,
      taskId,
    });
    if (!isRecord(result) || result.taskId !== taskId || typeof result.deleted !== "boolean")
      throw new GrokTransportError("protocolError", "Malformed Grok scheduler delete response");
    return result.deleted;
  }

  async #extResult(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.#connection || !this.#sessionId || this.#closed || this.#closing) {
      throw new GrokTransportError("unavailable", "Grok ACP Session is unavailable");
    }
    let raw: unknown;
    try {
      raw = await withTimeout(
        this.#connection.request(method, params),
        this.#options.commandTimeoutMs,
        `Grok ${method}`,
      );
    } catch (error) {
      if (!isRecord(error) || error.code !== -32601) throw error;
      try {
        raw = await withTimeout(
          this.#connection.request(`_${method}`, params),
          this.#options.commandTimeoutMs,
          `Grok _${method}`,
        );
      } catch (fallback) {
        if (isRecord(fallback) && fallback.code === -32601)
          throw new GrokTransportError("unsupported", `Grok does not support ${method}`);
        throw fallback;
      }
    }
    if (isRecord(raw) && raw.error !== undefined && raw.error !== null) {
      const message =
        typeof raw.error === "string"
          ? raw.error
          : isRecord(raw.error) && typeof raw.error.message === "string"
            ? raw.error.message
            : `Grok ${method} failed`;
      throw new GrokTransportError("unavailable", message);
    }
    return isRecord(raw) && "result" in raw ? raw.result : raw;
  }

  #handlePermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const observer = this.#activePrompt ?? this.#background;
    if (params.sessionId !== this.#sessionId || !observer) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    return observer.onPermission({
      request: params,
      options: params.options,
    });
  }

  async #handleExtMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const activePrompt =
      !this.#closed && !this.#closing && this.#replay === null && this.#activeCompact === null
        ? (this.#activePrompt ?? this.#background)
        : null;
    if (method === GROK_ASK_USER_QUESTION_METHOD) {
      let request: GrokQuestionRequest;
      try {
        request = parseGrokQuestionRequest(params);
      } catch (error) {
        throw RequestError.invalidParams(
          undefined,
          error instanceof Error ? error.message : "Invalid Grok question",
        );
      }
      if (!activePrompt || request.sessionId !== this.#sessionId) return { outcome: "cancelled" };
      return { ...(await activePrompt.onQuestion(request)) };
    }
    if (isGrokExitPlanModeMethod(method)) {
      let request: GrokPlanApprovalRequest;
      try {
        request = parseGrokPlanApprovalRequest(params);
      } catch (error) {
        throw RequestError.invalidParams(
          undefined,
          error instanceof Error ? error.message : "Invalid Grok plan approval",
        );
      }
      if (!activePrompt || request.sessionId !== this.#sessionId) return { outcome: "cancelled" };
      return {
        ...((await activePrompt.onPlanApproval?.(request)) ?? { outcome: "cancelled" }),
      };
    }
    if (method !== GROK_MCP_ELICIT_METHOD) {
      throw RequestError.methodNotFound(method);
    }
    const parsed = parseGrokMcpElicitParams(params);
    if (parsed.status === "invalid") {
      throw RequestError.invalidParams(undefined, parsed.message);
    }
    if (parsed.status === "unsupported" || !activePrompt) {
      return { ...grokMcpElicitCancel() };
    }
    if (parsed.request.sessionId !== this.#sessionId) {
      return { ...grokMcpElicitCancel() };
    }
    return { ...(await activePrompt.onElicitation(parsed.request)) };
  }

  #fault(error: GrokTransportError): void {
    this.#permissionConfirmation?.reject(error);
    if (this.#closing || this.#closed) return;
    this.#options.onFault?.(error);
  }
}
