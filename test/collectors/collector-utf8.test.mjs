import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nativeCollector } from '../../src/materials/sync/native-collector.mjs';
import { releaseAssets } from '../../src/materials/sync/collection-assets.mjs';
import { startDataService } from '../../src/materials/store/data-service.mjs';

test('split UTF-8 output preserves exact Chinese original bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-utf8-'));
  mkdirSync(join(root, 'scripts', 'collectors'), { recursive: true });
  writeFileSync(
    join(root, 'scripts', 'collectors', 'capture_registered_source.py'),
    `import json,os,time\nv=json.dumps({'ok':True,'result':{'identity':'fixture','normalized':{'source':{},'blocks':[{'id':'one','text':'重点货盘，原文不能出现乱码。'}]},'assets':[]}},ensure_ascii=False).encode()\ni=v.index('重'.encode())+1\nos.write(1,v[:i]);time.sleep(0.03);os.write(1,v[i:])\n`
  );
  const result = await nativeCollector(root)({
    item: { source: { identity: 'fixture', kind: 'document' }, policy: {}, mode: 'full' },
  });
  try {
    assert.equal(result.normalized.blocks[0].text, '重点货盘，原文不能出现乱码。');
    assert.ok(!JSON.stringify(result).includes('�'));
  } finally {
    releaseAssets(result);
  }
});

test('split UTF-8 HTTP bodies preserve a long manual original exactly', async () => {
  const service = await startDataService({
    root: mkdtempSync(join(tmpdir(), 'luli-utf8-http-')),
    codeRoot: process.cwd(),
    automatic: false,
  });
  const original = '中文边界'.repeat(6000),
    bytes = Buffer.from(
      JSON.stringify({ requestId: 'unicode-body', title: 'fixture', text: original })
    ),
    split = bytes.indexOf(Buffer.from('中文边界')) + 1;
  try {
    const result = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: service.port,
          path: '/v1/source/manual',
          method: 'POST',
          headers: {
            Authorization:
              'Bearer ' +
              readFileSync(join(service.store.root, 'runtime/service-token'), 'utf8').trim(),
            'Content-Type': 'application/json',
          },
        },
        res => {
          res.setEncoding('utf8');
          let raw = '';
          res.on('data', chunk => (raw += chunk));
          res.on('end', () => {
            try {
              assert.equal(res.statusCode, 202, raw);
              resolve(JSON.parse(raw));
            } catch (error) {
              reject(error);
            }
          });
        }
      );
      req.on('error', reject);
      req.write(bytes.subarray(0, split));
      setTimeout(() => req.end(bytes.subarray(split)), 20);
    });
    const snapshot = service.store.readSnapshot(result.source.snapshotId);
    assert.equal(snapshot.blocks.map(block => block.text).join('\n'), original);
  } finally {
    await service.close();
  }
});
