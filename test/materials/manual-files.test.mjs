import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';

test('manual files retain original bytes and finite scope; duplicate file bytes never duplicate block identifiers', () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-manual-files-'))),
    registry = new SourceRegistry(store),
    sources = new SourceService(store, { codeRoot: process.cwd() });
  try {
    const file = {
        name: '原始记录.md',
        mime: 'text/markdown',
        data: Buffer.from('原始的有限文字').toString('base64'),
      },
      pdf = {
        name: '参考.pdf',
        mime: 'application/pdf',
        data: Buffer.from('%PDF-1.4\nfixture').toString('base64'),
      };
    const input = {
      requestId: 'files-once',
      title: '有限材料',
      files: [file, { ...file, name: '同内容的另一份.md' }, pdf],
      submittedBy: 'human',
    };
    const result = registry.registerManual(input, sources),
      snapshot = store.readSnapshot(result.source.snapshotId);
    assert.equal(registry.registerManual(input, sources).source.id, result.source.id);
    assert.equal(snapshot.source.coverage.input, 'uploaded');
    assert.equal(snapshot.attachments.length, 3);
    assert.equal(new Set(snapshot.blocks.map(block => block.id)).size, 3);
    assert.equal(
      readFileSync(join(store.rawRoot, 'assets', snapshot.attachments[0].asset), 'utf8'),
      '原始的有限文字'
    );
    assert.equal(snapshot.attachments[2].textSearch, 'not_extracted');
    assert.equal(snapshot.source.coverage.attachmentText.notExtracted, 1);
    assert.throws(
      () =>
        registry.registerManual(
          {
            ...input,
            requestId: 'bad-pdf',
            files: [{ ...pdf, data: Buffer.from('not a PDF').toString('base64') }],
          },
          sources
        ),
      /PDF/
    );
    assert.equal(store.sources().length, 1);
  } finally {
    store.close();
  }
});
