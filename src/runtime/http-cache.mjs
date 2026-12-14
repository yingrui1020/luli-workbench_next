import { createHash } from 'node:crypto';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { browserModuleFiles } from './browser-modules.mjs';
import { WORKBENCH_STATIC_ASSETS } from './static-assets.mjs';

export function selectEncoding(acceptEncoding) {
  const header = String(acceptEncoding || '').toLowerCase();
  if (!header) return null;
  const accepts = name => {
    const match = header.match(new RegExp(`(?:^|,|\\s)${name}(?:\\s*;\\s*q=([0-9.]+))?`));
    if (!match) return false;
    return match[1] === undefined ? true : Number(match[1]) > 0;
  };
  if (accepts('br')) return 'br';
  if (accepts('gzip')) return 'gzip';
  return null;
}

export function compressBuffer(buf, encoding, { quality = 4 } = {}) {
  if (encoding === 'br') {
    return brotliCompressSync(buf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality },
    });
  }
  if (encoding === 'gzip') return gzipSync(buf, { level: 6 });
  return buf;
}

function normalizeTag(tag) {
  return String(tag || '')
    .trim()
    .replace(/^W\//i, '');
}

export function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const raw = String(ifNoneMatch).trim();
  if (raw === '*') return true;
  const target = normalizeTag(etag);
  return raw
    .split(',')
    .map(part => normalizeTag(part))
    .some(candidate => candidate && candidate === target);
}

function withVaryAcceptEncoding(headers) {
  const out = { ...headers };
  const varyKey = Object.keys(out).find(key => key.toLowerCase() === 'vary');
  if (!varyKey) {
    out.Vary = 'Accept-Encoding';
  } else if (!String(out[varyKey]).toLowerCase().includes('accept-encoding')) {
    out[varyKey] = `${out[varyKey]}, Accept-Encoding`;
  }
  return out;
}

export function checkNotModified(req, res, etag, extraHeaders = {}) {
  if (!etag || !etagMatches(req?.headers?.['if-none-match'], etag)) return false;
  res.writeHead(304, withVaryAcceptEncoding({ ...extraHeaders, ETag: etag }));
  res.end();
  return true;
}

export function sendCompressed(
  req,
  res,
  status,
  body,
  headers = {},
  { minBytes = 1024, quality = 4 } = {}
) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  const outHeaders = withVaryAcceptEncoding(headers);
  const encoding =
    raw.length >= minBytes ? selectEncoding(req?.headers?.['accept-encoding']) : null;
  let payload = raw;
  if (encoding) {
    const compressed = compressBuffer(raw, encoding, { quality });
    if (compressed.length < raw.length) {
      payload = compressed;
      outHeaders['Content-Encoding'] = encoding;
    }
  }
  outHeaders['Content-Length'] = payload.length;
  res.writeHead(status, outHeaders);
  res.end(payload);
}

export function computeBootAssetHash(baseDir, releaseSha = process.env.LULI_RELEASE_SHA || '') {
  const hash = createHash('sha256');
  if (releaseSha) hash.update(`release:${releaseSha}\n`);
  const probeFiles = ['public/materials.html'];
  // Every module cached by the browser must take part in the version, including lazy imports.
  for (const rel of new Set([
    ...browserModuleFiles,
    ...probeFiles,
    ...Object.values(WORKBENCH_STATIC_ASSETS).map(([file]) => 'public/' + file),
  ])) {
    const full = join(baseDir, rel);
    if (!existsSync(full)) continue;
    try {
      const stat = statSync(full);
      hash.update(`${rel}:${stat.size}:${Math.trunc(stat.mtimeMs)}\n`);
    } catch {
      // Ignore stat errors for missing/unreadable files.
    }
  }
  return hash.digest('hex').slice(0, 12);
}

export function stampHtmlAssets(html, version) {
  if (!version) return html;
  return String(html).replace(
    /(<(?:link|script)\b[^>]*?\b(?:href|src)=["'])(\/[^"'?#]+\.(?:css|mjs|js))(["'])/gi,
    // Module imports must match their preload URL, including the query string.
    (raw, prefix, path, quote) =>
      prefix.includes('modulepreload') ? raw : `${prefix}${path}?v=${version}${quote}`
  );
}

export function createStaticAssetResponder(
  baseDir,
  {
    defaultHeaders = {},
    cacheControl = 'public, max-age=300',
    htmlCacheControl = 'no-cache',
    immutableCacheControl = 'public, max-age=31536000, immutable',
    assetVersion = null,
    minBytes = 1024,
  } = {}
) {
  const cache = new Map();
  const bootHash = assetVersion ?? computeBootAssetHash(baseDir);
  return function sendStaticAsset(req, res, relativePath, contentType) {
    const fullPath = join(baseDir, relativePath);
    const stat = statSync(fullPath);
    const isHtml = contentType === 'text/html';
    let entry = cache.get(fullPath);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      let raw = readFileSync(fullPath);
      if (isHtml && bootHash) {
        raw = Buffer.from(stampHtmlAssets(raw.toString('utf8'), bootHash), 'utf8');
      }
      const etag = `W/"${raw.length.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}${isHtml && bootHash ? '-' + bootHash : ''}"`;
      entry = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        etag,
        raw,
        br: null,
        gzip: null,
      };
      cache.set(fullPath, entry);
    }
    const reqUrl = String(req?.url || '');
    const isVersioned =
      !isHtml &&
      (/[?&]v=[A-Za-z0-9._-]+/.test(reqUrl) ||
        reqUrl.startsWith('/assets/') ||
        reqUrl.startsWith('/vendor/') ||
        reqUrl.startsWith('/materials/assets/vendor/'));
    const effectiveCacheControl = isHtml
      ? htmlCacheControl
      : isVersioned
        ? immutableCacheControl
        : cacheControl;
    const baseHeaders = {
      ...defaultHeaders,
      'Content-Type': `${contentType}; charset=utf-8`,
      'Cache-Control': effectiveCacheControl,
      ETag: entry.etag,
    };
    if (checkNotModified(req, res, entry.etag, baseHeaders)) return;
    const headers = withVaryAcceptEncoding(baseHeaders);
    const encoding =
      entry.raw.length >= minBytes ? selectEncoding(req?.headers?.['accept-encoding']) : null;
    let payload = entry.raw;
    if (encoding === 'br') {
      if (!entry.br) entry.br = compressBuffer(entry.raw, 'br', { quality: 6 });
      if (entry.br.length < entry.raw.length) {
        payload = entry.br;
        headers['Content-Encoding'] = 'br';
      }
    } else if (encoding === 'gzip') {
      if (!entry.gzip) entry.gzip = compressBuffer(entry.raw, 'gzip');
      if (entry.gzip.length < entry.raw.length) {
        payload = entry.gzip;
        headers['Content-Encoding'] = 'gzip';
      }
    }
    headers['Content-Length'] = payload.length;
    res.writeHead(200, headers);
    res.end(payload);
  };
}

export function createResponseMemo(maxEntries = 16) {
  const entries = new Map();
  return async function sendMemoizedJson(
    req,
    res,
    { key, etag, cacheControl = 'private, no-cache', minBytes = 1024, compute }
  ) {
    const startedAt = typeof res.startedAt === 'number' ? res.startedAt : performance.now();
    const baseHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      ETag: etag,
    };
    if (checkNotModified(req, res, etag, baseHeaders)) return;
    let entry = entries.get(key);
    let serializeDur = 0;
    if (!entry || entry.etag !== etag) {
      const data = await compute();
      const serializing = performance.now();
      const raw = Buffer.from(JSON.stringify(data), 'utf8');
      serializeDur = performance.now() - serializing;
      entry = { etag, raw, br: null, gzip: null };
      if (entries.has(key)) entries.delete(key);
      else if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
      entries.set(key, entry);
    } else {
      entries.delete(key);
      entries.set(key, entry);
    }
    const headers = withVaryAcceptEncoding(baseHeaders);
    const encoding =
      entry.raw.length >= minBytes ? selectEncoding(req?.headers?.['accept-encoding']) : null;
    let payload = entry.raw;
    if (encoding === 'br') {
      if (!entry.br) entry.br = compressBuffer(entry.raw, 'br', { quality: 4 });
      if (entry.br.length < entry.raw.length) {
        payload = entry.br;
        headers['Content-Encoding'] = 'br';
      }
    } else if (encoding === 'gzip') {
      if (!entry.gzip) entry.gzip = compressBuffer(entry.raw, 'gzip');
      if (entry.gzip.length < entry.raw.length) {
        payload = entry.gzip;
        headers['Content-Encoding'] = 'gzip';
      }
    }
    headers['Content-Length'] = payload.length;
    headers['Server-Timing'] =
      `read;dur=${Math.max(0, performance.now() - startedAt - serializeDur).toFixed(1)}, serialize;dur=${serializeDur.toFixed(1)}`;
    res.writeHead(200, headers);
    res.end(payload);
  };
}
