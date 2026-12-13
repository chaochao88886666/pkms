/**
 * 增量 JSON 原始值扫描器（阶段 16，F-03 流式解析基础设施）。
 * 在文本块流之上逐字符扫描，每次只把「一个完整的 JSON 值」的原始文本
 * 交给调用方（调用方再对单个条目做 JSON.parse 与校验），不构建整棵
 * 对象树：解析期内存由单值上限封顶，与文档总大小无关。
 * 结构错误 / 流中途结束 / 单值超限一律抛 VALIDATION_ERROR（400），
 * 错误信息不回显文档内容。零新增依赖，仅用语言内建能力。
 */
import { AppError } from '../shared/errors.js';

const WS = new Set([' ', '\t', '\n', '\r']);

export function malformedJson(): AppError {
  return new AppError('VALIDATION_ERROR', '导入文档不是合法 JSON 或结构不完整');
}

/** 把一段原始 JSON 文本解析为值；失败统一收敛为 VALIDATION_ERROR。 */
export function parseRawJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw malformedJson();
  }
}

export class JsonScanner {
  private buf = '';
  private pos = 0;
  private eof = false;
  private readonly iter: AsyncIterator<string>;

  constructor(source: AsyncIterable<string>) {
    this.iter = source[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.pos > 0) {
      this.buf = this.buf.slice(this.pos);
      this.pos = 0;
    }
    if (this.eof) return this.buf.length > 0;
    const next = await this.iter.next();
    if (next.done === true) {
      this.eof = true;
      return this.buf.length > 0;
    }
    this.buf += next.value;
    return true;
  }

  /** 当前字符（不消费）；流结束返回 null。 */
  async peek(): Promise<string | null> {
    while (this.pos >= this.buf.length) {
      if (!(await this.fill())) return null;
    }
    return this.buf.charAt(this.pos);
  }

  /** 消费并返回当前字符；流结束返回 null。 */
  async take(): Promise<string | null> {
    const c = await this.peek();
    if (c !== null) this.pos += 1;
    return c;
  }

  async skipWs(): Promise<void> {
    let c = await this.peek();
    while (c !== null && WS.has(c)) {
      this.pos += 1;
      c = await this.peek();
    }
  }

  /** 跳过空白后要求下一个字符为 ch，否则结构错误。 */
  async expect(ch: string): Promise<void> {
    await this.skipWs();
    const c = await this.take();
    if (c !== ch) throw malformedJson();
  }

  /** 跳过空白后若下一个字符为 ch 则消费并返回 true。 */
  async tryTake(ch: string): Promise<boolean> {
    await this.skipWs();
    if ((await this.peek()) === ch) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  /** 读取对象成员名（JSON 字符串）并返回解码后的字符串。 */
  async readKey(): Promise<string> {
    const raw = await this.readRawValue(4096);
    const v = parseRawJson(raw);
    if (typeof v !== 'string') throw malformedJson();
    return v;
  }

  /**
   * 读取一个完整 JSON 值的原始文本（对象/数组/字符串/数字/字面量）。
   * 原始文本长度超过 maxChars → VALIDATION_ERROR（单值上限，内存封顶）。
   */
  async readRawValue(maxChars: number): Promise<string> {
    await this.skipWs();
    const first = await this.peek();
    if (first === null) throw malformedJson();
    let raw = '';
    const push = (c: string): void => {
      raw += c;
      if (raw.length > maxChars) {
        throw new AppError('VALIDATION_ERROR', '导入文档单个条目过大');
      }
    };
    if (first === '"') {
      push((await this.take()) as string);
      for (;;) {
        const c = await this.take();
        if (c === null) throw malformedJson();
        push(c);
        if (c === '\\') {
          const esc = await this.take();
          if (esc === null) throw malformedJson();
          push(esc);
        } else if (c === '"') {
          return raw;
        }
      }
    }
    if (first === '{' || first === '[') {
      let depth = 0;
      let inStr = false;
      for (;;) {
        const c = await this.take();
        if (c === null) throw malformedJson();
        push(c);
        if (inStr) {
          if (c === '\\') {
            const esc = await this.take();
            if (esc === null) throw malformedJson();
            push(esc);
          } else if (c === '"') {
            inStr = false;
          }
          continue;
        }
        if (c === '"') inStr = true;
        else if (c === '{' || c === '[') depth += 1;
        else if (c === '}' || c === ']') {
          depth -= 1;
          if (depth === 0) return raw;
        }
      }
    }
    // 标量（数字 / true / false / null / 其他非法起始）：读到分隔符为止，合法性由 JSON.parse 判定
    for (;;) {
      const c = await this.peek();
      if (c === null || WS.has(c) || c === ',' || c === '}' || c === ']') return raw;
      push((await this.take()) as string);
    }
  }
}
