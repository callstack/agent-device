import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { AppError } from '@agent-device/kernel/errors';
import { UPLOAD_CAPACITY_REASONS } from '@agent-device/contracts/daemon-http';
import {
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARTIFACT_COMPRESSED_BYTES,
} from '@agent-device/host-kit/archive';

const MAX_UPLOADS_PER_TENANT = 32;
const MAX_UPLOADS_TOTAL = 256;
const MAX_BYTES_PER_TENANT = MAX_ARTIFACT_COMPRESSED_BYTES + MAX_ARCHIVE_EXPANDED_BYTES;
const MAX_BYTES_TOTAL = 16 * 1024 * 1024 * 1024;

type Reservation = { tenantId?: string; bytes: number };
export type UploadCapacityReservation = {
  release: () => void;
  addBytes: (bytes: number) => void;
  setBytes: (bytes: number) => void;
};
const UPLOAD_CAPACITY_SLOT = Symbol('uploadCapacity');
const reservations = () => runtimeSlot(UPLOAD_CAPACITY_SLOT, () => new Set<Reservation>());

/** Reserve staged bytes before creating a staging directory; release after consumption or expiry. */
export function reserveUploadCapacity(
  tenantId: string | undefined,
  bytes: number,
): UploadCapacityReservation {
  const active = reservations();
  const reservation = { tenantId, bytes: 0 };
  let released = false;
  const setBytes = (nextBytes: number) => {
    if (released) throw new AppError('COMMAND_FAILED', 'Upload reservation is released');
    if (!Number.isSafeInteger(nextBytes) || nextBytes < 0) {
      throw new AppError('INVALID_ARGS', 'Invalid staged upload size');
    }
    let tenantCount = 1;
    let totalCount = 1;
    let occupiedTenantBytes = nextBytes;
    let occupiedTotalBytes = nextBytes;
    for (const current of active) {
      if (current === reservation) continue;
      totalCount += 1;
      occupiedTotalBytes += current.bytes;
      if (current.tenantId === tenantId) {
        tenantCount += 1;
        occupiedTenantBytes += current.bytes;
      }
    }
    const refusal = [
      { scope: 'tenant', dimension: 'count', value: tenantCount, limit: MAX_UPLOADS_PER_TENANT },
      { scope: 'daemon', dimension: 'count', value: totalCount, limit: MAX_UPLOADS_TOTAL },
      {
        scope: 'tenant',
        dimension: 'bytes',
        value: occupiedTenantBytes,
        limit: MAX_BYTES_PER_TENANT,
      },
      { scope: 'daemon', dimension: 'bytes', value: occupiedTotalBytes, limit: MAX_BYTES_TOTAL },
    ].find(({ value, limit }) => value > limit);
    if (refusal) {
      throw new AppError('COMMAND_FAILED', 'Upload capacity exceeded', {
        reason: UPLOAD_CAPACITY_REASONS.exceeded.reason,
        resource: 'staged-upload',
        scope: refusal.scope,
        dimension: refusal.dimension,
        limit: refusal.limit,
        retriable: true,
      });
    }
    reservation.bytes = nextBytes;
  };
  setBytes(bytes);
  active.add(reservation);
  return {
    release: () => {
      if (released) return;
      released = true;
      active.delete(reservation);
    },
    addBytes: (additionalBytes) => setBytes(reservation.bytes + additionalBytes),
    setBytes,
  };
}
