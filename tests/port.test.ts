import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { parseEnvPort, PortConfigError, PortInUseError, resolvePort } from '../src/server/port.js';

/** T1 端口策略测试：全部使用系统分配的临时端口，结束后释放，不占用固定端口。 */

let blocker: Server | null = null;

async function occupyEphemeral(): Promise<number> {
  blocker = createServer();
  await new Promise<void>((resolve) => blocker?.listen(0, '127.0.0.1', resolve));
  const addr = blocker.address();
  if (addr === null || typeof addr === 'string') throw new Error('no addr');
  return addr.port;
}

afterEach(async () => {
  if (blocker !== null) {
    await new Promise<void>((resolve) => blocker?.close(() => resolve()));
    blocker = null;
  }
});

describe('T1 端口策略', () => {
  it('exact 模式：端口被占用 → PortInUseError（不顺延）', async () => {
    const port = await occupyEphemeral();
    await expect(resolvePort(port, 'exact')).rejects.toBeInstanceOf(PortInUseError);
  });

  it('exact 模式：端口空闲 → 原样返回且 shifted=false', async () => {
    const port = await occupyEphemeral();
    // 先释放再用 exact 探测同一个端口
    await new Promise<void>((resolve) => blocker?.close(() => resolve()));
    blocker = null;
    const resolved = await resolvePort(port, 'exact');
    expect(resolved).toEqual({ port, shifted: false });
  });

  it('scan 模式：首选被占用 → 顺延到其他端口并标记 shifted=true', async () => {
    const port = await occupyEphemeral();
    const resolved = await resolvePort(port, 'scan');
    expect(resolved.port).not.toBe(port);
    expect(resolved.shifted).toBe(true);
  });

  it('scan 模式：首选空闲 → 不顺延', async () => {
    const port = await occupyEphemeral();
    await new Promise<void>((resolve) => blocker?.close(() => resolve()));
    blocker = null;
    const resolved = await resolvePort(port, 'scan');
    expect(resolved).toEqual({ port, shifted: false });
  });

  it('parseEnvPort：未设置返回 null，非法值抛 PortConfigError', () => {
    expect(parseEnvPort(undefined)).toBeNull();
    expect(parseEnvPort('')).toBeNull();
    expect(parseEnvPort('9000')).toBe(9000);
    expect(() => parseEnvPort('abc')).toThrow(PortConfigError);
    expect(() => parseEnvPort('0')).toThrow(PortConfigError);
    expect(() => parseEnvPort('65536')).toThrow(PortConfigError);
    expect(() => parseEnvPort('80.5')).toThrow(PortConfigError);
  });
});
