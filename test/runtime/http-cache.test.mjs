import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createResponseMemo,
  createStaticAssetResponder,
  etagMatches,
  selectEncoding,
  sendCompressed,
  stampHtmlAssets,
} from '../../src/runtime/http-cache.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function rawGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

test('selectEncoding and etagMatches handle priorities and weak tags', () => {
  assert.equal(selectEncoding('gzip, deflate, br'), 'br');
  assert.equal(selectEncoding('br;q=0, gzip;q=0.8'), 'gzip');
  assert.equal(selectEncoding('identity'), null);
  assert.equal(etagMatches('W/"abc"', '"abc"'), true);
  assert.equal(etagMatches('"other", W/"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('*', '"anything"'), true);
  assert.equal(etagMatches('"nope"', '"abc"'), false);
});

test('sendCompressed negotiates brotli, gzip, and skips tiny payloads', async t => {
  const big = JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => `item-${i}-payload`) });
  const small = JSON.stringify({ ok: true });
  const server = http.createServer((req, res) => {
    sendCompressed(req, res, 200, req.url === '/small' ? small : big, {
      'Content-Type': 'application/json; charset=utf-8',
    });
  });
  const port = await listen(server);
  t.after(() => new Promise(r => server.close(r)));

  const brRes = await rawGet(port, '/big', { 'Accept-Encoding': 'gzip, br' });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.match(brRes.headers.vary, /Accept-Encoding/i);
  assert.equal(brotliDecompressSync(brRes.body).toString('utf8'), big);
  assert.ok(brRes.body.length < Buffer.byteLength(big) / 3);

  const gzRes = await rawGet(port, '/big', { 'Accept-Encoding': 'gzip' });
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gzRes.body).toString('utf8'), big);

  const smallRes = await rawGet(port, '/small', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(smallRes.headers['content-encoding'], undefined);
  assert.equal(smallRes.body.toString('utf8'), small);
});

test('static asset responder caches, compresses, stamps HTML version, and returns 304 on matching ETag', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-static-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const content = 'export const x = "' + 'hello-world-'.repeat(200) + '";\n';
  const html =
    '<!doctype html><html><head><link rel="stylesheet" href="/styles/tokens.css"></head><body><script type="module" src="/core/app.mjs"></script></body></html>';
  writeFileSync(join(dir, 'app.mjs'), content);
  writeFileSync(join(dir, 'index.html'), html);

  const sendStatic = createStaticAssetResponder(dir, { assetVersion: 'abc123def456' });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/') return sendStatic(req, res, 'index.html', 'text/html');
    sendStatic(req, res, 'app.mjs', 'text/javascript');
  });
  const port = await listen(server);
  t.after(() => new Promise(r => server.close(r)));

  const htmlRes = await rawGet(port, '/', { 'Accept-Encoding': 'identity' });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers['cache-control'], 'no-cache');
  const htmlBody = htmlRes.body.toString('utf8');
  assert.match(htmlBody, /\/styles\/tokens\.css\?v=abc123def456/);
  assert.match(htmlBody, /\/core\/app\.mjs\?v=abc123def456/);

  const first = await rawGet(port, '/app.mjs', { 'Accept-Encoding': 'br' });
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-encoding'], 'br');
  assert.ok(first.headers.etag);
  assert.equal(first.headers['cache-control'], 'public, max-age=300');
  assert.equal(brotliDecompressSync(first.body).toString('utf8'), content);

  const versioned = await rawGet(port, '/app.mjs?v=abc123def456', { 'Accept-Encoding': 'br' });
  assert.equal(versioned.status, 200);
  assert.equal(versioned.headers['cache-control'], 'public, max-age=31536000, immutable');

  const second = await rawGet(port, '/app.mjs', {
    'Accept-Encoding': 'br',
    'If-None-Match': first.headers.etag,
  });
  assert.equal(second.status, 304);
  assert.equal(second.body.length, 0);

  assert.equal(
    stampHtmlAssets('<link href="/a.css"><script src="/b.mjs?v=keep"></script>', 'v9'),
    '<link href="/a.css?v=v9"><script src="/b.mjs?v=keep"></script>'
  );
});

test('response memo skips compute on 304 and reuses compressed payload on repeat hits', async t => {
  let computes = 0;
  let currentEtag = 'W/"rev-1"';
  const memo = createResponseMemo(4);
  const server = http.createServer(async (req, res) => {
    await memo(req, res, {
      key: 'ops:knowledge',
      etag: currentEtag,
      compute: async () => {
        computes++;
        return { records: Array.from({ length: 100 }, (_, i) => ({ id: `r-${i}`, text: 'abc' })) };
      },
    });
  });
  const port = await listen(server);
  t.after(() => new Promise(r => server.close(r)));

  const r1 = await rawGet(port, '/ws', { 'Accept-Encoding': 'br' });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['content-encoding'], 'br');
  assert.equal(computes, 1);

  const r2 = await rawGet(port, '/ws', { 'Accept-Encoding': 'br' });
  assert.equal(r2.status, 200);
  assert.equal(computes, 1);

  const r3 = await rawGet(port, '/ws', { 'Accept-Encoding': 'br', 'If-None-Match': currentEtag });
  assert.equal(r3.status, 304);
  assert.equal(computes, 1);

  currentEtag = 'W/"rev-2"';
  const r4 = await rawGet(port, '/ws', { 'Accept-Encoding': 'br', 'If-None-Match': 'W/"rev-1"' });
  assert.equal(r4.status, 200);
  assert.equal(computes, 2);
});
