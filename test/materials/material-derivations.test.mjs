import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { MaterialDerivations } from '../../src/materials/store/material-derivations.mjs';

test('source briefs retain evidence and versions without changing raw content or crossing to new revisions', () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-derived-'))),
    registry = new SourceRegistry(store),
    derived = new MaterialDerivations(store, { registry });
  try {
    const source = registry.register({ url: 'https://example.larkoffice.com/docx/One' }).source,
      saved = store.saveSource(source, {
        source,
        blocks: [{ id: 'one', text: '原文介绍黑五供给策略和行动节奏。' }],
      });
    const before = readFileSync(join(store.rawRoot, saved.snapshotId + '.json'), 'utf8'),
      input = {
        operationId: 'summary-once',
        id: source.id,
        snapshotId: saved.snapshotId,
        summary: '介绍黑五供给策略和行动节奏。',
        evidence: [{ blockId: 'one', quote: '原文介绍黑五供给策略和行动节奏。' }],
        basis: 'excerpts',
      };
    const result = derived.saveSummary(input);
    assert.equal(derived.saveSummary(input).id, result.id);
    assert.equal(derived.summary(source.id, saved.snapshotId).origin, 'AI 整理');
    assert.equal(readFileSync(join(store.rawRoot, saved.snapshotId + '.json'), 'utf8'), before);
    assert.throws(
      () =>
        derived.saveSummary({
          ...input,
          operationId: 'bad',
          evidence: [{ blockId: 'one', quote: '原文没有的内容' }],
        }),
      /定位/
    );
    const qualified = store.saveSource(saved, {
      source: { ...source, identityContext: { scope: 'lark-app:fixture' } },
      blocks: [{ id: 'one', text: '原文介绍黑五供给策略和行动节奏。' }],
      people: [{ openId: 'ou_fixture', aliases: ['人员'] }],
    });
    const reused = derived.summary(source.id, qualified.snapshotId);
    assert.equal(reused.id, result.id);
    assert.equal(reused.snapshotId, saved.snapshotId);
    assert.equal(reused.appliesToSnapshotId, qualified.snapshotId);
    const next = store.saveSource(saved, {
      source,
      blocks: [{ id: 'one', text: '修订后的新内容。' }],
    });
    assert.equal(derived.summary(source.id, next.snapshotId), null);
    assert.equal(derived.summary(source.id, saved.snapshotId).id, result.id);
  } finally {
    store.close();
  }
});
