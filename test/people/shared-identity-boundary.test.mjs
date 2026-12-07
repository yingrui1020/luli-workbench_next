import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';

test('ontology cannot recreate, verify or merge identities after the shared directory takes ownership', () => {
  const store = new KnowledgeStore(mkdtempSync(join(tmpdir(), 'luli-identity-boundary-')), {
    sharedIdentities: true,
  });
  let sequence = 0;
  const command = input =>
    store.mutate({
      operationId: 'boundary-' + ++sequence,
      expectedGeneration: store.publication().generation,
      ...input,
    });
  try {
    command({ action: 'upsert', record: { id: 'ops', kind: 'ontology', name: '本体', body: '' } });
    const source = store.saveSource(
      { id: 'source', ontologyId: 'ops', title: '原文' },
      {
        source: { id: 'source' },
        blocks: [{ id: 'one', text: '岗位分工的原始依据' }],
        people: [{ openId: 'ou_person', aliases: ['人员'] }],
      }
    );
    assert.equal(store.snapshot.records.filter(item => item.kind === 'person').length, 0);
    assert.throws(
      () =>
        command({
          action: 'upsert',
          record: {
            id: 'person',
            kind: 'person',
            name: '人员',
            ontologyIds: ['ops'],
            fields: {},
            aliases: [],
            body: '',
          },
        }),
      /共享人员/
    );
    assert.throws(
      () => command({ action: 'verifyIdentity', recordId: 'person', reason: '确认' }),
      /共享人员/
    );
    assert.throws(
      () => command({ action: 'mergePeople', fromId: 'one', intoId: 'two', reason: '确认' }),
      /共享人员/
    );
    command({
      action: 'upsert',
      record: {
        id: 'role',
        kind: 'role',
        name: '供给运营',
        ontologyId: 'ops',
        fields: {},
        aliases: [],
        body: '',
        evidence: [
          {
            sourceId: source.id,
            snapshotId: source.snapshotId,
            blockId: 'one',
            quote: '岗位分工的原始依据',
          },
        ],
      },
    });
    assert.ok(store.snapshot.records.some(item => item.id === 'role'));
    assert.equal(store.bootstrap('ops').sharedIdentities, true);
  } finally {
    store.close();
  }
});
