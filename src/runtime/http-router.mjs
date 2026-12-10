import { AppError } from '../shared/storage-utils.mjs';
import { sendCompressed } from './http-cache.mjs';

export function createHttpRouter() {
  const routes = new Map();
  function add(method, pathname, handler) {
    const key = `${method.toUpperCase()} ${pathname}`;
    if (routes.has(key)) throw new Error(`重复注册路由：${key}`);
    routes.set(key, handler);
    return router;
  }
  const router = {
    get: (pathname, handler) => add('GET', pathname, handler),
    post: (pathname, handler) => add('POST', pathname, handler),
    put: (pathname, handler) => add('PUT', pathname, handler),
    delete: (pathname, handler) => add('DELETE', pathname, handler),
    route: (methods, pathname, handler) => {
      for (const method of methods) add(method, pathname, handler);
      return router;
    },
    match(method, pathname) {
      return routes.get(`${String(method || 'GET').toUpperCase()} ${pathname}`) || null;
    },
    async dispatch(context) {
      const handler = router.match(context.req.method, context.url.pathname);
      if (!handler) return false;
      await handler(context);
      return true;
    },
    list() {
      return [...routes.keys()];
    },
  };
  return router;
}

export async function readJsonBody(req, maxBytes = 32_000_000) {
  req.setEncoding('utf8');
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (Buffer.byteLength(data) > maxBytes) throw new AppError('内容过大', 413);
  }
  try {
    return JSON.parse(data);
  } catch {
    throw new AppError('请求格式无效');
  }
}

export function sendJson(res, status, data, { cacheControl = 'no-store', etag = null } = {}) {
  const serializing = performance.now();
  const payload = JSON.stringify(data);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
    ...(etag ? { ETag: etag } : {}),
  };
  if (typeof res.startedAt === 'number') {
    headers['Server-Timing'] =
      `read;dur=${(serializing - res.startedAt).toFixed(1)}, serialize;dur=${(performance.now() - serializing).toFixed(1)}`;
  }
  sendCompressed(res.req, res, status, payload, headers);
}
