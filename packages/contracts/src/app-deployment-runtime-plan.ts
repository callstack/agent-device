import { defineUse } from './platform-runtime-operations.ts';

export const deployAppUse = defineUse({ required: ['deployApp'], conditional: ['ensureReady'] });

export const uninstallAppUse = defineUse({ required: ['uninstallApp'] });

/**
 * Source installs retain their readiness precondition in the same request binding as
 * materialization and deployment. If readiness changes the device identity, the handler must
 * admit and bind that device before deployment.
 */
export const readyMaterializeAndDeployAppUse = defineUse({
  required: ['ensureReady', 'materializeAppSource', 'deployMaterializedApp'],
});

/** Push follows the same one-binding rule as source installation. */
export const readySendPushNotificationUse = defineUse({
  required: ['ensureReady', 'sendPushNotification'],
});

export const readyAddMediaUse = defineUse({ required: ['ensureReady', 'addMedia'] });

export const pullAppGroupFileUse = defineUse({ required: ['pullAppGroupFile'] });
