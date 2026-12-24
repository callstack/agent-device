export type CloudPlatform = 'ios' | 'android' | 'harmonyos';

export function isCloudPlatform(value: unknown): value is CloudPlatform {
  return value === 'ios' || value === 'android' || value === 'harmonyos';
}

/** A JSON value as it arrives in the opaque `data` of a plugin attachment. */
export type AttachmentJson =
  | null
  | boolean
  | number
  | string
  | AttachmentJson[]
  | { [key: string]: AttachmentJson };

/**
 * The validated input that core passes to the plugin that drives a cloud-booked session. Core checks
 * the booking id, platform, expiry and scoped token. The plugin owns `data`.
 */
export type AttachmentInput = Readonly<{
  /** The booking id that the cloud service issued. */
  sessionId: string;
  platform: CloudPlatform;
  /** When `token` stops working, as a canonical ISO timestamp no later than the booking deadline. */
  expiresAt: string;
  /** The scoped bearer for this booking. It works only for this session. */
  token: string;
  data: Readonly<Record<string, AttachmentJson>>;
}>;

/** The installed package that drives one attachment, and the input it receives. */
export type HostedPluginAttachment = Readonly<{ plugin: string; input: AttachmentInput }>;

const MAX_PACKAGE_NAME_LENGTH = 214;
const PACKAGE_NAME = /^(?:@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9-][a-z0-9._-]*$/;

/**
 * Whether a value is a canonical npm package name: lowercase ASCII, optionally scoped, at most 214
 * characters. A version, alias, URL, path or install spec is not a package name.
 */
export function isCanonicalPackageName(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= MAX_PACKAGE_NAME_LENGTH && PACKAGE_NAME.test(value)
  );
}
