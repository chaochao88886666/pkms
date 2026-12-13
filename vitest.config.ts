import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    setupFiles: ['tests/setup-temp.ts'],
    environment: 'node',
    testTimeout: 15000,
    // 覆盖率（阶段 11）：仅在显式 --coverage 时启用；阈值验收见 docs/07，
    // 不在此用配置阈值拦截，以免与基线测量互相干扰；不排除任何源文件。
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts', 'web/src/**/*.ts', 'web/src/**/*.tsx'],
    },
  },
});
