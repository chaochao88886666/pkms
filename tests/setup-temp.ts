/** Vitest 全局 setup（阶段 13）：每个测试文件结束后清理其登记的临时目录。 */
import { afterAll } from 'vitest';
import { cleanupTempDirs } from './temp-registry.js';

afterAll(() => {
  cleanupTempDirs();
});
