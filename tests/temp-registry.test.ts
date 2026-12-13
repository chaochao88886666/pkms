/**
 * 阶段 13：临时资源登记制自测——清理只删登记项，未登记目录不受影响；
 * 用例内故意失败的清理路径由 setup 的 afterAll 兜底（见 docs/10）。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupTempDirs, makeTempDir, registeredTempDirs } from './temp-registry.js';

describe('临时资源登记制', () => {
  it('makeTempDir 登记后 cleanupTempDirs 只删除登记项', () => {
    const mine = makeTempDir('pkms-reg-');
    writeFileSync(join(mine, 'x.db'), '虚构');
    const foreign = mkdtempSync(join(tmpdir(), 'pkms-reg-foreign-'));
    writeFileSync(join(foreign, 'keep.txt'), '未登记，不得删除');
    expect(registeredTempDirs()).toContain(mine);
    cleanupTempDirs();
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(foreign)).toBe(true); // 未登记者不按前缀/通配清理
    // 本用例的善后：明确删除自己裸建的对照目录（非登记制职责）
    rmSync(foreign, { recursive: true, force: true });
  });

  it('重复清理幂等：登记表已清空时再清理不报错', () => {
    cleanupTempDirs();
    expect(registeredTempDirs()).toEqual([]);
    cleanupTempDirs();
  });
});
