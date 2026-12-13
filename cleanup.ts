/** Web 组件测试公共设置：每个用例后卸载已渲染组件，避免跨用例 DOM 残留。 */
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
});
