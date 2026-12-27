/**
 * Matches a refusal by its code and typed reason, and any other details it must carry. It reads the fields
 * rather than the error class, so a test needs no import of the kernel errors.
 */
export function refusal(code: string, reason: string, details: Record<string, unknown> = {}) {
  return (error: unknown) => {
    const refused = error as { code?: unknown; details?: Record<string, unknown> };
    return (
      refused.code === code &&
      refused.details?.reason === reason &&
      Object.entries(details).every(([key, value]) => refused.details?.[key] === value)
    );
  };
}
