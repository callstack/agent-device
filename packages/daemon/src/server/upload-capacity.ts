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
  const setBytes = (nextBytes: number) => {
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
    if (
      tenantCount > MAX_UPLOADS_PER_TENANT ||
      totalCount > MAX_UPLOADS_TOTAL ||
      occupiedTenantBytes > MAX_BYTES_PER_TENANT ||
      occupiedTotalBytes > MAX_BYTES_TOTAL
    ) {
      throw new AppError('COMMAND_FAILED', 'Upload capacity exceeded', {
        reason: UPLOAD_CAPACITY_REASONS.exceeded.reason,
        retriable: true,
      });
    }
    reservation.bytes = nextBytes;
  };
  setBytes(bytes);
  active.add(reservation);
  return {
    release: () => {
      active.delete(reservation);
    },
    addBytes: (additionalBytes) => setBytes(reservation.bytes + additionalBytes),
    setBytes,
  };
}
