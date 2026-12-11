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

test('supplement_source.run_ocr_batch streams through one persistent --stdin worker and recovers from single-image failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-stream-ocr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const counterFile = join(dir, 'starts.log');
  const mockBin = join(dir, 'ocr_linux.py');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env python3
import json, pathlib, sys
with open(${JSON.stringify(counterFile)}, 'a', encoding='utf-8') as f:
    f.write(' '.join(sys.argv[1:]) + '\\n')
if sys.argv[1:] == ['--stdin']:
    for raw in sys.stdin:
        p = raw.strip()
        if not p:
            continue
        name = pathlib.Path(p).name
        if 'crash' in name:
            sys.exit(1)
        print(json.dumps({'path': p, 'ok': True, 'method': 'StreamOCR', 'lines': [{'text': 's-' + name, 'confidence': 0.98, 'box': [0, 0, 1, 1]}]}), flush=True)
else:
    for p in sys.argv[1:]:
        name = pathlib.Path(p).name
        print(json.dumps({'path': p, 'ok': True, 'method': 'SingleOCR', 'lines': [{'text': 'f-' + name, 'confidence': 0.95, 'box': [0, 0, 1, 1]}]}), flush=True)
`
  );
  chmodSync(mockBin, 0o755);

  const paths = ['a.png', 'crash.png', 'b.png'].map(name => {
    const p = join(dir, name);
    writeFileSync(p, 'fake');
    return p;
  });
  const script = `
import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'scripts', 'collectors'))})
import supplement_source as s
paths = ${JSON.stringify(paths)}
items = [{'id': str(i), 'type': 'img', 'asset': pathlib.Path(p).name, 'version': f'v{i}', 'width': 300, 'height': 200} for i, p in enumerate(paths)]
entries = [(items[i], pathlib.Path(paths[i]), 'err') for i in range(len(paths))]
s.run_ocr_batch(entries, binary=${JSON.stringify(mockBin)}, stream=True)
print(json.dumps(items, ensure_ascii=False))
`;
  const output = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  const parsed = JSON.parse(output);
  const starts = readFileSync(counterFile, 'utf8').trim().split('\n');

  assert.equal(parsed[0].ocr.method, 'StreamOCR');
  assert.equal(parsed[0].ocr.lines[0].text, 's-a.png');
  assert.equal(parsed[1].ocr.method, 'SingleOCR');
  assert.equal(parsed[1].ocr.lines[0].text, 'f-crash.png');
  assert.equal(parsed[2].ocr.method, 'StreamOCR');
  assert.equal(parsed[2].ocr.lines[0].text, 's-b.png');
  // 2 --stdin starts (initial + restart after crash) + 1 single-file fallback for crash.png
  assert.equal(starts.filter(line => line === '--stdin').length, 2);
});

test('capture_source fails fast on oversized multi-sheet workbooks without explicit ?sheet=', () => {
  const script = `
import json, sys
from unittest.mock import patch
sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'scripts', 'collectors'))})
import capture_source as c

fake_book = {
    'data': {
        'title': 'Huge Workbook',
        'revision': 99,
        'sheets': [
            {'sheet_id': 'hid1', 'sheet_name': 'Archive', 'row_count': 60000, 'column_count': 30, 'is_hidden': True},
            {'sheet_id': 'vis1', 'sheet_name': 'Summary', 'row_count': 120, 'column_count': 10, 'is_hidden': False},
        ],
    }
}
with patch.object(c, 'run', return_value=fake_book):
    try:
        c.capture({'url': 'https://example.feishu.cn/sheets/SheetTok123', 'title': 'Huge Workbook'})
    except RuntimeError as exc:
        print(str(exc))
    else:
        raise AssertionError('expected oversized workbook guard to trigger')
`;
  const output = execFileSync('python3', ['-c', script], { encoding: 'utf8' }).trim();
  assert.match(output, /整本表格规模过大/);
  assert.match(output, /\?sheet=vis1/);
});

test('synced_native.stage_existing falls back to copyfile on EXDEV cross-device link', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-exdev-stage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const assetName = 'a'.repeat(64) + '.png';
  const assetRoot = join(dir, 'archive');
  const workDir = join(dir, 'work');
  const script = `
import errno, os, pathlib, sys
from unittest.mock import patch
sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'scripts', 'collectors'))})
import synced_native as sn

asset_root = pathlib.Path(${JSON.stringify(assetRoot)})
asset_root.mkdir(parents=True, exist_ok=True)
(asset_root / ${JSON.stringify(assetName)}).write_bytes(b'png-bytes')
work_dir = pathlib.Path(${JSON.stringify(workDir)})
work_dir.mkdir(parents=True, exist_ok=True)

def exdev(*_args, **_kwargs):
    raise OSError(errno.EXDEV, 'Invalid cross-device link')

with patch.object(os, 'link', side_effect=exdev):
    reused = sn.stage_existing({'media': [{'asset': ${JSON.stringify(assetName)}}], 'attachments': []}, str(work_dir), str(asset_root))

assert reused == {${JSON.stringify(assetName)}}
assert (work_dir / 'raw' / 'assets' / ${JSON.stringify(assetName)}).read_bytes() == b'png-bytes'
print('OK')
`;
  const output = execFileSync('python3', ['-c', script], { encoding: 'utf8' }).trim();
  assert.equal(output, 'OK');
});
