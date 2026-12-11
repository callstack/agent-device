// @run-cloud/agent-device ships no type declarations. Only its plugin factory is read here.
declare module '@run-cloud/agent-device' {
  const runCloud: (options?: Record<string, unknown>) => unknown;
  export default runCloud;
}
