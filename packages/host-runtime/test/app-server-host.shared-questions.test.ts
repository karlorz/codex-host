import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostChoiceQuestion } from "@codexhost/harness-adapter";
import {
  THREAD_QUESTIONS_LIST_METHOD,
  THREAD_QUESTIONS_PENDING_METHOD,
  THREAD_QUESTIONS_UPDATED_METHOD,
  THREAD_QUESTION_RESPOND_METHOD,
  THREAD_QUESTION_RECORDS_LIST_METHOD,
  threadQuestionsResultSchema,
  threadQuestionRecordsResultSchema,
  type JsonObject,
} from "@codexhost/shared-contracts";
import {
  createFixture,
  method,
  requestId,
  startPiThread,
  startPiTurn,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

const choice: HostChoiceQuestion = {
  id: "platform",
  type: "choice",
  prompt: "Platforms?",
  multiple: true,
  allowOther: false,
  optional: false,
  options: [
    { value: "mac", label: "macOS" },
    { value: "win", label: "Windows" },
  ],
};
const fixtures: ReturnType<typeof createFixture>[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await stopFixture(fixture);
});
async function setup(options: { expiresInMs?: number } = {}) {
  const fixture = createFixture();
  fixtures.push(fixture);
  const threadId = await startPiThread(fixture);
  const turnId = await startPiTurn(fixture, threadId);
  const session = fixture.adapter.sessions[0];
  if (!session) throw new Error("Expected fake Session");
  let id = 100;
  const rpc = async (method: string, params: JsonObject) => {
    const request = id++;
    writeRequest(fixture.desktopInput, { id: request, method, params });
    return fixture.collector.waitFor((message) => requestId(message, request));
  };
  const interactionId = session.askQuestion(
    choice,
    options.expiresInMs === undefined
      ? {}
      : {
          expiresAt: new Date(Date.now() + options.expiresInMs).toISOString(),
        },
  );
  const list = async () =>
    threadQuestionsResultSchema.parse(
      (await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId })).result,
    ).questions;
  await vi.waitFor(async () => expect(await list()).toHaveLength(1));
  const respond = (overrides: JsonObject = {}) =>
    rpc(THREAD_QUESTION_RESPOND_METHOD, {
      threadId,
      turnId,
      interactionId,
      answers: { platform: ["mac", "win"] },
      ...overrides,
    });
  return { fixture, session, threadId, turnId, interactionId, rpc, list, respond };
}

describe("shared multi-select Questions", () => {
  it("returns Host values, notifies Desktop, and rejects replay", async () => {
    const { fixture, session, list, respond, rpc, threadId } = await setup();
    expect(fixture.collector.messages.some((m) => method(m, "item/tool/requestUserInput"))).toBe(
      false,
    );
    expect((await list())[0]?.questions[0]).toEqual(choice);
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId: "other-visible-thread" });
    expect(fixture.collector.messages.some((m) => method(m, "item/tool/requestUserInput"))).toBe(
      true,
    );
    // A guessed legacy native response ID cannot consume a shared card.
    writeRequest(fixture.desktopInput, { id: -1, result: { answers: {} } });
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId });
    expect(session.interactionResponses).toHaveLength(0);
    expect(await respond()).toMatchObject({ result: { accepted: true } });
    expect(fixture.collector.messages.some((m) => method(m, "serverRequest/resolved"))).toBe(true);
    expect(session.interactionResponses).toMatchObject([
      { response: { answers: { platform: ["mac", "win"] }, cancelled: false } },
    ]);
    expect(await list()).toEqual([]);
    expect(await respond()).toHaveProperty("error");
    expect(session.interactionResponses).toHaveLength(1);
  });

  it("sends requestUserInput once after the viewer leaves the asking Thread", async () => {
    const { fixture, rpc, threadId, list } = await setup();
    const notified = () =>
      fixture.collector.messages.filter((m) => method(m, "item/tool/requestUserInput"));
    expect(notified()).toHaveLength(0);
    expect(await list()).toHaveLength(1);
    expect(notified()).toHaveLength(0);
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId, unobserved: true });
    expect(notified()).toHaveLength(1);
    const firstId = notified()[0]?.id;
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId: "other-visible-thread" });
    expect(notified()).toHaveLength(1);
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId });
    expect(notified()).toHaveLength(1);
    expect(
      fixture.collector.messages.filter((message) => method(message, "serverRequest/resolved")),
    ).toEqual([
      expect.objectContaining({
        method: "serverRequest/resolved",
        params: expect.objectContaining({ threadId, requestId: firstId }),
      }),
    ]);
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId, unobserved: true });
    expect(notified()).toHaveLength(2);
    expect(notified()[1]?.id).not.toBe(firstId);
  });

  it.each(["rejected", "unacknowledged", "shown", "resolved"] as const)(
    "arbitrates an alert when the renderer claim is %s",
    async (outcome) => {
      const { fixture, rpc, threadId, turnId, interactionId, respond } = await setup();
      const target = { turnId, interactionId };
      const claim = () =>
        rpc(THREAD_QUESTIONS_LIST_METHOD, {
          threadId,
          claimAlert: { ...target, lease: true },
        });
      const notified = () =>
        fixture.collector.messages.filter((m) => method(m, "item/tool/requestUserInput"));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { alertClaimed, alertLease } = threadQuestionsResultSchema.parse(
          (await claim()).result,
        );
        expect(alertClaimed).toBe(true);
        if (!alertLease) throw new Error("Expected a renderer alert lease");
        const settle = (shown: boolean, token = alertLease) =>
          rpc(THREAD_QUESTIONS_LIST_METHOD, {
            threadId,
            settleAlert: { ...target, token, shown },
          });
        expect(await claim()).toMatchObject({ result: { alertClaimed: false } });
        await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId, unobserved: true });
        await settle(false, "00000000-0000-4000-8000-000000000000");
        expect(notified()).toHaveLength(0);
        if (outcome === "shown" || outcome === "rejected") await settle(outcome === "shown");
        if (outcome === "resolved") {
          expect(await respond()).toMatchObject({ result: { accepted: true } });
        }
        expect(notified()).toHaveLength(outcome === "rejected" ? 1 : 0);
        await vi.advanceTimersByTimeAsync(10_000);
        // Flush the Host writer after advancing the lease clock.
        await rpc(THREAD_QUESTIONS_PENDING_METHOD, {});
        await settle(false);
        await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId, unobserved: true });
        expect(notified()).toHaveLength(
          outcome === "rejected" || outcome === "unacknowledged" ? 1 : 0,
        );
        expect(await claim()).toMatchObject({ result: { alertClaimed: false } });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("answers an older renderer claim with one native fallback and a denied popup", async () => {
    const { fixture, rpc, threadId, turnId, interactionId } = await setup();
    const claim = () =>
      rpc(THREAD_QUESTIONS_LIST_METHOD, {
        threadId,
        claimAlert: { turnId, interactionId },
      });
    expect((await claim()).result).toEqual({ questions: [], alertClaimed: false });
    expect((await claim()).result).toEqual({ questions: [], alertClaimed: false });
    expect(
      fixture.collector.messages.filter((m) => method(m, "item/tool/requestUserInput")),
    ).toHaveLength(1);
  });

  it("keeps a previously armed native alert from also opening a renderer popup", async () => {
    const { rpc, threadId, turnId, interactionId } = await setup();
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId, unobserved: true });
    expect(
      await rpc(THREAD_QUESTIONS_LIST_METHOD, {
        threadId,
        claimAlert: { turnId, interactionId, lease: true },
      }),
    ).toMatchObject({ result: { alertClaimed: false } });
  });

  it("rejects wrong owners, undeclared, missing and duplicate answers without consuming the card", async () => {
    const { respond, list, session } = await setup();
    for (const params of [
      { threadId: "other-thread" },
      { turnId: "other-turn" },
      { interactionId: "other-question" },
      { answers: {} },
      { answers: { platform: ["macOS"] } },
      { answers: { platform: ["mac", "mac"] } },
      { answers: { platform: [""] } },
      { cancelled: true },
      { answers: { unknown: ["mac"] } },
    ])
      expect(await respond(params)).toHaveProperty("error");
    expect(session.interactionResponses).toHaveLength(0);
    expect(await list()).toHaveLength(1);
    expect(await respond()).toMatchObject({ result: { accepted: true } });
  });

  it("cancels only with empty answers", async () => {
    const { respond, list, session } = await setup();
    expect(await respond({ answers: {}, cancelled: true })).toMatchObject({
      result: { accepted: true },
    });
    expect(session.interactionResponses.at(-1)?.response).toEqual({
      type: "question",
      answers: {},
      cancelled: true,
    });
    expect(await list()).toEqual([]);
  });

  it("serializes double submissions and rejects the duplicate after delivery", async () => {
    const { session, respond, rpc } = await setup();
    const execute = session.execute.bind(session);
    const gate = Promise.withResolvers<undefined>();
    const spy = vi.spyOn(session, "execute").mockImplementation(async (command) => {
      if ((command.type as string) === "interaction.respond") await gate.promise;
      return execute(command);
    });
    const first = respond();
    let second: ReturnType<typeof respond> | undefined;
    let duplicateSettled = false;
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      second = respond().then((result) => {
        duplicateSettled = true;
        return result;
      });
      await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId: "unrelated-thread" });
      expect(duplicateSettled).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve(undefined);
    }
    expect(await first).toMatchObject({ result: { accepted: true } });
    expect(await second).toHaveProperty("error");
    expect(session.interactionResponses).toHaveLength(1);
  });

  it("queues interruption behind answer delivery without blocking unrelated Threads", async () => {
    const { session, respond, rpc, threadId, turnId } = await setup();
    const execute = session.execute.bind(session);
    const gate = Promise.withResolvers<undefined>();
    const spy = vi.spyOn(session, "execute").mockImplementation(async (command) => {
      if ((command.type as string) === "interaction.respond") await gate.promise;
      return execute(command);
    });
    const answer = respond();
    let interruption: ReturnType<typeof rpc> | undefined;
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      interruption = rpc("turn/interrupt", { threadId, turnId });
      expect(
        await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId: "unrelated-thread" }),
      ).toMatchObject({ result: { questions: [] } });
      expect(spy.mock.calls.map(([command]) => command.type)).toEqual(["interaction.respond"]);
    } finally {
      gate.resolve(undefined);
    }
    expect(await answer).toMatchObject({ result: { accepted: true } });
    expect(await interruption).not.toHaveProperty("error");
    expect(spy.mock.calls.map(([command]) => command.type)).toEqual([
      "interaction.respond",
      "turn.cancel",
    ]);
  });

  it("withdraws native-closed questions and rejects late responses", async () => {
    const { session, interactionId, list, respond } = await setup();
    session.expireQuestion(interactionId);
    await vi.waitFor(async () => expect(await list()).toEqual([]));
    expect(await respond()).toHaveProperty("error");
    expect(session.interactionResponses).toHaveLength(0);
  });

  it("honors Host expiry and dismisses the native question notifier", async () => {
    const { fixture, list, respond, session, rpc, threadId } = await setup({
      expiresInMs: 500,
    });
    await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId, unobserved: true });
    expect(fixture.collector.messages.some((m) => method(m, "item/tool/requestUserInput"))).toBe(
      true,
    );
    await vi.waitFor(async () => expect(await list()).toEqual([]));
    await vi.waitFor(() => expect(session.interactionResponses).toHaveLength(1));
    expect(session.interactionResponses[0]?.response).toMatchObject({ cancelled: true });
    expect(await respond()).toHaveProperty("error");
    expect(fixture.collector.messages.some((m) => method(m, "serverRequest/resolved"))).toBe(true);
  });

  it("removes cards when the Session faults", async () => {
    const { session, list, respond } = await setup();
    // A fault must retire the card even when the Adapter omits interaction.closed.
    session.emitEvent({
      type: "session.faulted",
      error: { code: "nativeFailure", message: "failed", retryable: false },
    });
    await vi.waitFor(async () => expect(await list()).toEqual([]));
    expect(await respond()).toHaveProperty("error");
  });

  it("does not query or modify official Threads", async () => {
    const { fixture, rpc } = await setup();
    const forward = vi.fn();
    fixture.official.stdin.on("data", forward);
    expect(await rpc(THREAD_QUESTIONS_LIST_METHOD, { threadId: "official-thread" })).toMatchObject({
      result: { questions: [] },
    });
    expect(forward).not.toHaveBeenCalled();
    expect(
      await rpc(THREAD_QUESTION_RECORDS_LIST_METHOD, { threadId: "official-thread" }),
    ).toMatchObject({ result: { records: [], pendingAnchors: [] } });
    expect(forward).not.toHaveBeenCalled();
  });

  it("records answered shared cards and does not treat Host expiry as a user answer", async () => {
    const answered = await setup();
    const pending = threadQuestionRecordsResultSchema.parse(
      (await answered.rpc(THREAD_QUESTION_RECORDS_LIST_METHOD, { threadId: answered.threadId }))
        .result,
    );
    expect(pending.pendingAnchors).toEqual([
      expect.objectContaining({
        interactionId: answered.interactionId,
        turnId: answered.turnId,
        itemId: expect.any(String),
      }),
    ]);
    expect(await answered.respond()).toMatchObject({ result: { accepted: true } });
    expect(
      threadQuestionRecordsResultSchema.parse(
        (await answered.rpc(THREAD_QUESTION_RECORDS_LIST_METHOD, { threadId: answered.threadId }))
          .result,
      ).records,
    ).toEqual([
      expect.objectContaining({
        interactionId: answered.interactionId,
        outcome: "answered",
        answers: { platform: ["mac", "win"] },
        itemId: pending.pendingAnchors[0]?.itemId,
      }),
    ]);

    const expired = await setup({ expiresInMs: 500 });
    await vi.waitFor(async () => expect(await expired.list()).toEqual([]));
    expect(
      threadQuestionRecordsResultSchema.parse(
        (await expired.rpc(THREAD_QUESTION_RECORDS_LIST_METHOD, { threadId: expired.threadId }))
          .result,
      ).records,
    ).toEqual([expect.objectContaining({ outcome: "expired", answers: {} })]);
  });
});
