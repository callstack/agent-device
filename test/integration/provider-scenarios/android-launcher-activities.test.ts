import assert from 'node:assert/strict';
import { test } from 'vitest';
import { PROVIDER_SCENARIO_ANDROID } from './fixtures.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';

test('Provider-backed Android open of an app with two launchers starts one and names the other', async () => {
  const pkg = 'com.example.twolaunchers';
  const launches: string[] = [];
  await withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({
        androidAdbProvider: () => ({
          exec: async (args) => {
            const ok = { stdout: '', stderr: '', exitCode: 0 };
            if (args.includes('query-activities')) {
              const stdout = args.includes('android.intent.category.LAUNCHER')
                ? `2 activities found:\n${pkg}/.First\n${pkg}/.Second\n`
                : 'No activities found\n';
              return { ...ok, stdout };
            }
            if (args.slice(0, 3).join(' ') === 'shell am start') launches.push(args.at(-1) ?? '');
            return ok;
          },
        }),
        deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
      }),
    async (daemon) => {
      const opened = await daemon.client().apps.open({
        app: pkg,
        platform: 'android',
        serial: PROVIDER_SCENARIO_ANDROID.id,
        testIme: false,
      });

      assert.deepEqual(launches, [`${pkg}/.First`]);
      assert.deepEqual(opened.otherLauncherActivities, [`${pkg}/.Second`]);
      assert.ok(
        opened.warnings?.includes(
          `The app has other launcher activities: ${pkg}/.Second. Open one with --activity <component>.`,
        ),
        JSON.stringify(opened.warnings),
      );
    },
  );
});
