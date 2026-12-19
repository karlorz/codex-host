import type { Readable } from "node:stream";

import { DelegationControlError } from "./delegation-types.js";

const USAGE =
  "codexhost dot status\ncodexhost dot inspect-receipt <bindingId> <requestId> <eventId> < owner-receipt.json\n\n" +
  "Offline inspection only. A callback acknowledgement or a supplied JSON reply does not verify delivery or a reply in the Dot room.\n";
const LIMIT = 64 * 1024; // Two 4 KiB strings may each expand sixfold when JSON-escaped.
const offline = {
  directConversationConnected: false,
  sendAvailable: false,
  exactRoom: "unverified",
} as const;
const fields = new Set([
  "bindingId",
  "requestId",
  "eventId",
  "delivery",
  "expiresAt",
  "revoked",
  "expired",
  "directConversationConnected",
  "reply",
  "text",
]);
const deliveryStates = new Set(["pending", "attempted", "accepted", "rejected", "unknown"]);
const fail = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);

function boundedText(value: unknown, bytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= bytes
  );
}

async function readReceipt(
  stdin: Readable & { isTTY?: boolean },
): Promise<Record<string, unknown>> {
  if (stdin.isTTY) throw fail("Pipe a single existing owner inspection receipt on stdin.");
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of stdin) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += part.length;
      if (length > LIMIT) throw new Error();
      chunks.push(part);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    // JSON parse errors may contain private message content. Never echo the input.
    throw fail("Invalid or oversized Dot inspection receipt.");
  }
}

/** Local evidence inspection only: no endpoint, credentials, Host, state store, or outbound send. */
export async function dotReceiptCli(
  argv: string[],
  stdin: Readable & { isTTY?: boolean },
  now: () => number,
): Promise<string> {
  const [command, ...ids] = argv;
  if (
    ((command === "help" || command === "-h" || command === "--help") && ids.length === 0) ||
    ((command === "status" || command === "inspect-receipt") &&
      ids.length === 1 &&
      (ids[0] === "--help" || ids[0] === "-h"))
  )
    return USAGE;
  if (command === "status" && ids.length === 0) {
    return JSON.stringify({ ...offline, reason: "no_authenticated_exact_room_adapter" }) + "\n";
  }
  if (
    command !== "inspect-receipt" ||
    ids.length !== 3 ||
    ids.some((id) => !boundedText(id, 128))
  ) {
    throw fail(
      "No live Dot send or pairing is available. Run 'codexhost dot --help' for offline inspection.",
    );
  }
  const r = await readReceipt(stdin);
  if (
    Object.keys(r).some((key) => !fields.has(key)) ||
    r.directConversationConnected !== false ||
    typeof r.delivery !== "string" ||
    !deliveryStates.has(r.delivery) ||
    typeof r.expiresAt !== "number" ||
    !Number.isSafeInteger(r.expiresAt) ||
    r.expiresAt <= 0 ||
    typeof r.revoked !== "boolean" ||
    typeof r.expired !== "boolean" ||
    (r.reply !== undefined && !boundedText(r.reply, 4096)) ||
    (r.text !== undefined && !boundedText(r.text, 4096))
  ) {
    throw fail("Unsupported Dot inspection receipt.");
  }
  if (r.bindingId !== ids[0] || r.requestId !== ids[1] || r.eventId !== ids[2]) {
    throw fail("Receipt does not match the expected binding, request and event.");
  }
  const expired = r.expired || r.expiresAt <= now();
  return (
    JSON.stringify({
      ...offline,
      source: "unverified_stdin",
      matchesExpectedIds: true,
      delivery: r.delivery,
      revoked: r.revoked,
      expired,
      replyPresent: !r.revoked && !expired && r.reply !== undefined,
    }) + "\n"
  );
}
