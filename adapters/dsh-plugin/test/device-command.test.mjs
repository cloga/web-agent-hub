import test from 'node:test';
import { createHubToolRegistry } from '../src/hubToolRegistry.mjs';
import { formatHubToolError } from '../../shared/interactive-wrap.mjs';
import { isReadonlyDiagnosticTool, isRestrictedToolMode, isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';
import { buildDshPluginBundle } from '../scripts/build-release.mjs';
import { checkDeviceBundle, checkDeviceRegistration, deviceFixture } from '../../shared/test/deviceCommandParity.mjs';

test('DSH release ships the shared device modules', () => checkDeviceBundle(repoRoot => buildDshPluginBundle({ repoRoot })));

for (const executionMode of ['readonly', 'hitl']) {
  test(`DSH registers the shared device contract in ${executionMode}`, async t => {
    const fixture = deviceFixture({ executionMode, phaseProfile: executionMode === 'readonly' ? 'stackchan' : '' });
    const active = { ...fixture.context, agent: {}, hubTools: fixture.hubTools,
      ownsTool: spec => fixture.hubTools.includes(spec) };
    const registry = createHubToolRegistry({
      ctx: {}, activeByDshSession: new Map([['current', active]]), isRestrictedToolMode, isReadonlyDiagnosticTool,
      isDshReadonlyTool: name => isToolAllowedUnderLocalEditPolicy(name, 'readonly'), formatHubToolError,
    });
    t.after(() => registry.disposeAll());
    const registered = new Map();
    registry.register({ register(spec) { registered.set(spec.name, spec); return () => registered.delete(spec.name); } },
      'current', fixture.hubTools, true);
    await checkDeviceRegistration(fixture, [...registered.values()],
      async (name, args) => JSON.parse(await registered.get(name).execute(args)));
  });
}
