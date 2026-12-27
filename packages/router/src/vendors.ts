import adc from '@agent-device/adc';
import limrun from '@agent-device/limrun';
import revyl from '@agent-device/revyl';
import runCloud from '@run-cloud/agent-device';

/**
 * The plugin factory of each hosted vendor plugin that this package installs, by package name.
 * Source only: the published package carries its dependencies, and the plugin store selects each
 * vendor from them.
 */
export const ROUTER_VENDOR_PLUGINS: Readonly<Record<string, (...args: never[]) => unknown>> =
  Object.freeze({
    '@agent-device/adc': adc,
    '@agent-device/limrun': limrun,
    '@agent-device/revyl': revyl,
    '@run-cloud/agent-device': runCloud,
  });
