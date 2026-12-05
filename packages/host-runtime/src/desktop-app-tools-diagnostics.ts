import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  VOICE_APP_TOOLS_DIAGNOSTIC_FILE,
  type VoiceAppToolsDiagnostics,
} from "@codexhost/shared-contracts";
import { desktopAppToolsDiagnostic } from "./desktop-app-tools.js";

type Observation = NonNullable<VoiceAppToolsDiagnostics["observation"]>;

/** Records fixed categories only, from the Desktop-owned bridge rather than Host stderr. */
export function createDesktopAppToolsDiagnostics(environment: NodeJS.ProcessEnv) {
  const root = environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(os.homedir(), ".codexhost");
  const directory = path.join(root, "diagnostics");
  const destination = path.join(directory, VOICE_APP_TOOLS_DIAGNOSTIC_FILE);
  let observation: Observation | null = null;
  let lastFailure: Observation | null = null;
  let bridgeOpen = true;
  let queue = Promise.resolve();
  const publish = () => {
    if (!observation) return;
    const document = {
      schemaVersion: 1,
      pid: process.pid,
      updatedAt: Date.now(),
      bridgeOpen,
      observation,
      lastFailure,
    };
    queue = queue
      .then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temp = path.join(
          directory,
          `.desktop-app-tools-${randomBytes(6).toString("hex")}.tmp`,
        );
        try {
          await writeFile(temp, `${JSON.stringify(document)}\n`, { mode: 0o600, flag: "wx" });
          await rename(temp, destination);
        } catch (error) {
          await rm(temp, { force: true });
          throw error;
        }
      })
      .catch(() => undefined);
  };
  const timer = setInterval(publish, 30_000);
  timer.unref();
  return {
    record(status: Observation["status"], reason?: NonNullable<Observation["reason"]>) {
      desktopAppToolsDiagnostic(status, reason);
      observation = { status, reason: reason ?? null, observedAt: Date.now() };
      if (status === "failed" || status === "unavailable") lastFailure = observation;
      publish();
    },
    async close() {
      clearInterval(timer);
      bridgeOpen = false;
      publish();
      await queue;
    },
  };
}
