import { encodeReleaseBundle, readBundleSource } from '../../shared/releaseBundle.mjs';

const PACKAGE = 'adapters/copilot-worker/package.json';
const ENTRY = 'adapters/copilot-worker/src/index.mjs';
const SUPERVISOR = 'adapters/copilot-worker/src/supervisor.mjs';
const INCLUDE_FILES = [
  'api/src/lib/adoGit.cjs',
  'adapters/copilot-worker/package.json',
  'adapters/copilot-worker/src/index.mjs',
  'adapters/copilot-worker/src/copilotAccounts.mjs',
  'adapters/copilot-worker/src/copilotDeviceAuth.mjs',
  'adapters/copilot-worker/src/copilotQuota.mjs',
  'adapters/copilot-worker/src/fleet.mjs',
  'adapters/copilot-worker/src/mcp.mjs',
  'adapters/copilot-worker/src/models.mjs',
  'adapters/copilot-worker/src/replyEvidence.mjs',
  'adapters/copilot-worker/src/runner.mjs',
  'adapters/copilot-worker/src/ask-client-pool.mjs',
  'adapters/copilot-worker/src/turn-client-pool.mjs',
  'adapters/copilot-worker/src/ask-mcp-scope.mjs',
  'adapters/copilot-worker/src/turnLease.mjs',
  'adapters/copilot-worker/src/sanitize.mjs',
  'adapters/copilot-worker/src/sdkLoader.mjs',
  'adapters/copilot-worker/src/copilotVersion.mjs',
  'adapters/copilot-worker/src/sessions.mjs',
  'adapters/copilot-worker/src/supervisor.mjs',
  'adapters/copilot-worker/src/releaseBundle.mjs',
  'adapters/shared/abortable.mjs',
  'adapters/shared/adoPr.mjs',
  'adapters/shared/attachments.mjs',
  'adapters/shared/azureAuth.mjs',
  'adapters/shared/azureProcess.mjs',
  'adapters/shared/bridge.mjs',
  'adapters/shared/bridge/hub-memory.mjs',
  'adapters/shared/bridge/chief-handoff.mjs',
  'adapters/shared/bridge/relay.mjs',
  'adapters/shared/bridge/super-master.mjs',
  'adapters/shared/bridge/transport.mjs',
  'adapters/shared/bridge/wsLiveness.mjs',
  'adapters/shared/bridge/workspace.mjs',
  'adapters/shared/capabilityPacks.mjs',
  'adapters/shared/deliveryLifecycle.mjs',
  'adapters/shared/deltaBatcher.mjs',
  'adapters/shared/gitRepo.mjs',
  'adapters/shared/gitExec.mjs',
  'adapters/shared/githubAuth.mjs',
  'adapters/shared/githubAuthEvents.mjs',
  'adapters/shared/githubDeviceFlow.mjs',
  'adapters/shared/githubOAuthProfile.mjs',
  'adapters/shared/githubHosts.mjs',
  'adapters/shared/hostPreflight.mjs',
  'adapters/shared/hostTaskContext.mjs',
  'adapters/shared/hostTelemetry.mjs',
  'adapters/shared/interactive-wrap.mjs',
  'adapters/shared/skillMetadata.mjs',
  'adapters/shared/policy.mjs',
  'adapters/shared/premerge.mjs',
  'adapters/shared/releaseBundle.mjs',
  'adapters/shared/runawayFingerprints.mjs',
  'adapters/shared/runawayGuard.mjs',
  'adapters/shared/sleepInhibitor.mjs',
  'adapters/shared/toolGuards.mjs',
  'adapters/shared/tool-telemetry.mjs',
  'adapters/shared/tool-trace.mjs',
  'adapters/shared/turnTrace.mjs',
  'adapters/shared/toolchains.mjs',
  'adapters/shared/winEnv.mjs',
  'adapters/shared/workflow.mjs',
];

export function buildCopilotWorkerBundle(repoRoot) {
  const files = Object.fromEntries(INCLUDE_FILES.map((file) => [file, readBundleSource(repoRoot, file)]));
  const { version } = JSON.parse(files[PACKAGE]);
  const metadata = { version, entry: ENTRY, supervisorEntry: SUPERVISOR };
  return {
    ...metadata,
    ...encodeReleaseBundle({ format: 'web-agent-hub-copilot-worker-bundle-v1', ...metadata, files }),
  };
}
