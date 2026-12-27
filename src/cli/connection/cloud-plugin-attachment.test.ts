import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readVersion } from '@agent-device/host-kit/version';
import { hostedPluginRequiredError } from './cloud-plugin-attachment.ts';

test('the hosted plugin refusal prints a bare install command for a third-party package', () => {
  // A source build tags first-party installs with its channel. A hosted plugin name comes from the
  // server or the saved attachment, so it can be a third-party package with no such tag.
  assert.match(readVersion(), /-dev$/);
  const error = hostedPluginRequiredError('@acme/hosted-devices', true);
  assert.equal(error.details?.reason, 'cloud_plugin_required');
  assert.match(
    String(error.details?.hint),
    /^Install or update it with agent-device plugins add @acme\/hosted-devices, or from/,
  );
  assert.match(
    String(hostedPluginRequiredError('@agent-device/limrun', false).details?.hint),
    /agent-device plugins add @agent-device\/limrun@nightly-0\.22, or from/,
  );
});
