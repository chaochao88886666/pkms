/**
 * 端口策略（阶段 6 待办 T1 落定，见 docs/03-architecture.md §3.7）：
 * - 设置了 PKMS_PORT（exact 模式）：只绑该端口，被占用 → 明确报错，绝不顺延；
 * - 未设置（scan 模式）：从默认端口起向后顺延最多 PORT_SCAN_RANGE 个，
 *   最终端口由调用方记录并告知用户（main.ts 输出日志），不静默。
 */
import { createServer } from 'node:net';
import { BIND_HOST, PORT_SCAN_RANGE } from '../shared/constants.js';

export class PortInUseError extends Error {
  readonly port: number;
  constructor(port: number) {
    super(`端口 ${port} 已被占用`);
    this.name = 'PortInUseError';
    this.port = port;
  }
}

export class PortConfigError extends Error {
  constructor(raw: string) {
    super(`PKMS_PORT 不合法：${JSON.stringify(raw)}（应为 1–65535 的整数）`);
    this.name = 'PortConfigError';
  }
}

function probeFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, BIND_HOST, () => {
      srv.close(() => resolve(true));
    });
  });
}

export interface ResolvedPort {
  port: number;
  /** 是否顺延到了非首选端口 */
  shifted: boolean;
}

export async function resolvePort(preferred: number, mode: 'exact' | 'scan'): Promise<ResolvedPort> {
  if (mode === 'exact') {
    if (await probeFree(preferred)) return { port: preferred, shifted: false };
    throw new PortInUseError(preferred);
  }
  for (let offset = 0; offset <= PORT_SCAN_RANGE; offset++) {
    const candidate = preferred + offset;
    if (candidate > 65535) break;
    if (await probeFree(candidate)) {
      return { port: candidate, shifted: offset > 0 };
    }
  }
  throw new PortInUseError(preferred);
}

/** 解析 PKMS_PORT 环境变量；未设置返回 null，非法值抛 PortConfigError。 */
export function parseEnvPort(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  if (!/^\d+$/.test(raw)) throw new PortConfigError(raw);
  const n = Number(raw);
  if (n < 1 || n > 65535) throw new PortConfigError(raw);
  return n;
}
