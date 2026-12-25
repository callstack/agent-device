import { AsyncLocalStorage } from 'node:async_hooks';
import { commandCarriesScreenGeometry } from '@agent-device/command-registry/registry';
import {
  validateAndNormalizeBatchSteps,
  type NormalizedBatchStep,
} from '@agent-device/command-registry/batch';
import { DEFAULT_BATCH_MAX_STEPS } from '@agent-device/contracts/command';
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
  openDisplayDensityScope,
  type DisplayDensityScope,
} from '@agent-device/host-kit/display-density-scope';
import { getRequestSignal } from '@agent-device/host-kit/request';
import {
  readFillTargetFromPositionals,
  readInteractionTargetFromPositionals,
} from '@agent-device/selectors/interaction-positionals';
import type { DaemonRequest } from '../core/daemon-request.ts';
import { readBoundDisplayDensity } from '../core/gesture-runtime.ts';
import type { LockedRequestScope } from './request-execution-scope.ts';

type Scale = (value: number) => number;

/**
 * The one boundary that owns the coordinate unit of a request whose command carries screen
 * geometry (`carriesScreenGeometry` in the registry). The router runs it per request, a batch step
 * included, inside the request's lock, so each request converts once and in order.
 *
 * Under `meta.coordinateUnit: 'dp'` on Android, the points, deltas, distances, `--pixels`, and
 * `--jitter-px` it sent may carry a fraction and become whole pixels before dispatch, a positive
 * amount at least one, so handlers and the `.ad` recording see pixels. The response's geometry
 * comes back in fractional dp under a `coordinates` label, and an error's details the same way. A
 * native request, and dp on another platform, where it is the native unit, go as sent.
 *
 * The density is never carried from one request to the next. Every routed request, native and
 * nested ones included, dispatches inside its own density scope (`openDisplayDensityScope`), so a
 * capture records only for the request that made it, never for the request around it. A dp
 * request converts with the density its own captures measured, else one `wm density` read made
 * for it, else the `coordinateDensity` its caller sent. A request that sends geometry finds it
 * before dispatch, and is refused when none answers; the rest stay in pixels, labeled `px`.
 */
export async function runInCoordinateUnit(
  scope: LockedRequestScope,
  dispatch: (scope: LockedRequestScope) => Promise<DaemonResponse>,
): Promise<DaemonResponse> {
  const invalid = invalidUnitRequest(scope.req);
  if (invalid) return invalid;
  const { command, flags } = scope.req;
  const plainScreenshot =
    command === 'screenshot' && !flags?.overlayRefs && !flags?.screenshotCropOn;
  const densities = openDisplayDensityScope(plainScreenshot ? 'screenshot' : 'tree');
  const dispatchInScope: Dispatch = async (routed) =>
    await densities.run(async () => await dispatch(routed));
  if (scope.req.command === 'batch') return await dispatchBatch(scope, dispatchInScope);
  if (scope.req.meta?.coordinateUnit !== 'dp' || !commandCarriesScreenGeometry(scope.req.command)) {
    return await dispatchInScope(scope);
  }
  return await dispatchInDp(scope, densities, dispatchInScope);
}

type Dispatch = (scope: LockedRequestScope) => Promise<DaemonResponse>;

/** A unit or caller density the daemon cannot use, refused before anything is dispatched. */
function invalidUnitRequest(req: DaemonRequest): DaemonResponse | undefined {
  const unit = req.meta?.coordinateUnit;
  if (unit !== undefined && unit !== 'native' && unit !== 'dp') {
    return errorResponse(
      'INVALID_ARGS',
      `coordinateUnit must be one of: ${COORDINATE_UNITS.join(', ')}.`,
      { dispatched: 'no' },
    );
  }
  const callerDensity = req.meta?.coordinateDensity;
  if (callerDensity !== undefined && usableDensity(callerDensity) === undefined) {
    return errorResponse('INVALID_ARGS', 'coordinateDensity must be a positive number.', {
      dispatched: 'no',
    });
  }
  return undefined;
}

/** A batch runs its steps with the density its dp preflight read, or is refused before step 1. */
async function dispatchBatch(
  scope: LockedRequestScope,
  dispatchInScope: Dispatch,
): Promise<DaemonResponse> {
  const preflight = await preflightDpBatch(scope);
  if ('refusal' in preflight) return preflight.refusal;
  return preflight.carried === undefined
    ? await dispatchInScope(scope)
    : await batchDensities.run(preflight.carried, async () => await dispatchInScope(scope));
}

/** Converts a dp request's geometry in, dispatches it, and labels the response or error in dp. */
async function dispatchInDp(
  scope: LockedRequestScope,
  densities: DisplayDensityScope,
  dispatchInScope: Dispatch,
): Promise<DaemonResponse> {
  const frame = await openFrame(scope, densities);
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
  densities: DisplayDensityScope,
): Promise<Frame | Readonly<{ refusal: DaemonResponse }>> {
  const toPixels = readRequestGeometry(scope.req);
  const sessionDevice = scope.existingSession?.device;
  const convertsInbound = toPixels !== undefined && sessionDevice?.platform === 'android';
  const inboundDensity = convertsInbound
    ? ((await readDensity(sessionDevice, scope)) ??
      usableDensity(scope.req.meta?.coordinateDensity))
    : undefined;
  if (convertsInbound && inboundDensity === undefined) {
    return { refusal: densityUnknownRefusal() };
  }
  // dp on a platform other than Android is the native unit, so the request goes as sent.
  const req =
    toPixels && inboundDensity !== undefined
      ? toPixels((value) => Math.round(value * inboundDensity))
      : scope.req;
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
        densities.measured(device.id) ??
        inboundDensity ??
        (await readDensity(device, scope)) ??
        usableDensity(scope.req.meta?.coordinateDensity);
      return pixelDensity === undefined ? { unit: 'px' } : { unit: 'dp', pixelDensity };
    },
  };
}

/** Why a dp request is refused before dispatch. */
const COORDINATE_UNIT_REASONS = {
  // No density is known before dispatch: the device answered no density read and no
  // `coordinateDensity` came with the request, so its dp geometry cannot be converted. Nothing was
  // dispatched.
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
      hint: 'This device answered no density read. Send coordinateDensity with the pixelDensity of an earlier coordinates label, or send this request with coordinateUnit native and physical pixels.',
    },
  );
}

/** The density a dp batch's preflight read, which its own steps on that device convert with. */
type CarriedDensity = Readonly<{ deviceId: string; pixelDensity: number }>;

/**
 * Batch-local: the steps a batch dispatches run inside it, and it ends with the batch, so the
 * daemon still keeps no density between requests.
 */
const batchDensities = new AsyncLocalStorage<CarriedDensity>();

type BatchPreflight =
  | Readonly<{ refusal: DaemonResponse }>
  | Readonly<{ carried: CarriedDensity | undefined }>;

/**
 * A dp batch on an Android session that sends geometry and brought no `coordinateDensity` reads
 * the device's density once, before its first step. When the device answers none, the batch is
 * refused whole: each such step would be refused after the earlier ones already changed the
 * device. When it answers, its steps convert with that density instead of reading again, so a
 * later step cannot fail a read after an earlier one changed the device. A batch that does not
 * normalize is left to the batch runner to refuse.
 */
async function preflightDpBatch(scope: LockedRequestScope): Promise<BatchPreflight> {
  const none = { carried: undefined } as const;
  const device = scope.existingSession?.device;
  if (
    scope.req.meta?.coordinateUnit !== 'dp' ||
    scope.req.meta.coordinateDensity !== undefined ||
    device?.platform !== 'android'
  ) {
    return none;
  }
  let steps: NormalizedBatchStep[];
  try {
    steps = validateAndNormalizeBatchSteps(
      scope.req.flags?.batchSteps,
      scope.req.flags?.batchMaxSteps ?? DEFAULT_BATCH_MAX_STEPS,
    );
  } catch {
    return none;
  }
  const index = steps.findIndex(
    (step) =>
      commandCarriesScreenGeometry(step.command) &&
      readRequestGeometry({ ...scope.req, ...step }) !== undefined,
  );
  if (index < 0) return none;
  const pixelDensity = await readDensity(device, scope);
  if (pixelDensity !== undefined) return { carried: { deviceId: device.id, pixelDensity } };
  const refusal = densityUnknownRefusal();
  return {
    refusal: refusal.ok
      ? refusal
      : {
          ...refusal,
          error: { ...refusal.error, details: { ...refusal.error.details, step: index + 1 } },
        },
  };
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
    ['from', 'to', 'origin', 'delta', 'points', 'samples', 'distance'].some(
      (key) => input[key] !== undefined,
    );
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
            samples: scaleSamples(input.samples, toPixels),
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
 * The density a running dp batch's preflight read for this device, else the device owner's own
 * density read (`readDisplayDensity`): `wm density` over the device's adb,
 * the provider's own route on a hosted device, or the WebDriver hub's device info. A read that
 * fails is not a refusal: the caller asked for a unit, not for this read, so the response names
 * the unit it is in instead. A canceled request stays canceled.
 */
async function readDensity(
  device: DeviceInfo,
  scope: LockedRequestScope,
): Promise<number | undefined> {
  const carried = batchDensities.getStore();
  if (carried?.deviceId === device.id) return carried.pixelDensity;
  try {
    return usableDensity(
      await readBoundDisplayDensity({
        device,
        inspectFacts: scope.inspectFacts,
        platformServices: scope.platformServices,
        bindDevice: scope.bindDevice,
      }),
    );
  } catch (error) {
    if (getRequestSignal(scope.req.meta?.requestId)?.aborted) throw error;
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

/**
 * A non-negative amount, scaled to whole pixels, and a positive one to at least one pixel. Anything
 * else stays as sent for the handler to judge.
 */
function scaleNumber(value: unknown, scale: Scale): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value > 0 ? Math.max(1, scale(value)) : scale(value);
}

function usableDensity(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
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

/** A path sample keeps its offset; only its point is on the screen. */
function scaleSamples(value: unknown, scale: Scale): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((sample) =>
    isRecord(sample) && sample.point !== undefined
      ? { ...sample, point: scalePoint(sample.point, scale) ?? sample.point }
      : sample,
  );
}
