import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import { SessionStore } from '../../core/session-store.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import {
  handleAppDeploymentCommand,
  handlePullCommand,
  handlePushNotificationCommand,
  handleUninstallCommand,
} from './session-app-deployment.ts';
import { handleInstallFromSourceDeploymentCommand } from './session-app-source-deployment.ts';
import { handleMediaCommand } from './session-media.ts';

/** The canonical install-family descriptors share one daemon route boundary. */
export async function handleSessionAppDeploymentCommand(params: {
  host: HostEnvironment;
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  deviceShutdownDenied?: boolean;
}): Promise<DaemonResponse | null> {
  const {
    host,
    req,
    sessionName,
    sessionStore,
    inspectFacts,
    bindDevice,
    platformServices,
    deviceShutdownDenied,
  } = params;
  if (req.command === 'install' || req.command === 'reinstall') {
    return await handleAppDeploymentCommand({
      host,
      req,
      command: req.command,
      sessionName,
      sessionStore,
      inspectFacts,
      bindDevice,
      platformServices,
      deviceShutdownDenied,
    });
  }
  if (req.command === 'install_source') {
    return await handleInstallFromSourceDeploymentCommand({
      req,
      sessionName,
      sessionStore,
      inspectFacts,
      bindDevice,
      platformServices,
      deviceShutdownDenied,
    });
  }
  if (req.command === 'uninstall') {
    return await handleUninstallCommand({
      host,
      req,
      sessionName,
      sessionStore,
      inspectFacts,
      bindDevice,
      platformServices,
    });
  }
  if (req.command === 'push' || req.command === 'pull' || req.command === 'media') {
    const sessionRef = sessionStore.lookup(sessionName);
    if (req.command === 'media') return await handleMediaCommand(params, sessionRef);
    if (req.command === 'push') {
      return await handlePushNotificationCommand(
        {
          host,
          req,
          sessionName,
          sessionStore,
          inspectFacts,
          bindDevice,
          platformServices,
          deviceShutdownDenied,
        },
        sessionRef,
      );
    }
    return await handlePullCommand(
      {
        host,
        req,
        sessionName,
        sessionStore,
        inspectFacts,
        bindDevice,
        platformServices,
      },
      sessionRef,
    );
  }
  return null;
}
