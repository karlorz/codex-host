/** Accepted product paths must survive packaging independently of registry edits. */
export function requireAcceptedVoiceActivations(qualification) {
  for (const voicePath of ["chat", "work-codex", "work-grok"]) {
    if (
      !qualification.reviewedEvidence.some(
        (record) =>
          record.platform === "darwin" &&
          record.desktopVersion === "26.1106.51428" &&
          record.path === voicePath &&
          record.policy === "reviewed",
      )
    ) {
      throw new Error(`packaging would drop accepted macOS voice activation: ${voicePath}`);
    }
  }
}
