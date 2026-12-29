import type { PublicPlatform } from '@agent-device/kernel/device';
import { selectorContainsKey, type IsPredicate } from '@agent-device/selectors';

export type SelectorCapturePolicy = {
  includeRects: boolean;
  interactiveOnly: boolean;
};

export function deriveSelectorCapturePolicy(
  predicate?: IsPredicate,
  platform?: PublicPlatform,
  selector = '',
): SelectorCapturePolicy {
  // Web reads data-testid in the same batch as the element bounds.
  const needsTestIds =
    predicate === 'absent' && platform === 'web' && selectorContainsKey(selector, 'id');
  return {
    includeRects: predicate === 'visible' || predicate === 'hidden' || needsTestIds,
    interactiveOnly: false,
  };
}
