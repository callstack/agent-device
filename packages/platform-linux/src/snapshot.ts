import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import type { LinuxToolProvider } from './tool-provider-types.ts';
import type { SessionSurface } from '@agent-device/contracts/session';
import { AppError } from '@agent-device/kernel/errors';

/**
 * Map the session-level surface to an AT-SPI2 surface.
 * Linux supports 'desktop' and 'frontmost-app'. The 'app' surface
 * (used for in-app XCTest sessions) is treated as 'frontmost-app' on Linux.
 * `open` refuses 'menubar' on Linux, so a session never carries it here.
 */
function resolveLinuxSurface(surface: SessionSurface | undefined): 'desktop' | 'frontmost-app' {
  switch (surface) {
    case undefined:
    case 'desktop':
      return 'desktop';
    case 'frontmost-app':
    case 'app':
      return 'frontmost-app';
    case 'menubar':
    case 'springboard':
      throw new AppError('INVALID_ARGS', `Linux does not support --surface ${surface}`);
    default:
      return surface satisfies never;
  }
}

export async function snapshotLinux(
  provider: LinuxToolProvider,
  surface: SessionSurface | undefined,
  signal?: AbortSignal,
): Promise<{
  nodes: RawSnapshotNode[];
  truncated?: boolean;
}> {
  const linuxSurface = resolveLinuxSurface(surface);
  const result = await provider.accessibility.captureTree(linuxSurface, { signal });

  return {
    nodes: [...result.nodes],
    truncated: result.truncated,
  };
}

export async function readLinuxTextAtPoint(
  provider: LinuxToolProvider,
  x: number,
  y: number,
  surface: SessionSurface | undefined,
): Promise<string> {
  const { nodes } = await snapshotLinux(provider, surface);
  const matches = nodes
    .filter((node) => {
      const rect = node.rect;
      if (!rect) return false;
      return x >= rect.x && y >= rect.y && x <= rect.x + rect.width && y <= rect.y + rect.height;
    })
    .sort((left, right) => {
      const leftDepth = left.depth ?? 0;
      const rightDepth = right.depth ?? 0;
      if (leftDepth !== rightDepth) return rightDepth - leftDepth;
      return rectArea(left.rect) - rectArea(right.rect);
    });

  for (const node of matches) {
    const text = extractReadText(node);
    if (text.trim()) return text;
  }
  return '';
}

function rectArea(rect: RawSnapshotNode['rect']): number {
  return (rect?.width ?? 0) * (rect?.height ?? 0);
}

function extractReadText(node: RawSnapshotNode): string {
  for (const value of [node.value, node.label, node.identifier]) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}
