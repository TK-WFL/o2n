import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      '@tk_wfl/o2n-core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'services/auth-proxy/test/**/*.test.ts'],
    environment: 'node',
    // Windows はファイル操作が遅く、状態ファイルを何度も書く移行のテストが既定の 5 秒に近づく（#323）
    testTimeout: process.platform === 'win32' ? 30_000 : 5_000,
  },
});
