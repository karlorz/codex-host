import type { JsonObject, JsonValue } from "@codexhost/protocol-core";

const INLINE_MARKDOWN = "::codex-realtime-inline{}\n";
const inlineMarker = /^::codex-realtime-inline\{\}\r?\n/u;
const delegationInput =
  /^<realtime_delegation>\n  <input>([\s\S]*)<\/input>\n<\/realtime_delegation>$/u;

export function externalVoiceUserInputText(text: string): string {
  const captured = delegationInput.exec(text)?.[1];
  return captured === undefined
    ? text
    : captured.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function presentUserInput(text: string): string {
  if (delegationInput.test(text)) return text;
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<realtime_delegation>\n  <input>${escaped}</input>\n</realtime_delegation>`;
}

export function externalVoiceContentText(text: string): string {
  return text.replace(inlineMarker, "");
}

function object(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function presentItem(item: JsonValue, delegatedInput = false): JsonValue {
  if (
    delegatedInput &&
    object(item) &&
    item.type === "userMessage" &&
    Array.isArray(item.content)
  ) {
    return {
      ...item,
      codexhostNativeInput: item.codexhostNativeInput ?? item.content,
      content: item.content.map((part) =>
        object(part) && part.type === "text" && typeof part.text === "string"
          ? { ...part, text: presentUserInput(part.text) }
          : part,
      ),
    };
  }
  if (!object(item) || item.type !== "agentMessage" || typeof item.text !== "string") return item;
  if (!item.text.trim() || inlineMarker.test(item.text)) return item;
  return { ...item, text: INLINE_MARKDOWN + item.text };
}

/** Desktop's native voice timeline discovers exact Markdown through this directive. */
export function presentExternalVoiceTurn(turn: JsonObject, realtimeDelegation = false): JsonObject {
  if (!Array.isArray(turn.items)) return turn;
  return {
    ...turn,
    items: turn.items.map((item) =>
      presentItem(item, realtimeDelegation && object(item) && item.id === `${turn.id}-user`),
    ),
  };
}

/** Presentation only: neither Harness history nor the speech context receives the directive. */
export function presentExternalVoiceMessage(
  message: JsonObject,
  realtimeDelegation = false,
): JsonObject {
  const params = message.params;
  if (!object(params)) return message;
  if ((message.method === "item/started" || message.method === "item/completed") && params.item) {
    return {
      ...message,
      params: {
        ...params,
        item: presentItem(
          params.item,
          realtimeDelegation && object(params.item) && params.item.id === `${params.turnId}-user`,
        ),
      },
    };
  }
  if (
    (message.method === "turn/started" || message.method === "turn/completed") &&
    object(params.turn)
  ) {
    return {
      ...message,
      params: { ...params, turn: presentExternalVoiceTurn(params.turn, realtimeDelegation) },
    };
  }
  return message;
}
