import { AppError } from '@agent-device/kernel/errors';
import {
  type SimulatorCaptureSource,
  validateScreenshotScale,
  readScreenshotScreenMask,
} from '@agent-device/contracts/capture';
import { successText } from '@agent-device/kernel/success-text';
import { resizePngFileToScale } from '@agent-device/capture-kit/png-resize';
import type { DeviceRotation } from '@agent-device/contracts/device';
import type { ArtifactDescriptor } from '@agent-device/contracts/artifact-adapter';
import type { RuntimeCommand, ScreenshotCommandOptions } from '../../runtime-types.ts';
import { reserveCommandOutput } from '../../io-policy.ts';

export type ScreenshotCommandResult = {
  path: string;
  artifacts?: ArtifactDescriptor[];
  displayRotation?: DeviceRotation;
  simulatorCaptureSource?: SimulatorCaptureSource;
  message?: string;
};

export const screenshotCommand: RuntimeCommand<
  ScreenshotCommandOptions,
  ScreenshotCommandResult
> = async (runtime, options): Promise<ScreenshotCommandResult> => {
  if (!runtime.backend.captureScreenshot) {
    throw new AppError('UNSUPPORTED_OPERATION', 'screenshot is not supported by this backend');
  }
  validateScreenshotScale(options);

  const reserved = await reserveCommandOutput(runtime, options.out, {
    field: 'path',
    ext: '.png',
    artifactType: 'screenshot',
  });

  let artifact: ArtifactDescriptor | undefined;
  let displayRotation: DeviceRotation | undefined;
  let simulatorCaptureSource: SimulatorCaptureSource | undefined;
  try {
    const captured = await runtime.backend.captureScreenshot(
      {
        session: options.session,
        requestId: options.requestId,
        appId: options.appId,
        appBundleId: options.appBundleId,
        signal: options.signal ?? runtime.signal,
        metadata: options.metadata,
      },
      reserved.path,
      {
        fullscreen: options.fullscreen,
        overlayRefs: options.overlayRefs,
        pixelDensity: options.pixelDensity,
        screenMask: readScreenshotScreenMask(options.screenMask),
        stabilize: options.stabilize,
        normalizeStatusBar: options.normalizeStatusBar,
        surface: options.surface,
      },
    );
    displayRotation = captured?.displayRotation;
    simulatorCaptureSource = captured?.simulatorCaptureSource;
    if (options.scale !== undefined) {
      await resizePngFileToScale(reserved.path, options.scale);
    }
    if (reserved.publishedPath !== undefined) {
      (options.signal ?? runtime.signal)?.throwIfAborted();
    }
    artifact = await reserved.publish();
  } catch (error) {
    await reserved.cleanup?.();
    throw error;
  }

  const outputPath = reserved.publishedPath ?? reserved.path;
  return {
    path: outputPath,
    ...(artifact ? { artifacts: [artifact] } : {}),
    ...(displayRotation ? { displayRotation } : {}),
    ...(simulatorCaptureSource ? { simulatorCaptureSource } : {}),
    ...successText(`Saved screenshot: ${outputPath}`),
  };
};
