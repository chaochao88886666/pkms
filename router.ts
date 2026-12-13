/**
 * 极简路由表（架构 D3：node:http 之上的薄路由）。
 * 路径模式支持 :param 段；未匹配路径 → NOT_FOUND，路径匹配但方法不符 → METHOD_NOT_ALLOWED。
 */
import { AppError } from '../shared/errors.js';

export interface RouteContext {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  method: string;
  path: string;
}

export interface RouteResult {
  status: number;
  body: unknown;
}

export type RouteHandler = (ctx: RouteContext) => Promise<RouteResult> | RouteResult;

interface Route {
  method: string;
  segments: string[];
  handler: RouteHandler;
}

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: RouteHandler): void {
    this.routes.push({ method: method.toUpperCase(), segments: splitPath(pattern), handler });
  }

  async dispatch(ctx: Omit<RouteContext, 'params'>): Promise<RouteResult> {
    const segments = splitPath(ctx.path);
    let pathMatched = false;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, segments);
      if (params === null) continue;
      pathMatched = true;
      if (route.method !== ctx.method.toUpperCase()) continue;
      return route.handler({ ...ctx, params });
    }
    if (pathMatched) throw new AppError('METHOD_NOT_ALLOWED');
    throw new AppError('NOT_FOUND');
  }
}

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

function matchSegments(pattern: string[], actual: string[]): Record<string, string> | null {
  if (pattern.length !== actual.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i];
    const a = actual[i];
    if (p === undefined || a === undefined) return null;
    if (p.startsWith(':')) {
      params[p.slice(1)] = decodeURIComponent(a);
    } else if (p !== a) {
      return null;
    }
  }
  return params;
}
