type DevicectlSections = {
  connectionProperties?: Record<string, unknown>;
  deviceProperties?: Record<string, unknown>;
  hardwareProperties?: Record<string, unknown>;
};

/**
 * devicectl is replacing these sections with `properties`. A key a section still carries is the
 * answer, whatever its value; `properties` answers only for a key that is absent.
 */
export function completeDevicectlSections<T extends DevicectlSections>(
  record: T & { properties?: unknown },
): T {
  const read = (...path: string[]) =>
    path.reduce<unknown>(
      (node, key) => (node as Record<string, unknown> | null | undefined)?.[key],
      record.properties,
    );
  const text = (...path: string[]) => {
    const value = read(...path);
    return typeof value === 'string' ? value : undefined;
  };
  return {
    ...record,
    connectionProperties: {
      tunnelState: text('connection', 'state'),
      transportType: text('connection', 'transportType'),
      tunnelIPAddress: text('connection', 'tunnelIPAddressString'),
      ...record.connectionProperties,
    },
    hardwareProperties: {
      platform: text('hardware', 'platform'),
      udid: text('hardware', 'udid'),
      marketingName: text('hardware', 'marketingName'),
      reality: text('hardware', 'reality'),
      ...record.hardwareProperties,
    },
    deviceProperties: {
      name: text('state', 'name'),
      productType: text('hardware', 'productType'),
      deviceType: text('hardware', 'deviceType'),
      osVersionNumber: text('software', 'osVersionNumber', 'stringValue'),
      bootState: text('state', 'bootState'),
      developerModeStatus: enumCase(read('state', 'developerModeStatus')),
      ...record.deviceProperties,
    },
  };
}

/** `properties` spells an enum as its case name around that case's values: `{ enabled: { mode: 1 } }`. */
function enumCase(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const [only, ...others] = Object.entries(value);
  if (!only || others.length > 0) return undefined;
  const [name, payload] = only;
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? name
    : undefined;
}

export function isCoreDeviceReachable(tunnelState: unknown): boolean {
  return typeof tunnelState !== 'string' || tunnelState.toLowerCase() !== 'unavailable';
}
