import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../shared/storage-utils.mjs';

const materialFilePath =
  /^\/v1\/(?:material\/(?:asset|avatar)|people\/avatar|contacts\/avatar|chats\/avatar)\?/;

export class DataClient {
  constructor({ url, root }) {
    const address = new URL(url);
    if (
      address.protocol !== 'http:' ||
      address.hostname !== '127.0.0.1' ||
      address.username ||
      address.password ||
      address.pathname !== '/' ||
      address.search ||
      address.hash
    )
      throw Error('资料服务须使用本机回环地址');
    this.url = address.origin;
    this.root = root;
  }
  async request(path, input) {
    const timeout =
      path === '/v1/organization/voice'
        ? 16 * 60 * 1000
        : path.includes('refresh')
          ? 31 * 60 * 1000
          : path.includes('/freeze') || path.includes('/changes')
            ? 180000
            : 60000;
    const retryable =
      input === undefined ||
      path.includes('/freeze') ||
      path.includes('/changes') ||
      path.includes('/catalog');
    let response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetch(this.url + path, {
          method: input === undefined ? 'GET' : 'POST',
          headers: {
            Authorization:
              'Bearer ' + readFileSync(join(this.root, 'runtime', 'service-token'), 'utf8').trim(),
            'Content-Type': 'application/json',
          },
          body: input === undefined ? undefined : JSON.stringify(input),
          redirect: 'error',
          signal: AbortSignal.timeout(timeout),
        });
        break;
      } catch {
        if (!retryable || attempt >= 1)
          throw new AppError('本地资料服务暂不可用，请检查服务状态', 503);
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
    const result = await response.json();
    if (!response.ok) throw new AppError(result.error || '资料服务操作未完成', response.status);
    return result;
  }
  async file(path) {
    if (!materialFilePath.test(path)) throw new AppError('附件读取路径无效');
    const response = await fetch(this.url + path, {
      headers: {
        Authorization:
          'Bearer ' + readFileSync(join(this.root, 'runtime', 'service-token'), 'utf8').trim(),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new AppError(result?.error || '附件读取失败', response.status);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) throw new AppError('附件超过读取容量');
      chunks.push(Buffer.from(chunk));
    }
    return { bytes: Buffer.concat(chunks), mime: response.headers.get('content-type') };
  }
  async humanRequest(path, input) {
    // The workbench must validate its own browser CSRF session before using this bridge.
    if (!path.startsWith('/v1/')) throw new AppError('资料页面接口无效');
    let sessionResponse, response;
    try {
      sessionResponse = await fetch(this.url + '/materials/api/session', {
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const { session } = await sessionResponse.json();
      response = await fetch(this.url + path.replace('/v1/', '/materials/api/'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Luli-Data-Session': session },
        body: JSON.stringify(input),
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      });
    } catch {
      throw new AppError('本地资料服务暂不可用，请检查服务状态', 503);
    }
    const result = await response.json();
    if (!response.ok) throw new AppError(result.error || '资料操作未完成', response.status);
    return result;
  }
  async assetResponse(path, range) {
    if (!materialFilePath.test(path)) throw new AppError('附件读取路径无效');
    try {
      return await fetch(this.url + path, {
        headers: {
          Authorization:
            'Bearer ' + readFileSync(join(this.root, 'runtime', 'service-token'), 'utf8').trim(),
          ...(range ? { Range: range } : {}),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      });
    } catch {
      throw new AppError('本地资料服务暂不可用，请检查服务状态', 503);
    }
  }
}
