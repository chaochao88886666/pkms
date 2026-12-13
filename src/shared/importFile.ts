/**
 * 导入请求体落盘引用（阶段 16，F-03 流式解析）：HTTP 层把导入端点的
 * 请求体流式写到临时文件后，以此标记对象作为 ctx.body 交给路由，
 * 路由据此走 DataService 的文件通道；分发结束后由 HTTP 层删除该文件。
 * 一般端点不产生此对象（仍走内存 JSON 通道）。
 */
export class ImportFileRef {
  constructor(readonly path: string) {}
}
