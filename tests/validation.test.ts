import { describe, expect, it } from 'vitest';
import { AppError } from '../src/shared/errors.js';
import { parseIdParam, rejectUnknownKeys, reqString } from '../src/shared/validate.js';
import {
  parseNoteCreate,
  parseNoteUpdate,
  parseSearchQuery,
  parseTagCreate,
} from '../src/api/schemas.js';

function expectValidation(fn: () => unknown): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('VALIDATION_ERROR');
    expect((err as AppError).httpStatus).toBe(400);
    return;
  }
  throw new Error('期望抛出 VALIDATION_ERROR，但没有抛错');
}

describe('validate 基础校验器', () => {
  it('reqString 修剪并返回', () => {
    expect(reqString({ t: '  abc  ' }, 't', { max: 10 })).toBe('abc');
  });
  it('reqString 拒绝非字符串与超长', () => {
    expectValidation(() => reqString({ t: 42 }, 't', { max: 10 }));
    expectValidation(() => reqString({ t: 'x'.repeat(11) }, 't', { max: 10 }));
  });
  it('rejectUnknownKeys 拒绝未知字段', () => {
    expectValidation(() => rejectUnknownKeys({ a: 1, b: 2 }, ['a'], 'body'));
  });
  it('parseIdParam 只接受正整数', () => {
    expect(parseIdParam('123')).toBe(123);
    expectValidation(() => parseIdParam('0'));
    expectValidation(() => parseIdParam('-3'));
    expectValidation(() => parseIdParam('1.5'));
    expectValidation(() => parseIdParam('abc'));
  });
});

describe('parseNoteCreate', () => {
  it('合法输入通过', () => {
    const out = parseNoteCreate({ title: ' 示例 ', body: '正文', tagNames: ['甲', '乙'] });
    expect(out.title).toBe('示例');
    expect(out.body).toBe('正文');
    expect(out.tagNames).toEqual(['甲', '乙']);
  });
  it('拒绝未知字段', () => {
    expectValidation(() => parseNoteCreate({ title: 'a', body: 'b', evil: 1 }));
  });
  it('拒绝超长标题与正文', () => {
    expectValidation(() => parseNoteCreate({ title: 'x'.repeat(201), body: 'b' }));
    expectValidation(() => parseNoteCreate({ title: 'a', body: 'x'.repeat(100_001) }));
  });
  it('拒绝标签数量超限与非对象', () => {
    expectValidation(() =>
      parseNoteCreate({ title: 'a', body: 'b', tagNames: Array.from({ length: 21 }, () => 't') }),
    );
    expectValidation(() => parseNoteCreate('not-an-object'));
    expectValidation(() => parseNoteCreate(null));
  });
});

describe('parseNoteUpdate', () => {
  it('必须提供 version', () => {
    expectValidation(() => parseNoteUpdate({ title: 'a' }));
    expect(parseNoteUpdate({ version: 3, title: 'a' }).version).toBe(3);
  });
  it('拒绝 version < 1', () => {
    expectValidation(() => parseNoteUpdate({ version: 0 }));
  });
});

describe('parseTagCreate', () => {
  it('合法输入与颜色格式', () => {
    expect(parseTagCreate({ name: '读书', color: '#A1b2C3' }).color).toBe('#A1b2C3');
    expectValidation(() => parseTagCreate({ name: '读书', color: 'red' }));
    expectValidation(() => parseTagCreate({ name: '  ' }));
    expectValidation(() => parseTagCreate({ name: 'x'.repeat(51) }));
  });
});

describe('parseSearchQuery', () => {
  it('q 必填、限长，limit 夹紧', () => {
    expect(parseSearchQuery(new URLSearchParams('q=园艺')).limit).toBe(50);
    expect(parseSearchQuery(new URLSearchParams('q=a&limit=999')).limit).toBe(100);
    expect(parseSearchQuery(new URLSearchParams('q=a&limit=0')).limit).toBe(1);
    expectValidation(() => parseSearchQuery(new URLSearchParams('')));
    expectValidation(() => parseSearchQuery(new URLSearchParams('q=a&limit=x')));
  });
});
