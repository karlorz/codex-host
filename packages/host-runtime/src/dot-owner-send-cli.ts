import type { Readable } from "node:stream";
import { TextDecoder } from "node:util";

export interface DotCliOwnerSendClient {
  /** Host-injected server capability, not a transport selected by the CLI. */
  submit(input: { requestKey: string; text: string }): Promise<"accepted" | "rejected" | "unknown">;
}
export async function dotOwnerSendCli(
  args: string[],
  stdin: Readable & { isTTY?: boolean },
  client: DotCliOwnerSendClient | undefined,
  fail: (safeMessage: string) => Error,
): Promise<string> {
  if (!client) throw fail("Dot send is unavailable: no admitted owner/destination client.");
  const [requestKey] = args;
  if (
    args.length !== 1 ||
    !requestKey ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(requestKey) ||
    stdin.isTTY
  )
    throw fail("Use one stable request key and pipe bounded message text.");
  let text: string;
  try {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const chunk of stdin) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      n += b.length;
      if (n > 4096) throw new Error();
      chunks.push(b);
    }
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    if (!text.trim() || text.includes("\0")) throw new Error();
  } catch {
    throw fail("Invalid or oversized Dot message text.");
  }
  try {
    const delivery = await client.submit({ requestKey, text });
    if (delivery !== "accepted" && delivery !== "rejected" && delivery !== "unknown")
      throw new Error();
    // 'accepted' describes the callback, never where an event was shown or who replied.
    return JSON.stringify({ delivery, roomVisibility: "unverified" }) + "\n";
  } catch {
    throw fail("Dot send was refused or not confirmed. Do not start a new request.");
  }
}
