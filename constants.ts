/** 全局上限与常量（与 docs/03-architecture.md §3.7、docs/04-data-model.md 对齐）。 */

export const LIMITS = {
  /** 请求体上限：1 MB（一般端点） */
  bodyBytes: 1_048_576,
  /**
   * 导入端点专属请求体上限：64 MB（阶段 16，F-03 流式解析）。
   * 导入请求体先流式落盘再逐条解析，内存不随之膨胀；此上限只作磁盘
   * 兜底——覆盖 docs/02 画像 20,000 篇的合法导出（约 20MB 级）并留 3 倍余量。
   */
  importBodyBytes: 67_108_864,
  titleMax: 200,
  noteBodyMax: 100_000,
  tagNameMax: 50,
  tagsPerNoteMax: 20,
  searchQueryMax: 200,
  pageSizeDefault: 50,
  pageSizeMax: 100,
} as const;

/** 默认监听端口（阶段 6 待办 T1 在此落定，可用环境变量 PKMS_PORT 覆盖）。 */
export const DEFAULT_PORT = 8765;
/** 未指定 PKMS_PORT 时，端口被占用最多向后顺延尝试的个数。 */
export const PORT_SCAN_RANGE = 10;
/** 仅允许绑定的主机。 */
export const BIND_HOST = '127.0.0.1';
/** 允许的 Host 头主机名（防 DNS rebinding，见架构 §3.7）。 */
export const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost']);
/** 写请求必须携带的自定义头（防 CSRF，见架构 §3.7）。 */
export const CSRF_HEADER = 'x-pkms-request';
