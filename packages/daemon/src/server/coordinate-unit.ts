import type {
  AndroidDensityScope,
  AndroidObservationAdapter,
} from '@agent-device/contracts/android-observation';
import { commandCarriesScreenGeometry } from '@agent-device/command-registry/registry';
import {
  validateAndNormalizeBatchSteps,
  type NormalizedBatchStep,
} from '@agent-device/command-registry/batch';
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
import { isActiveProviderDevice } from '../core/provider-device-admission.ts';
import type { LockedRequestScope } from './request-execution-scope.ts';

type Scale = (value: number) => number;

/**
 * The one boundary that owns the coordinate unit of a request whose command carries screen
 * geometry (`carriesScreenGeometry` in the registry). The router runs it per request, a batch step
 * included, inside the request's lock, so each request converts once and in order.
 *
 * Under `meta.coordinateUnit: 'dp'` on Android, the points, deltas, distances, `--pixels`, and
 * `--jitter-px` it sent may carry a fraction and become whole pixels before dispatch, so handlers
 * and the `.ad` recording see pixels. The response's geometry comes back in fractional dp under a
 * `coordinates` label, and an error's details the same way. On another platform dp is the native
 * unit, so only a fractional pixel amount is rounded. A request that stays native must send whole
 * pixel amounts.
 *
 * The density is never carried from one request to the next. Every routed request, native and
 * nested ones included, dispatches inside its own density scope (`openDensityScope`), so a capture
 * records only for the request that made it, never for the request around it. A dp request
 * converts with the density its own captures measured, else with one `wm density` read made for it. A request that sends geometry reads it before dispatch, and is refused when no density
 * answers; the rest stay in pixels, labeled `px`.
 */
export async function runInCoordinateUnit(
  scope: LockedRequestScope,
  androidObservation: AndroidObservationAdapter,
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
  const densities = await androidObservation.openDensityScope();
  const dispatchInScope = async (routed: LockedRequestScope) =>
    await densities.run(async () => await dispatch(routed));
  if (scope.req.command === 'batch') {
    return nativeBatchStepRefusal(scope) ?? (await dispatchInScope(scope));
  }
  if (!commandCarriesScreenGeometry(scope.req.command)) return await dispatchInScope(scope);
  if (unit !== 'dp') {
    return wholePixelAmountRefusal(scope.req) ?? (await dispatchInScope(scope));
  }
  const frame = await openFrame(scope, androidObservation, densities);
  if ('refusal' in frame) return frame.refusal;
  let response: DaemonResponse;
  try {
    response = await dispatchInScope(frame.scope);
  } catch (error) {
    const failure = asAppError(error);
    const coordinates = await frame.coordinatesFor();
    if (coordinates) failure.details = labeledDetails(failure.details ?? {}, coordinates);
    throw failure;
  }
  return await labeledResponse(response, frame);
}

type Frame = Readonly<{
  scope: LockedRequestScope;
  /** The unit the response is published in; `undefined` when no device was bound. */
  coordinatesFor(): Promise<ResponseCoordinates | undefined>;
}>;

/**
 * Converts the request's own geometry with the session device's density, and records the device
 * the request binds, which names the unit of a capture that runs without a session.
 */
async function openFrame(
  scope: LockedRequestScope,
  androidObservation: AndroidObservationAdapter,
  densities: AndroidDensityScope,
): Promise<Frame | Readonly<{ refusal: DaemonResponse }>> {
  const toPixels = readRequestGeometry(scope.req);
  const sessionDevice = scope.existingSession?.device;
  const convertsInbound = toPixels !== undefined && sessionDevice?.platform === 'android';
  const inboundDensity = convertsInbound
    ? await readDensity(sessionDevice, androidObservation)
    : undefined;
  if (convertsInbound && inboundDensity === undefined) {
    return { refusal: densityUnknownRefusal() };
  }
  let req = scope.req;
  if (toPixels && inboundDensity !== undefined) {
    req = toPixels((value) => Math.round(value * inboundDensity));
  } else if (sessionDevice !== undefined) {
    // dp on a platform other than Android is the native unit, so a fraction only rounds.
    req = withRoundedPixelAmounts(req);
  } else {
    // No device yet says which unit applies, so the request must be valid in either.
    const refusal = wholePixelAmountRefusal(req);
    if (refusal) return { refusal };
  }
  let boundDevice: DeviceInfo | undefined;
  return {
    scope: {
      ...scope,
      req,
      bindDevice: async (device, use, cache) => {
        boundDevice = device;
        return await scope.bindDevice(device, use, cache);
      },
      bindExactDevice: async (device, owner, fence, use, requestScope) => {
        boundDevice = device;
        return await scope.bindExactDevice(device, owner, fence, use, requestScope);
      },
    },
    coordinatesFor: async () => {
      const device = boundDevice ?? sessionDevice;
      if (device === undefined) return undefined;
      if (device.platform === 'apple') return { unit: 'pt' };
      if (device.platform !== 'android') return { unit: 'px' };
      // A capture this request made, kept by the session or not, measured the density its rects
      // are in. Without one, the density read for the input, else one read now.
      const pixelDensity =
        densities.measured(device) ??
        inboundDensity ??
        (await readDensity(device, androidObservation));
      return pixelDensity === undefined ? { unit: 'px' } : { unit: 'dp', pixelDensity };
    },
  };
}

/** Why a dp request is refused before dispatch. */
const COORDINATE_UNIT_REASONS = {
  // No density answered before dispatch (local adb could not read `wm density`, or does not reach
  // the device), so the dp points the request carries cannot be converted.
  densityUnknown: { reason: 'coordinate_unit_density_unknown' },
} as const satisfies ReasonTable<'coordinate units'>;

/**
 * The points a dp request sends cannot be placed without a density, and reading them as pixels
 * would touch the wrong place, so the request is refused before anything reaches the device.
 */
function densityUnknownRefusal(): DaemonResponse {
  return errorResponse(
    'UNSUPPORTED_OPERATION',
    'No display density could be read for this request, so its dp coordinates cannot be converted.',
    {
      reason: COORDINATE_UNIT_REASONS.densityUnknown.reason,
      dispatched: 'no',
      coordinates: { unit: 'px' },
    },
    {
      hint: 'Send this request with coordinateUnit native and physical pixels. The density is read for each request, and a device that local adb does not reach has none before dispatch.',
    },
  );
}

/** The pixel amounts a request may send, by where they sit. */
type PixelAmountCarrier = Readonly<{ flags?: Record<string, unknown>; input?: unknown }>;

const PIXEL_AMOUNTS = [
  ['jitterPx', (req: PixelAmountCarrier) => req.flags?.jitterPx],
  ['pixels', (req: PixelAmountCarrier) => req.flags?.pixels],
  ['distance', (req: PixelAmountCarrier) => (isRecord(req.input) ? req.input.distance : undefined)],
] as const;

/**
 * A native batch is checked whole before its first step runs, so a fraction in a later step never
 * follows a step that already changed the device. A dp batch needs no check: each step converts
 * or rounds its own amounts on whichever device it reaches. A batch that does not normalize is
 * left to the batch runner to refuse.
 */
function nativeBatchStepRefusal(scope: LockedRequestScope): DaemonResponse | undefined {
  if (scope.req.meta?.coordinateUnit === 'dp') return undefined;
  let steps: NormalizedBatchStep[];
  try {
    steps = validateAndNormalizeBatchSteps(scope.req.flags?.batchSteps, Number.POSITIVE_INFINITY);
  } catch {
    return undefined;
  }
  for (const [index, step] of steps.entries()) {
    if (!commandCarriesScreenGeometry(step.command)) continue;
    const refusal = wholePixelAmountRefusal(step);
    if (refusal && !refusal.ok) {
      return {
        ...refusal,
        error: { ...refusal.error, details: { ...refusal.error.details, step: index + 1 } },
      };
    }
  }
  return undefined;
}

function withRoundedPixelAmounts(req: DaemonRequest): DaemonRequest {
  const round = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined;
  return {
    ...req,
    ...(req.flags
      ? {
          flags: withFields(req.flags, {
            jitterPx: round(req.flags.jitterPx),
            pixels: round(req.flags.pixels),
          }),
        }
      : {}),
    ...(isRecord(req.input)
      ? { input: withFields(req.input, { distance: round(req.input.distance) }) }
      : {}),
  };
}

/**
 * A pixel amount sent in the native unit must be a whole number, as the native schema always
 * required. Only the dp conversion rounds a fraction, so the refusal names that route.
 */
function wholePixelAmountRefusal(req: PixelAmountCarrier): DaemonResponse | undefined {
  const fractional = PIXEL_AMOUNTS.find(([, read]) => {
    const value = read(req);
    return typeof value === 'number' && !Number.isInteger(value);
  });
  if (fractional === undefined) return undefined;
  return errorResponse(
    'INVALID_ARGS',
    `${fractional[0]} must be a whole number in the native coordinate unit.`,
    { field: fractional[0], dispatched: 'no' },
    {
      hint: 'Round it, or send coordinateUnit dp, which accepts a fraction and rounds it.',
    },
  );
}

async function labeledResponse(response: DaemonResponse, frame: Frame): Promise<DaemonResponse> {
  const coordinates = await frame.coordinatesFor();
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

/**
 * One `wm density` read, on a device local adb reaches. A read that fails is not a refusal: the
 * caller asked for a unit, not for this read, so the response names the unit it is in instead.
 */
async function readDensity(
  device: DeviceInfo,
  androidObservation: AndroidObservationAdapter,
): Promise<number | undefined> {
  if (isActiveProviderDevice(device)) return undefined;
  try {
    return await androidObservation.readPixelDensity(device);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_pixel_density_read_failed',
      data: { error: error instanceof Error ? error.message : String(error) },
    });
    return undefined;
  }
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
