import { extractReadableText, normalizeType } from '@agent-device/contracts/snapshot';

type TextSurfaceNode = {
  type?: string;
  label?: string;
  value?: string;
  identifier?: string;
  role?: string;
  subrole?: string;
};

function isLargeTextSurface(node: TextSurfaceNode, displayType?: string): boolean {
  if (displayType === 'text-view' || displayType === 'text-field' || displayType === 'search') {
    return true;
  }
  const normalized = normalizeType(node.type ?? '');
  const rawRole = `${node.role ?? ''} ${node.subrole ?? ''}`.toLowerCase();
  return (
    normalized.includes('textview') ||
    normalized.includes('textarea') ||
    normalized.includes('textfield') ||
    normalized.includes('securetextfield') ||
    normalized.includes('searchfield') ||
    normalized.includes('edittext') ||
    rawRole.includes('text area') ||
    rawRole.includes('text field')
  );
}

export function buildTextPreview(text: string): string {
  const normalized = text.replaceAll(/\s+/g, ' ').trim();
  if (normalized.length <= 48) {
    return normalized;
  }
  return `${normalized.slice(0, 45)}...`;
}

export function describeTextSurface(
  node: TextSurfaceNode,
  displayType?: string,
): {
  text: string;
  isLargeSurface: boolean;
  shouldSummarize: boolean;
} {
  const text = extractReadableText(node);
  const isLargeSurface = isLargeTextSurface(node, displayType);
  return {
    text,
    isLargeSurface,
    shouldSummarize: isLargeSurface && shouldSummarizeTextSurface(text),
  };
}

function shouldSummarizeTextSurface(text: string): boolean {
  if (!text) {
    return false;
  }
  return text.length > 80 || /[\r\n]/.test(text);
}

export function trimText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
