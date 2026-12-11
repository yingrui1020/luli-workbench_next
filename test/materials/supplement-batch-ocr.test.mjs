import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('supplement_source.run_ocr_batch invokes OCR worker once for multiple images and deduplicates paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-batch-ocr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const counterFile = join(dir, 'calls.log');
  const mockBin = join(dir, 'mock-ocr');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env python3
import json, pathlib, sys
with open(${JSON.stringify(counterFile)}, 'a', encoding='utf-8') as f:
    f.write(str(len(sys.argv) - 1) + '\\n')
for p in sys.argv[1:]:
    name = pathlib.Path(p).name
    lines = [] if 'tiny' in name else [{'text': 'text-' + name, 'confidence': 0.99, 'box': [0, 0, 1, 1]}]
    print(json.dumps({'path': p, 'ok': True, 'method': 'MockOCR', 'lines': lines}))
`
  );
  chmodSync(mockBin, 0o755);

  const imgA = join(dir, 'a.png');
  const imgB = join(dir, 'b.png');
  const imgTiny = join(dir, 'tiny.png');
  for (const p of [imgA, imgB, imgTiny]) writeFileSync(p, 'fake');

  const script = `
import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'scripts', 'collectors'))})
import supplement_source as s
items = [
    {'id': '1', 'type': 'img', 'asset': 'a.png', 'version': 'va', 'width': 400, 'height': 300},
    {'id': '2', 'type': 'img', 'asset': 'a.png', 'version': 'va', 'width': 400, 'height': 300},
    {'id': '3', 'type': 'img', 'asset': 'b.png', 'version': 'vb', 'width': 400, 'height': 300},
    {'id': '4', 'type': 'img', 'asset': 'tiny.png', 'version': 'vt', 'width': 32, 'height': 32},
]
entries = [
    (items[0], pathlib.Path(${JSON.stringify(imgA)}), 'err'),
    (items[1], pathlib.Path(${JSON.stringify(imgA)}), 'err'),
    (items[2], pathlib.Path(${JSON.stringify(imgB)}), 'err'),
    (items[3], pathlib.Path(${JSON.stringify(imgTiny)}), 'err'),
]
s.run_ocr_batch(entries, binary=${JSON.stringify(mockBin)})
print(json.dumps(items, ensure_ascii=False))
`;

  const output = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  const parsed = JSON.parse(output);
  const calls = readFileSync(counterFile, 'utf8').trim().split('\n');

  // 4 entries with 3 unique paths must invoke the OCR binary exactly ONCE with 3 paths
  assert.deepEqual(calls, ['3']);
  assert.equal(parsed[0].ocr.method, 'MockOCR');
  assert.equal(parsed[0].ocr.lines[0].text, 'text-a.png');
  assert.equal(parsed[1].ocr.lines[0].text, 'text-a.png');
  assert.equal(parsed[2].ocr.lines[0].text, 'text-b.png');
  assert.equal(parsed[3].decorative, true);
});

test('supplement_source.run_ocr_batch splits large batches into bounded chunks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-chunk-ocr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const counterFile = join(dir, 'calls.log');
  const mockBin = join(dir, 'mock-ocr');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env python3
import json, pathlib, sys
with open(${JSON.stringify(counterFile)}, 'a', encoding='utf-8') as f:
    f.write(str(len(sys.argv) - 1) + '\\n')
for p in sys.argv[1:]:
    name = pathlib.Path(p).name
    print(json.dumps({'path': p, 'ok': True, 'method': 'MockOCR', 'lines': [{'text': name, 'confidence': 0.99, 'box': [0, 0, 1, 1]}]}), flush=True)
`
  );
  chmodSync(mockBin, 0o755);

  const paths = [];
  for (let i = 0; i < 5; i++) {
    const p = join(dir, `img-${i}.png`);
    writeFileSync(p, 'fake');
    paths.push(p);
  }
  const script = `
import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'scripts', 'collectors'))})
import supplement_source as s
paths = ${JSON.stringify(paths)}
items = [{'id': str(i), 'type': 'img', 'asset': f'img-{i}.png', 'version': f'v{i}', 'width': 300, 'height': 200} for i in range(len(paths))]
entries = [(items[i], pathlib.Path(paths[i]), 'err') for i in range(len(paths))]
s.run_ocr_batch(entries, binary=${JSON.stringify(mockBin)}, chunk_size=2)
print(json.dumps(items, ensure_ascii=False))
`;
  const output = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  const parsed = JSON.parse(output);
  const calls = readFileSync(counterFile, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['2', '2', '1']);
  assert.equal(
    parsed.every((item, i) => item.ocr?.lines?.[0]?.text === `img-${i}.png`),
    true
  );
});
