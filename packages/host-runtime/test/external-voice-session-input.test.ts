import { describe, expect, it } from "vitest";
import { voiceSessionInputFromTurns } from "../src/external-voice-session-input.js";

describe("voice session input from Thread Turns", () => {
  it.each([
    { displayed: "what files did you just find?", text: "what files did you just find?" },
    {
      displayed:
        "<realtime_delegation>\n  <input>Show &lt;src&gt; &amp; tests</input>\n</realtime_delegation>",
      text: "Show <src> & tests",
    },
  ])("seeds user and agent messages without presentation markers: $text", ({ displayed, text }) => {
    expect(
      voiceSessionInputFromTurns([
        {
          items: [
            {
              type: "userMessage",
              content: [{ type: "text", text: displayed }],
            },
            { type: "commandExecution", command: "ls" },
            { type: "agentMessage", text: "Checking.", phase: "commentary" },
            {
              type: "agentMessage",
              text: "::codex-realtime-inline{}\nOnly empty outputs/ and work/.",
              phase: "final_answer",
            },
          ],
        },
      ]),
    ).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Only empty outputs/ and work/." }],
      },
    ]);
  });

  it("returns no input for a Thread with no speakable history", () => {
    expect(voiceSessionInputFromTurns([])).toEqual([]);
    expect(voiceSessionInputFromTurns([{ items: [{ type: "commandExecution" }] }])).toEqual([]);
  });
});
