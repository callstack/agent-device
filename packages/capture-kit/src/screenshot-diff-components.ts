type ConnectedMaskComponentHooks<TComponent> = {
  create(pixelIndex: number): TComponent;
  visit(component: TComponent, pixelIndex: number): void;
};

export function findConnectedMaskComponents<TComponent>(params: {
  mask: Uint8Array;
  width: number;
  height: number;
  hooks: ConnectedMaskComponentHooks<TComponent>;
}): TComponent[] {
  const { mask, width, height, hooks } = params;
  const remaining = Buffer.from(mask);
  const pendingRuns: number[] = [];
  const components: TComponent[] = [];

  function visitRun(component: TComponent, seed: number): number {
    const rowStart = seed - (seed % width);
    let left = seed;
    let right = seed;
    while (left > rowStart && remaining[left - 1] === 1) left -= 1;
    while (right + 1 < rowStart + width && remaining[right + 1] === 1) right += 1;
    for (let index = left; index <= right; index += 1) {
      remaining[index] = 0;
      hooks.visit(component, index);
    }
    pendingRuns.push(left, right);
    return right;
  }

  function visitAdjacentRuns(component: TComponent, start: number, end: number): void {
    for (let index = start; index <= end; index += 1) {
      if (remaining[index] === 1) index = visitRun(component, index);
    }
  }

  let seed = remaining.indexOf(1);
  while (seed !== -1) {
    const component = hooks.create(seed);
    const firstRunEnd = visitRun(component, seed);
    while (pendingRuns.length > 0) {
      const right = pendingRuns.pop()!;
      const left = pendingRuns.pop()!;
      const start = left % width === 0 ? left : left - 1;
      const end = (right + 1) % width === 0 ? right : right + 1;
      if (start >= width) visitAdjacentRuns(component, start - width, end - width);
      if (end + width < width * height) visitAdjacentRuns(component, start + width, end + width);
    }
    components.push(component);
    seed = remaining.indexOf(1, firstRunEnd + 1);
  }
  return components;
}
