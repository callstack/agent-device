import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { 'agent-device': 'src/index.ts' },
  outDir: 'dist',
  tsconfig: '../../tsconfig.lib.json',
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  minify: true,
  dts: true,
  hash: false,
});
