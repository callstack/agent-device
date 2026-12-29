import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AppleRunnerProvider } from '@agent-device/apple-runner';
import type { AppleRunnerScreenRecordingTransport } from '../../../src/platform-runtime-screen-recording-apple-runner-transport.ts';
import { PROVIDER_SCENARIO_MACOS } from './fixtures.ts';
import { createProviderScenarioHarness, type ProviderScenarioHarness } from './harness.ts';
import { createRecordingAppleToolProvider, type FlatToolCall } from './providers.ts';
import { validPng } from './assertions.ts';
import type { ProviderScenarioProviderEntry, ProviderScenarioTranscript } from './transcript.ts';

export type MacOsDesktopWorld = {
  daemon: ProviderScenarioHarness;
  appleTool: {
    calls: FlatToolCall[];
  };
  close: () => Promise<void>;
};

export async function createMacOsDesktopWorld(
  options: {
    appleRunnerProvider?: AppleRunnerProvider;
    appleRunnerScreenRecordingTransport?: AppleRunnerScreenRecordingTransport;
  } = {},
): Promise<MacOsDesktopWorld> {
  let clipboardText = '';
  let darkMode = false;
  const appleTool = createRecordingAppleToolProvider({
    macosHelper: async (args) => {
      return runScriptedMacOsHelper(args);
    },
    macosHost: {
      openBundle: async () => {},
      openTarget: async () => {},
      readClipboard: async () => clipboardText,
      writeClipboard: async (text) => {
        clipboardText = text;
      },
      readDarkMode: async () => darkMode,
      setDarkMode: async (enabled) => {
        darkMode = enabled;
      },
      listApps: async (filter) => {
        const apps = [
          { bundleId: 'com.apple.systempreferences', name: 'System Settings' },
          { bundleId: 'com.example.demo', name: 'Demo' },
        ];
        return (
          filter === 'all' ? apps : apps.filter((app) => !app.bundleId.startsWith('com.apple.'))
        ).sort((a, b) => a.name.localeCompare(b.name));
      },
    },
  });
  const daemon = await createProviderScenarioHarness({
    appleRunnerProvider: options.appleRunnerProvider
      ? () => options.appleRunnerProvider
      : undefined,
    appleRunnerScreenRecordingTransport: options.appleRunnerScreenRecordingTransport
      ? () => options.appleRunnerScreenRecordingTransport
      : undefined,
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_MACOS],
  });
  return {
    daemon,
    appleTool,
    close: async () => await daemon.close(),
  };
}

/** One exact request the scripted XCTest runner answers for the System Settings session. */
function macOsSettingsRunnerEntry(
  request: { command: string } & Record<string, unknown>,
  result: () => Record<string, unknown> = () => ({}),
): ProviderScenarioProviderEntry {
  return {
    command: `macos.runner.${request.command}`,
    deviceId: PROVIDER_SCENARIO_MACOS.id,
    platform: 'apple',
    request: { ...request, appBundleId: 'com.apple.systempreferences' },
    result,
  };
}

/** Every capture must name the session app and carry no option besides `interactiveOnly`. */
export function assertMacOsSettingsSnapshotRequests(transcript: ProviderScenarioTranscript): void {
  const requests = transcript.calls
    .filter((call) => call.command === 'macos.runner.snapshot')
    // The runner receives JSON, which drops the options the daemon leaves undefined.
    .map((call) => JSON.parse(JSON.stringify(call.request)) as Record<string, unknown>);
  assert.ok(requests.length > 0, 'Expected the app session to capture snapshots');
  for (const { interactiveOnly: _, ...request } of requests) {
    assert.deepEqual(request, {
      command: 'snapshot',
      appBundleId: 'com.apple.systempreferences',
    });
  }
}

/**
 * The System Settings window as the scripted XCTest runner serves it to an app session. Only the
 * exact text-entry requests change the search field, so a later capture shows what reached the
 * runner.
 */
export function macOsSettingsWindowRunnerEntries(): ProviderScenarioProviderEntry[] {
  let searchText = '';
  return [
    {
      command: 'macos.runner.snapshot',
      deviceId: PROVIDER_SCENARIO_MACOS.id,
      platform: 'apple',
      repeat: true,
      result: () => ({ nodes: settingsWindowNodes(searchText), truncated: false }),
    },
    macOsSettingsRunnerEntry({ command: 'tap', x: 110, y: 74 }),
    macOsSettingsRunnerEntry({ command: 'tap', x: 110, y: 124 }),
    macOsSettingsRunnerEntry(
      { command: 'type', text: 'blue', delayMs: 0, textEntryMode: 'append' },
      () => {
        searchText += 'blue';
        return {};
      },
    ),
    macOsSettingsRunnerEntry(
      { command: 'type', x: 110, y: 74, text: 'Wi-Fi', delayMs: 0, textEntryMode: 'replace' },
      () => {
        searchText = 'Wi-Fi';
        return {};
      },
    ),
    macOsSettingsRunnerEntry({ command: 'gestureViewport' }, () => ({
      x: 0,
      y: 0,
      x2: 800,
      y2: 600,
    })),
    macOsSettingsRunnerEntry({
      command: 'drag',
      x: 500,
      y: 500,
      x2: 500,
      y2: 200,
      durationMs: 100,
    }),
  ];
}

function settingsWindowNodes(searchText: string) {
  return [
    {
      index: 0,
      type: 'Application',
      label: 'System Settings',
      rect: { x: 0, y: 0, width: 800, height: 600 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'SearchField',
      label: 'Search',
      value: searchText,
      hittable: true,
      rect: { x: 20, y: 60, width: 180, height: 28 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'General',
      hittable: true,
      rect: { x: 20, y: 100, width: 180, height: 48 },
    },
    {
      index: 3,
      parentIndex: 0,
      type: 'Button',
      hittable: true,
      rect: { x: 300, y: 100, width: 20, height: 20 },
    },
  ];
}

function runScriptedMacOsHelper(args: readonly string[]): {
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  if (args[0] === 'app' && args[1] === 'frontmost') {
    return helperOk({
      bundleId: 'com.apple.systempreferences',
      appName: 'System Settings',
      pid: 42,
    });
  }
  if (args[0] === 'snapshot') {
    const surface = args[args.indexOf('--surface') + 1] ?? 'frontmost-app';
    const bundleId = args.includes('--bundle-id')
      ? args[args.indexOf('--bundle-id') + 1]
      : undefined;
    const nodes =
      surface === 'desktop'
        ? [
            {
              index: 0,
              depth: 0,
              type: 'DesktopSurface',
              label: 'Desktop',
              surface,
            },
            {
              index: 1,
              depth: 1,
              parentIndex: 0,
              type: 'Application',
              label: 'Notes',
              surface,
              bundleId: 'com.apple.Notes',
              appName: 'Notes',
            },
            {
              index: 2,
              depth: 2,
              parentIndex: 1,
              type: 'Window',
              label: 'Notes',
              surface,
              bundleId: 'com.apple.Notes',
              appName: 'Notes',
              windowTitle: 'Notes',
              rect: { x: 32, y: 48, width: 640, height: 480 },
            },
            {
              index: 3,
              depth: 3,
              parentIndex: 2,
              type: 'StaticText',
              label: 'Pinned',
              surface,
              rect: { x: 40, y: 60, width: 80, height: 24 },
            },
          ]
        : surface === 'menubar'
          ? [
              {
                index: 0,
                depth: 0,
                type: 'MenuBarSurface',
                label: 'Menu Bar',
                surface,
              },
              {
                index: 1,
                depth: 1,
                parentIndex: 0,
                type: 'MenuBarItem',
                label: bundleId ? 'Demo' : 'File',
                surface,
                ...(bundleId ? { bundleId, appName: 'Demo' } : {}),
              },
            ]
          : [
              {
                index: 0,
                depth: 0,
                type: 'Application',
                label: 'System Settings',
                surface,
                bundleId: 'com.apple.systempreferences',
                appName: 'System Settings',
              },
              {
                index: 1,
                depth: 1,
                parentIndex: 0,
                type: 'Button',
                label: 'General',
                surface,
                rect: { x: 80, y: 56, width: 72, height: 48 },
                enabled: true,
                hittable: true,
              },
            ];
    return helperOk({
      surface,
      nodes,
      truncated: false,
      backend: 'macos-helper',
    });
  }
  if (args[0] === 'screenshot') {
    const outPath = args[args.indexOf('--out') + 1];
    if (outPath) {
      fs.writeFileSync(outPath, validPng());
    }
    return helperOk({
      path: outPath,
      surface: args.includes('--surface') ? args[args.indexOf('--surface') + 1] : 'frontmost-app',
    });
  }
  if (args[0] === 'press') {
    const surface = args[args.indexOf('--surface') + 1] ?? 'frontmost-app';
    return helperOk({
      x: Number(args[args.indexOf('--x') + 1]),
      y: Number(args[args.indexOf('--y') + 1]),
      bundleId: 'com.apple.systempreferences',
      surface,
    });
  }
  if (args[0] === 'permission') {
    return helperOk({
      action: args[1],
      target: args[2],
      granted: args[1] === 'grant',
      requested: true,
      openedSettings: false,
    });
  }
  if (args[0] === 'alert') {
    return helperOk({
      title: 'System Events Wants to Control System Settings',
      role: 'AXSheet',
      buttons: ['OK', 'Cancel'],
      action: args[1],
      bundleId: 'com.apple.systempreferences',
    });
  }
  if (args[0] === 'read') {
    return helperOk({
      text: 'System Settings General pane',
    });
  }
  return {
    stdout: `${JSON.stringify({ ok: false, error: { message: 'Unexpected helper command' } })}\n`,
    stderr: '',
    exitCode: 1,
  };
}

function helperOk(data: Record<string, unknown>): { stdout: string; stderr: string; exitCode: 0 } {
  return {
    stdout: `${JSON.stringify({ ok: true, data })}\n`,
    stderr: '',
    exitCode: 0,
  };
}
