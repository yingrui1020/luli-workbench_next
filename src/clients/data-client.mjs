import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../shared/storage-utils.mjs';

const materialFilePath =
  /^\/v1\/(?:material\/(?:asset|avatar)|people\/avatar|contacts\/avatar|chats\/avatar)\?/;
const DEFAULT_RETRY_DELAYS = [600, 1600, 3500];
const TRANSIENT_HTTP_STATUS = new Set([502, 503, 504]);
const AUTH_RETRY_STATUS = new Set([401, 403]);

export function isRetryableDataPath(path, input) {
  if (input === undefined) return true;
  const pathname = String(path || '').split('?')[0];
  return (
    pathname === '/v1/consumer' ||
    pathname.startsWith('/v1/consumer/') ||
    pathname === '/v1/org/directory' ||
    pathname === '/v1/org/context' ||
    pathname === '/v1/org/graph' ||
    pathname === '/v1/org/options' ||
    pathname.startsWith('/v1/library') ||
    pathname.startsWith('/v1/freeze') ||
    pathname.startsWith('/v1/changes') ||
    pathname.startsWith('/v1/catalog') ||
    path.includes('/freeze') ||
    path.includes('/changes') ||
    path.includes('/catalog')
  );
}

export class DataClient {
  #cachedToken = null;

  constructor({ url, root, retryDelays = DEFAULT_RETRY_DELAYS }) {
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
    this.retryDelays = Array.isArray(retryDelays) ? retryDelays : DEFAULT_RETRY_DELAYS;
  }

  #serviceToken(forceReload = false) {
    if (!forceReload && this.#cachedToken) return this.#cachedToken;
    this.#cachedToken = readFileSync(join(this.root, 'runtime', 'service-token'), 'utf8').trim();
    return this.#cachedToken;
  }

  async #fetchWithRetry(path, buildOptions, { retryable, timeout }) {
    const maxRetries = retryable ? this.retryDelays.length : 0;
    let authRetried = false;
    let attempt = 0;
    while (true) {
      let response;
      try {
        const token = this.#serviceToken(false);
        const options = buildOptions(token);
        response = await fetch(this.url + path, {
          ...options,
          redirect: 'error',
          signal: AbortSignal.timeout(timeout),
        });
      } catch {
        if (attempt >= maxRetries) throw new AppError('本地资料服务暂不可用，请检查服务状态', 503);
        const waitMs = this.retryDelays[attempt] ?? 0;
        attempt++;
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
      }
      if (AUTH_RETRY_STATUS.has(response.status) && !authRetried) {
        authRetried = true;
        try {
          this.#serviceToken(true);
          continue;
        } catch {
          return response;
        }
      }
      if (retryable && TRANSIENT_HTTP_STATUS.has(response.status) && attempt < maxRetries) {
        await response.arrayBuffer().catch(() => {});
        const waitMs = this.retryDelays[attempt] ?? 0;
        attempt++;
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
      }
      return response;
    }
  }

  async request(path, input) {
    const timeout =
      path === '/v1/organization/voice'
        ? 16 * 60 * 1000
        : path.includes('refresh')
          ? 31 * 60 * 1000
          : path.includes('/freeze') ||
              path.includes('/changes') ||
              path.includes('/consumer/manifest')
            ? 180000
            : 60000;
    const retryable = isRetryableDataPath(path, input);
    const maxBodyRetries = retryable ? this.retryDelays.length : 0;
    for (let bodyAttempt = 0; ; bodyAttempt++) {
      const response = await this.#fetchWithRetry(
        path,
        token => ({
          method: input === undefined ? 'GET' : 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
          },
          body: input === undefined ? undefined : JSON.stringify(input),
        }),
        { retryable, timeout }
      );
      let result;
      try {
        result = await response.json();
      } catch {
        if (!response.ok) throw new AppError('资料服务操作未完成', response.status);
        if (bodyAttempt >= maxBodyRetries) throw new AppError('本地资料服务响应中断，请重试', 503);
        const waitMs = this.retryDelays[bodyAttempt] ?? 0;
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
      }
      if (!response.ok) throw new AppError(result?.error || '资料服务操作未完成', response.status);
      return result;
    }
  }

  async file(path) {
    if (!materialFilePath.test(path)) throw new AppError('附件读取路径无效');
    const maxRetries = this.retryDelays.length;
    let attempt = 0;
    while (true) {
      const response = await this.#fetchWithRetry(
        path,
        token => ({
          headers: { Authorization: 'Bearer ' + token },
        }),
        { retryable: true, timeout: 60000 }
      );
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new AppError(result?.error || '附件读取失败', response.status);
      }
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 20 * 1024 * 1024) throw new AppError('附件超过读取容量');
          chunks.push(Buffer.from(chunk));
        }
        return { bytes: Buffer.concat(chunks), mime: response.headers.get('content-type') };
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (attempt >= maxRetries) throw new AppError('本地资料服务暂不可用，请检查服务状态', 503);
        const waitMs = this.retryDelays[attempt] ?? 0;
        attempt++;
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    }
  }

  async humanRequest(path, input) {
    // The workbench must validate its own browser CSRF session before using this bridge.
    if (!path.startsWith('/v1/')) throw new AppError('资料页面接口无效');
    let sessionResponse, response;
    try {
      const service = { Authorization: 'Bearer ' + this.#serviceToken(true) };
      sessionResponse = await fetch(this.url + '/materials/api/session', {
        headers: service,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const { session } = await sessionResponse.json();
      response = await fetch(this.url + path.replace('/v1/', '/materials/api/'), {
        method: 'POST',
        headers: { ...service, 'Content-Type': 'application/json', 'X-Luli-Data-Session': session },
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
    return this.#fetchWithRetry(
      path,
      token => ({
        headers: {
          Authorization: 'Bearer ' + token,
          ...(range ? { Range: range } : {}),
        },
      }),
      { retryable: true, timeout: 60000 }
    );
  }
}
