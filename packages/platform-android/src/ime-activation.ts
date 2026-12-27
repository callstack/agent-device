import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  asAppError,
  isRequestCanceledError,
  normalizeError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { waitForStartupRecoveryFence } from '@agent-device/contracts/startup-recovery-fence';
import { emitAndroidAdbDiagnostic, requireAndroidAdbHost } from './adb-host.ts';
import { resolveAndroidAdbExecutor, resolveAndroidAdbProvider } from './adb-provider-scope.ts';
import { runAdbShell } from './adb-executor.ts';
import { withFailureReason } from './adb-failure.ts';
import {
  ensureAndroidImeHelper,
  getAndroidImeHelperDeviceKey,
  selectAndroidImeHelperArtifact,
} from './ime-helper.ts';
import {
  clearPersistedRebindDisplacement,
  readAndroidDefaultInputMethodSetting,
  readAndroidTestImeDeviceRecord,
  restorePriorPersistedIme,
  writePersistedPreviousIme,
  writePersistedRebindDisplacement,
  type AndroidTestImeDeviceRecord,
} from './ime-settings-record.ts';
import { activeTestImeDevices, withAndroidTestImeRecoveryLock } from './ime-state.ts';

// The activation transaction: acquire the helper, durably record the restore target, write the
// crash-recovery marker, and only then switch the IME — confirming each step by read-back.

const ANDROID_TEST_IME_ACTIVATION_REASONS = {
  // An adb call failed while `open` activated the test IME, so the keyboard state is not confirmed.
  activationFailed: { reason: 'android_test_ime_activation_failed' },
} as const satisfies ReasonTable<'open'>;

export type AndroidTestImeActivationResult =
  | Readonly<{
      /**
       * The helper could not be obtained or safely replaced. If removal was attempted,
       * the saved keyboard stays protected until recovery or a confirmed switch.
       */
      outcome: 'helper-unavailable';
      reason: string;
      /**
       * What to do about it, when the failure carried curated advice (e.g. an install timeout that
       * names an OEM install-confirmation dialog). The caller logs it beside `reason`.
       */
      hint?: string;
    }>
  | Readonly<{
      outcome: 'settled';
      activated: boolean;
      alreadyActive: boolean;
      persistFailed?: boolean;
      previousIme?: string;
      helperServiceComponent: string;
      helperPackageName: string;
    }>;

export async function activateAndroidTestIme(
  device: DeviceInfo,
  options: { stateDir: string },
): Promise<AndroidTestImeActivationResult> {
  // Startup orphan recovery is intentionally fire-and-forget at daemon boot. Do not let an open
  // mutate the same durable records/device IME until that recovery has observed its marker set.
  await waitForStartupRecoveryFence(options.stateDir);
  return await withAndroidTestImeRecoveryLock(
    options.stateDir,
    device.id,
    async () => await activateAndroidTestImeAfterStartupRecovery(device, options),
  ).catch((error: unknown) => {
    throw withFailureReason(
      error,
      ANDROID_TEST_IME_ACTIVATION_REASONS.activationFailed.reason,
      'test-ime-activation',
    );
  });
}

class PreInstallImeReadError extends Error {}

function helperUnavailableOutcomeOrThrow(error: unknown): AndroidTestImeActivationResult {
  if (isRequestCanceledError(error)) throw error;
  if (error instanceof PreInstallImeReadError) throw error.cause;
  // `normalizeError` always resolves a hint, defaulting per code, so the curated one is read off
  // the error itself: only curated advice earns a field of its own in the caller's log.
  const curatedHint = asAppError(error).details?.hint;
  return {
    outcome: 'helper-unavailable',
    reason: normalizeError(error).message,
    ...(typeof curatedHint === 'string' ? { hint: curatedHint } : {}),
  };
}

async function activateAndroidTestImeAfterStartupRecovery(
  device: DeviceInfo,
  options: { stateDir: string },
): Promise<AndroidTestImeActivationResult> {
  const markers = requireAndroidAdbHost().imeRecoveryMarkers;
  const adb = resolveAndroidAdbExecutor(device);
  const adbProvider = resolveAndroidAdbProvider(device);
  const deviceKey = getAndroidImeHelperDeviceKey(device);

  let artifact: Awaited<ReturnType<typeof selectAndroidImeHelperArtifact>>;
  let preserveRestoreTargetAfterInstall = false;
  try {
    artifact = await selectAndroidImeHelperArtifact(adbProvider);
    await ensureAndroidImeHelper({
      adb,
      adbProvider,
      artifact,
      deviceKey,
      beforeInstall: async () => {
        const previousIme = await readAndroidDefaultInputMethodSetting(adb).catch(
          (error: unknown) => {
            throw new PreInstallImeReadError('Could not read the pre-install default IME', {
              cause: error,
            });
          },
        );
        // Replacing an active helper can make Android select a fallback keyboard.
        preserveRestoreTargetAfterInstall =
          previousIme === undefined || previousIme === artifact.manifest.serviceComponent;
      },
      beforeUninstall: async () => {
        // Only removal can displace the helper. Protect the target across an interrupted install.
        const selected = await readAndroidDefaultInputMethodSetting(adb);
        if (selected !== undefined && selected !== artifact.manifest.serviceComponent) return;
        if (!(await writePersistedRebindDisplacement(adb))) {
          throw new AppError('COMMAND_FAILED', 'Could not protect the keyboard restore target');
        }
        const owner = activeTestImeDevices.get(deviceKey);
        if (owner) owner.rebindUnconfirmed = true;
      },
    });
  } catch (error) {
    return helperUnavailableOutcomeOrThrow(error);
  }
  const { manifest } = artifact;

  const currentIme = await readAndroidDefaultInputMethodSetting(adb);
  if (currentIme === manifest.serviceComponent) {
    return await claimAlreadyActiveTestIme(device, manifest, options.stateDir);
  }

  const record = await readAndroidTestImeDeviceRecord(adb);
  const target = activationRestoreTarget(record, currentIme, preserveRestoreTargetAfterInstall);
  if (target.kind === 'unknown') {
    emitAndroidAdbDiagnostic({
      level: 'warn',
      phase: target.phase,
      data: { device: device.id },
    });
    return {
      outcome: 'settled',
      activated: false,
      alreadyActive: false,
      persistFailed: true,
      helperServiceComponent: manifest.serviceComponent,
      helperPackageName: manifest.packageName,
    };
  }
  const { previousIme, priorPersistedIme, rebindDisplaced } = target;
  if (!(await writePersistedPreviousIme(adb, previousIme))) {
    await restorePriorPersistedIme(adb, priorPersistedIme, device.id);
    emitAndroidAdbDiagnostic({
      level: 'warn',
      phase: 'android_test_ime_persist_failed',
      data: { device: device.id, previousIme },
    });
    return {
      outcome: 'settled',
      activated: false,
      alreadyActive: false,
      persistFailed: true,
      helperServiceComponent: manifest.serviceComponent,
      helperPackageName: manifest.packageName,
    };
  }

  // Write the recovery marker BEFORE the switch. Ordering (durable record -> marker -> ime set)
  // guarantees the switch never happens without both a restore target and a startup trigger, and
  // closes the post-switch/pre-marker crash window entirely.
  const hadRecoveryMarker = (await markers.read(options.stateDir)).includes(device.id);
  if (!(await markers.write(options.stateDir, device.id))) {
    await restorePriorPersistedIme(adb, priorPersistedIme, device.id);
    emitAndroidAdbDiagnostic({
      level: 'warn',
      phase: 'android_test_ime_marker_persist_failed',
      data: { device: device.id, previousIme },
    });
    return {
      outcome: 'settled',
      activated: false,
      alreadyActive: false,
      persistFailed: true,
      helperServiceComponent: manifest.serviceComponent,
      helperPackageName: manifest.packageName,
    };
  }

  await runAdbShell(adb, ['ime', 'enable', manifest.serviceComponent], {
    allowFailure: true,
    timeoutMs: 10_000,
  });
  const setResult = await runAdbShell(adb, ['ime', 'set', manifest.serviceComponent], {
    allowFailure: true,
    timeoutMs: 10_000,
  });
  // Confirm the switch actually took effect by reading it back; do not trust the exit code alone.
  const activeIme = await readAndroidDefaultInputMethodSetting(adb);
  if (activeIme !== manifest.serviceComponent) {
    // An unreadable selection can hide a successful switch. Only a confirmed mismatch
    // permits rollback of this activation's recovery records.
    if (activeIme !== undefined) {
      activeTestImeDevices.delete(deviceKey);
      await restorePriorPersistedIme(adb, priorPersistedIme, device.id);
      if (!hadRecoveryMarker) {
        await markers.clear(options.stateDir, device.id);
      }
    }
    emitAndroidAdbDiagnostic({
      level: 'warn',
      phase: 'android_test_ime_activate_failed',
      data: { device: device.id, activeIme, stderr: setResult.stderr.trim() },
    });
    return {
      outcome: 'settled',
      activated: false,
      alreadyActive: false,
      helperServiceComponent: manifest.serviceComponent,
      helperPackageName: manifest.packageName,
    };
  }

  // The recovery lock spans both durable records and the switch, so this process only claims
  // active ownership after the helper is confirmed active on the device. Ownership is published
  // before settling an earlier rebind's record, so a settle that rejects still leaves an owner for
  // close-time restore.
  const ownership = { stateDir: options.stateDir, rebindUnconfirmed: rebindDisplaced };
  activeTestImeDevices.set(deviceKey, ownership);
  if (rebindDisplaced) {
    ownership.rebindUnconfirmed = !(await clearPersistedRebindDisplacement(adb));
  }
  emitAndroidAdbDiagnostic({
    phase: 'android_test_ime_activated',
    data: { device: device.id, previousIme },
  });
  return {
    outcome: 'settled',
    activated: true,
    alreadyActive: false,
    previousIme,
    helperServiceComponent: manifest.serviceComponent,
    helperPackageName: manifest.packageName,
  };
}

async function claimAlreadyActiveTestIme(
  device: DeviceInfo,
  manifest: Awaited<ReturnType<typeof selectAndroidImeHelperArtifact>>['manifest'],
  stateDir: string,
): Promise<AndroidTestImeActivationResult> {
  const adb = resolveAndroidAdbExecutor(device);
  const deviceKey = getAndroidImeHelperDeviceKey(device);
  // Already active (idempotent call, or a previous crashed daemon left it active); keep the
  // existing persisted previous-IME record rather than overwriting it, but make sure this
  // process's crash is covered by a recovery marker.
  const markerPersisted = await requireAndroidAdbHost().imeRecoveryMarkers.write(
    stateDir,
    device.id,
  );
  const record = await readAndroidTestImeDeviceRecord(adb);
  if (markerPersisted) {
    // A rebind the device record marks, or may mark, still needs a confirmed one before text entry.
    const rebindUnconfirmed = record.kind === 'unreadable' || record.rebindDisplaced;
    activeTestImeDevices.set(deviceKey, { stateDir, rebindUnconfirmed });
  }
  const previousIme = record.kind === 'owned' ? record.previousIme : undefined;
  return {
    outcome: 'settled',
    activated: false,
    alreadyActive: true,
    ...(markerPersisted ? {} : { persistFailed: true }),
    previousIme,
    helperServiceComponent: manifest.serviceComponent,
    helperPackageName: manifest.packageName,
  };
}

type ActivationRestoreTarget =
  | Readonly<{
      kind: 'unknown';
      phase: 'android_test_ime_record_unreadable' | 'android_test_ime_selection_unreadable';
    }>
  | Readonly<{
      kind: 'known';
      previousIme: string;
      priorPersistedIme: string | undefined;
      rebindDisplaced: boolean;
    }>;

function activationRestoreTarget(
  record: AndroidTestImeDeviceRecord,
  currentIme: string | undefined,
  preserveRestoreTargetAfterInstall: boolean,
): ActivationRestoreTarget {
  if (record.kind === 'unreadable') {
    return { kind: 'unknown', phase: 'android_test_ime_record_unreadable' };
  }
  const { rebindDisplaced } = record;
  const priorPersistedIme = record.kind === 'owned' ? record.previousIme : undefined;
  const recordIsTarget = rebindDisplaced || preserveRestoreTargetAfterInstall;
  const previousIme = recordIsTarget ? (priorPersistedIme ?? currentIme) : currentIme;
  if (previousIme === undefined) {
    return { kind: 'unknown', phase: 'android_test_ime_selection_unreadable' };
  }
  return { kind: 'known', previousIme, priorPersistedIme, rebindDisplaced };
}
