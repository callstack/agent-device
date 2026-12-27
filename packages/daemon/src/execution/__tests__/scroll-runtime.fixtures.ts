export function makeScrollSnapshot(options: { hiddenBelow: boolean; message: string }) {
  return {
    backend: 'xctest' as const,
    nodes: [
      {
        index: 1,
        type: 'ScrollView',
        label: 'Messages',
        hiddenContentBelow: options.hiddenBelow ? true : undefined,
        rect: { x: 0, y: 100, width: 400, height: 600 },
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'Button',
        label: options.message,
        rect: { x: 0, y: 640, width: 400, height: 56 },
      },
    ],
    truncated: false,
  };
}

/** A row walked into the viewport, so the executor's pass count is observable. */
export function untilNodes(targetY: number, hiddenBelow: boolean) {
  return [
    {
      ref: 'e1',
      index: 1,
      depth: 0,
      type: 'ScrollView',
      label: 'Form',
      ...(hiddenBelow ? { hiddenContentBelow: true } : {}),
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      index: 2,
      depth: 1,
      parentIndex: 1,
      type: 'TextField',
      label: 'Email',
      rect: { x: 0, y: targetY, width: 400, height: 40 },
    },
  ];
}
