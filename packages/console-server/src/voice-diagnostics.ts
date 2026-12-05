import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  VOICE_APP_TOOLS_DIAGNOSTIC_FILE,
  voiceAppToolsEventSchema,
  type VoiceAppToolsDiagnostics,
} from "@codexhost/shared-contracts";
import { processIsAlive } from "./diagnostics.js";

const documentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  pid: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative(),
  bridgeOpen: z.boolean(),
  observation: voiceAppToolsEventSchema,
  lastFailure: voiceAppToolsEventSchema.nullable(),
});

/** Last bridge observation; it is not proof that a screen capture succeeded. */
export async function readVoiceAppToolsDiagnostics(
  directory: string,
): Promise<VoiceAppToolsDiagnostics> {
  const file = path.join(directory, "diagnostics", VOICE_APP_TOOLS_DIAGNOSTIC_FILE);
  const empty = (availability: "missing" | "unavailable"): VoiceAppToolsDiagnostics => ({
    availability,
    observation: null,
    lastFailure: null,
  });
  try {
    const metadata = await stat(file);
    if (!metadata.isFile() || metadata.size > 16_384) return empty("unavailable");
    const parsed = documentSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (!parsed.success) return empty("unavailable");
    const { pid, updatedAt, bridgeOpen, observation, lastFailure } = parsed.data;
    const age = Date.now() - updatedAt;
    return {
      availability:
        bridgeOpen && age >= -5_000 && age < 90_000 && processIsAlive(pid) ? "available" : "stale",
      observation,
      lastFailure,
    };
  } catch (error) {
    return empty((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable");
  }
}
