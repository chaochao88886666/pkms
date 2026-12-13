/**
 * 测试临时资源登记制（阶段 13）：所有测试临时目录必须经 makeTempDir 创建并登记，
 * 清理只删除登记表中的确切路径——不按前缀/通配符扫描删除，杜绝误删未登记资源。
 * 清理时机三层：① vitest setup 的 afterAll（每文件收尾，失败/超时用例也执行）；
 * ② 各测试文件自身的 afterEach/afterAll 显式清理（保留原有调用点）；
 * ③ process exit 兜底（worker 异常退出时同步删除已登记项）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

const registered = new Set<string>();

function assertInTmpDir(dir: string): void {
  const root = tmpdir();
  if (dir !== root && !dir.startsWith(root + sep)) {
    throw new Error(`拒绝登记系统临时目录之外的路径：${dir}`);
  }
}

/** 创建并登记一个临时目录（前缀仅作可读标识，如 'pkms-data-'）。 */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  assertInTmpDir(dir);
  registered.add(dir);
  return dir;
}

/** 登记一个已存在的临时目录（供不经 makeTempDir 创建的场景兜底）。 */
export function registerTempDir(dir: string): void {
  assertInTmpDir(dir);
  registered.add(dir);
}

/** 当前已登记、尚未清理的目录（测试/观测用）。 */
export function registeredTempDirs(): readonly string[] {
  return [...registered];
}

/** 删除全部已登记目录并清空登记表；未登记的路径绝不触碰。 */
export function cleanupTempDirs(): void {
  for (const dir of registered) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 单个删除失败不阻断其余清理；残留会由测试前后清单对比暴露
    }
  }
  registered.clear();
}

// 进程退出兜底：afterAll 无法执行（worker 被杀/硬超时）时同步删除已登记项。
process.on('exit', () => {
  for (const dir of registered) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 退出阶段忽略清理失败
    }
  }
});
