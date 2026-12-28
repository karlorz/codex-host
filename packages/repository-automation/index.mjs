// Public, source-distributed entry point. Trusted GitHub workflows import this
// file directly so they never need npm install, lifecycle scripts or a build.
export { runMaintenance, maintainItem } from "./src/maintenance.mjs";
export {
  resolveRelease,
  verifyRelease,
  readReleaseMetadata,
  assertReleaseCi,
  waitForReleaseCi,
  validateReleaseVersion,
} from "./src/release.mjs";
export { validateRecoveryRun, verifyRecoveryEvidence } from "./src/release-recovery.mjs";
export {
  resolveInstallerProfile,
  assertInstallerProfile,
  installerMatrix,
  expectedInstallerAssets,
  assertInstallerJobResults,
  validateInstallerAssets,
} from "./src/release-profile.mjs";
