import type { AndroidObservationAdapter } from '@agent-device/contracts/android-observation';
import { commandCarriesScreenGeometry } from '@agent-device/command-registry/registry';
import {
  COORDINATE_UNITS,
  errorResponse,
  type DaemonResponse,
  type ResponseCoordinates,
} from '@agent-device/kernel/contracts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  readFillTargetFromPositionals,
  readInteractionTargetFromPositionals,
} from '@agent-device/selectors/interaction-positionals';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionState } from '../core/session-state.ts';
import { isActiveProviderDevice } from '../core/provider-device-admission.ts';
import type { LockedRequestScope } from './request-execution-scope.ts';

type Scale = (value: number) => number;

/**
 * The one boundary where `meta.coordinateUnit: 'dp'` applies, to an admitted request of a command
 * that carries screen geometry (`carriesScreenGeometry` in the registry). The router runs it per
 * request, a batch step included, inside the request's lock, so each request converts once and in
 * order. The points, deltas, distances, `--pixels`, and `--jitter-px` it sent become whole Android
 * pixels before dispatch, so handlers and the `.ad` recording see pixels. The response's geometry
 * comes back in fractional dp under a `coordinates` label, and an error's details the same way.
 * Without a density a request that sends geometry is refused, and the rest stay in pixels; a
 * non-Android device stays native. The label names the unit.
 */
export async function runInCoordinateUnit(
  scope: LockedRequestScope,
  sources: DensitySources,
  dispatch: (scope: LockedRequestScope) => Promise<DaemonResponse>,
): Promise<DaemonResponse> {
  const unit = scope.req.meta?.coordinateUnit;
  if (unit !== undefined && unit !== 'native' && unit !== 'dp') {
    return errorResponse(
      'INVALID_ARGS',
      `coordinateUnit must be one of: ${COORDINATE_UNITS.join(', ')}.`,
      { dispatched: 'no' },
    );
  }
  if (unit !== 'dp' || !commandCarriesScreenGeometry(scope.req.command)) {
    return await dispatch(scope);
  }
  const frame = await openFrame(scope, sources);
  if ('refusal' in frame) return frame.refusal;
  let response: DaemonResponse;
  try {
    response = await dispatch(frame.scope);
  } catch (error) {
    const failure = asAppError(error);
    const coordinates = await frame.coordinatesFor();
    if (coordinates) failure.details = labeledDetails(failure.details ?? {}, coordinates);
    throw failure;
  }
  return await labeledResponse(response, frame);
}

/** Where a dp request finds the density of an Android display; see {@link resolvePixelDensity}. */
export type DensitySources = Readonly<{
  androidObservation: Pick<AndroidObservationAdapter, 'readPixelDensity'>;
  /** The named session as it stands now, so a capture this request made is already in it. */
  readSession(name: string): SessionState | undefined;
}>;

type Frame = Readonly<{
  scope: LockedRequestScope;
  /**
   * The unit the response is published in, given its data; `undefined` when no device was bound.
   */
  coordinatesFor(data?: Record<string, unknown>): Promise<ResponseCoordinates | undefined>;
}>;

/**
 * Converts the request's own geometry with the session device's density, and records the device
 * the request binds, which names the unit of a capture that runs without a session.
 */
async function openFrame(
  scope: LockedRequestScope,
  sources: DensitySources,
): Promise<Frame | Readonly<{ refusal: DaemonResponse }>> {
  const toPixels = readRequestGeometry(scope.req);
  const session = scope.existingSession;
  const convertsInbound = toPixels !== undefined && session?.device.platform === 'android';
  const inboundDensity = convertsInbound
    ? await resolvePixelDensity(session.device, session, sources)
    : undefined;
  if (convertsInbound && inboundDensity === undefined) {
    return { refusal: densityUnknownRefusal() };
  }
  let boundDevice: DeviceInfo | undefined;
  return {
    scope: {
      ...scope,
      req:
        toPixels && inboundDensity !== undefined
          ? toPixels((value) => Math.round(value * inboundDensity))
          : scope.req,
      bindDevice: async (device, use, cache) => {
        boundDevice = device;
        return await scope.bindDevice(device, use, cache);
      },
      bindExactDevice: async (device, owner, fence, use, requestScope) => {
        boundDevice = device;
        return await scope.bindExactDevice(device, owner, fence, use, requestScope);
      },
    },
    coordinatesFor: async (data) => {
      const device = boundDevice ?? session?.device;
      if (device === undefined) return undefined;
      if (device.platform === 'apple') return { unit: 'pt' };
      if (device.platform !== 'android') return { unit: 'px' };
      // Input and output share one density; a request with no input geometry takes the newest.
      const pixelDensity =
        inboundDensity ??
        usableDensity(readAndroidSnapshotDensity(data)) ??
        (await resolvePixelDensity(device, sources.readSession(scope.sessionName), sources));
      return pixelDensity === undefined ? { unit: 'px' } : { unit: 'dp', pixelDensity };
    },
  };
}

/**
 * The density state machine, with no cache of its own. The first source that answers wins:
 * 1. measured: the session's latest capture (`rectUnitsPerDp`). Every capture replaces it, one from
 *    an older helper that reports no density clears it, and a session opens without one, so a
 *    boot, a shutdown, or a new device never inherits it. dp read from a snapshot converts back
 *    with the density that snapshot measured. After a `fold`, the next snapshot measures again.
 * 2. provider: the density the device's provider reported when the session started.
 * 3. device: one `wm density` read, on a device local adb reaches. It is not kept, since the
 *    next capture measures the density.
 * A failed read answers nothing: the caller asked for a unit, not for this read.
 */
async function resolvePixelDensity(
  device: DeviceInfo,
  session: SessionState | undefined,
  sources: DensitySources,
): Promise<number | undefined> {
  const known =
    usableDensity(session?.device.id === device.id ? session.snapshot?.rectUnitsPerDp : undefined) ??
    usableDensity(device.pixelDensity);
  if (known !== undefined || isActiveProviderDevice(device)) return known;
  try {
    return usableDensity(await sources.androidObservation.readPixelDensity(device));
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_pixel_density_read_failed',
      data: { error: error instanceof Error ? error.message : String(error) },
    });
    return undefined;
  }
}

/** The density a capture in this response measured: a snapshot taken without a session. */
function readAndroidSnapshotDensity(data: Record<string, unknown> | undefined): unknown {
  const androidSnapshot = data?.androidSnapshot;
  return isRecord(androidSnapshot) ? androidSnapshot.pixelDensity : undefined;
}

function usableDensity(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Why a dp request is refused before dispatch. */
const COORDINATE_UNIT_REASONS = {
  // The device reports no display density, so the dp points the request carries cannot be converted.
  densityUnknown: { reason: 'coordinate_unit_density_unknown' },
} as const satisfies ReasonTable<'coordinate units'>;

/**
 * The points a dp request sends cannot be placed without a density, and reading them as pixels
 * would touch the wrong place, so the request is refused before anything reaches the device.
 */
function densityUnknownRefusal(): DaemonResponse {
  return errorResponse(
    'UNSUPPORTED_OPERATION',
    'The device reports no display density, so the dp coordinates in this request cannot be converted.',
    {
      reason: COORDINATE_UNIT_REASONS.densityUnknown.reason,
      dispatched: 'no',
      coordinates: { unit: 'px' },
    },
    {
      hint: 'Send this request with coordinateUnit native and physical pixels. On a local Android device, a snapshot reads the density.',
    },
  );
}

async function labeledResponse(response: DaemonResponse, frame: Frame): Promise<DaemonResponse> {
  const coordinates = await frame.coordinatesFor(response.ok ? response.data : undefined);
  if (coordinates === undefined) return response;
  if (!response.ok) {
    return {
      ok: false,
      error: {
        ...response.error,
        details: labeledDetails(response.error.details ?? {}, coordinates),
      },
    };
  }
  const data = response.data ?? {};
  if (coordinates.unit !== 'dp') return { ok: true, data: { ...data, coordinates } };
  const { pixelDensity } = coordinates;
  return {
    ok: true,
    data: {
      ...geometryToDp(data, (value) => value / pixelDensity),
      ...screenshotDensity(data, frame.scope.req, pixelDensity),
      coordinates,
    },
  };
}

function labeledDetails(
  details: Record<string, unknown>,
  coordinates: ResponseCoordinates,
): Record<string, unknown> {
  const converted =
    coordinates.unit === 'dp'
      ? geometryToDp(details, (value) => value / coordinates.pixelDensity)
      : details;
  return { ...converted, coordinates };
}

/**
 * The request's own geometry, read by its shape: a leading `x y` point, the points and distances of
 * structured gesture input, and the pixel-valued flags. `undefined`: nothing to convert, so no
 * density is read before dispatch. A preset swipe or an element-centred pinch carries no point.
 */
function readRequestGeometry(req: DaemonRequest): ((toPixels: Scale) => DaemonRequest) | undefined {
  const point = readPositionalPoint(req);
  const input = isRecord(req.input) ? req.input : undefined;
  const inputGeometry =
    input !== undefined &&
    ['from', 'to', 'origin', 'delta', 'points', 'distance'].some((key) => input[key] !== undefined);
  const flagGeometry =
    typeof req.flags?.jitterPx === 'number' || typeof req.flags?.pixels === 'number';
  if (!point && !inputGeometry && !flagGeometry) return undefined;
  return (toPixels) => ({
    ...req,
    positionals: point
      ? [String(toPixels(point.x)), String(toPixels(point.y)), ...req.positionals.slice(2)]
      : req.positionals,
    ...(input
      ? {
          input: withFields(input, {
            from: scalePoint(input.from, toPixels),
            to: scalePoint(input.to, toPixels),
            origin: scalePoint(input.origin, toPixels),
            delta: scalePoint(input.delta, toPixels),
            points: scalePoints(input.points, toPixels),
            distance: scaleNumber(input.distance, toPixels),
          }),
        }
      : {}),
    ...(req.flags
      ? {
          flags: withFields(req.flags, {
            jitterPx: scaleNumber(req.flags.jitterPx, toPixels),
            pixels: scaleNumber(req.flags.pixels, toPixels),
          }),
        }
      : {}),
  });
}

/**
 * A leading `x y` target, decoded by the grammar the handler uses, so a target the handler refuses
 * (a blank `fill` target) is not converted into a point it would accept.
 */
function readPositionalPoint(req: DaemonRequest): { x: number; y: number } | undefined {
  try {
    if (req.command === 'fill') {
      const target = readFillTargetFromPositionals(req.positionals);
      return target.kind === 'point' ? target.target : undefined;
    }
    const target = readInteractionTargetFromPositionals(req.positionals.slice(0, 2));
    return 'x' in target ? target : undefined;
  } catch {
    // Not a point: a selector, a word, or a malformed target the handler refuses on its own.
    return undefined;
  }
}

/** Lengths on the screen that sit on their own rather than in a point or a rect. */
const SCREEN_LENGTHS = new Set([
  'x1',
  'y1',
  'x2',
  'y2',
  'referenceWidth',
  'referenceHeight',
  'jitterPx',
  'pixels',
  'requestedPixels',
  'keyboardMinY',
  'visibleHeight',
  'viewportHeight',
  'initialSpan',
  'finalSpan',
  'minimumReliableSpan',
]);

/**
 * Subtrees left as they are: a screenshot overlay's image-space `overlayRect` and `center`, the unit
 * label, and the `pan` a drag refusal suggests. That pan is read from the drag's `source` and
 * `destination` strings, which are not converted on the way in, so it is already in the caller's
 * unit, as is the command in its `hint`.
 */
const NOT_SCREEN = new Set(['overlayRect', 'center', 'coordinates', 'pan']);

/**
 * Converts a response's or an error's screen geometry with one rule. An object with numeric `x`
 * and `y` is a point, or a rect with its `width` and `height`. A size with no origin converts only
 * as a `viewport`, since a screenshot's own `width` and `height` are image pixels. The lengths in
 * {@link SCREEN_LENGTHS} convert wherever they are.
 */
function geometryToDp(
  record: Record<string, unknown>,
  toDp: Scale,
  key?: string,
): Record<string, unknown> {
  const point = typeof record.x === 'number' && typeof record.y === 'number';
  const scales = (field: string) =>
    SCREEN_LENGTHS.has(field) ||
    (point && (field === 'x' || field === 'y')) ||
    ((point || key === 'viewport') && (field === 'width' || field === 'height'));
  return Object.fromEntries(
    Object.entries(record).map(([field, value]) => {
      if (NOT_SCREEN.has(field)) return [field, value];
      if (typeof value === 'number') return [field, scales(field) ? toDp(value) : value];
      return [field, valueToDp(value, toDp, field)];
    }),
  );
}

function valueToDp(value: unknown, toDp: Scale, key: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => valueToDp(entry, toDp, key));
  return isRecord(value) ? geometryToDp(value, toDp, key) : value;
}

/**
 * An Android screenshot is captured at the display's pixels, so its size in dp is the image size
 * divided by the density, unless `--scale` resized it.
 */
function screenshotDensity(
  data: Record<string, unknown>,
  req: DaemonRequest,
  pixelDensity: number,
): Record<string, number> {
  const scale = req.flags?.screenshotScale;
  if (
    typeof data.width !== 'number' ||
    typeof data.height !== 'number' ||
    data.pixelDensity !== undefined ||
    (scale !== undefined && scale !== 1)
  ) {
    return {};
  }
  return {
    logicalWidth: data.width / pixelDensity,
    logicalHeight: data.height / pixelDensity,
    pixelDensity,
  };
}

/** Replaces only the fields a converter produced a value for; every other field stays as sent. */
function withFields<T extends Record<string, unknown>>(
  record: T,
  fields: Record<string, unknown>,
): T {
  const present = Object.entries(fields).filter(
    ([key, value]) => value !== undefined && record[key] !== undefined,
  );
  return present.length === 0 ? record : { ...record, ...Object.fromEntries(present) };
}

function scaleNumber(value: unknown, scale: Scale): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? scale(value) : undefined;
}

function scalePoint(value: unknown, scale: Scale): Record<string, unknown> | undefined {
  if (!isRecord(value) || typeof value.x !== 'number' || typeof value.y !== 'number') {
    return undefined;
  }
  return { ...value, x: scale(value.x), y: scale(value.y) };
}

function scalePoints(value: unknown, scale: Scale): unknown[] | undefined {
  return Array.isArray(value) ? value.map((point) => scalePoint(point, scale) ?? point) : undefined;
}
