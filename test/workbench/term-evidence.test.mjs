import test from 'node:test';
import assert from 'node:assert/strict';
import { dictionaryBlock, citationText } from '../../src/shared/dictionary-evidence.mjs';
import { sourceFragments } from '../../src/workbench/agents/knowledge-agent.mjs';
import { compareSnapshots, locateQuote } from '../../src/materials/store/source-diff.mjs';
import { sourceFingerprint } from '../../src/workbench/agents/agent-store.mjs';
import { candidatePacket } from '../../src/workbench/agents/agent-review-packet.mjs';
import { canonical, sha } from '../../src/shared/storage-utils.mjs';
import { dictionaryDetails } from '../../public/materials/catalog-ui.mjs';

function snapshot(definition) {
  const card = (id, text) => ({
    id,
    names: ['ABQ'],
    aliases: ['Example ' + id],
    definitions: [text],
    text: ['ABQ', 'Example ' + id, text].join('\n'),
  });
  return {
    source: { coverage: {} },
    original: { body: '本周安排 ABQ。' },
    blocks: [
      {
        id: 'a',
        text: '本周安排 ABQ。',
        dictionaryMentions: [
          { name: 'ABQ', entityId: 'fulfilment' },
          { name: 'ABQ', entityId: 'sales' },
        ],
      },
      {
        id: 'b',
        text: 'ABQ 的销售排期。',
        dictionaryMentions: [{ name: 'ABQ', entityId: 'sales' }],
      },
      { id: 'c', text: '未提到词条。' },
    ],
    dictionaryCards: {
      fulfilment: card('fulfilment', definition),
      sales: card('sales', '销售渠道排期'),
    },
  };
}

test('glossary quotes stay bound to the right sense, block and immutable version', () => {
  const old = snapshot('四小时内的复核'),
    next = snapshot('八小时内的复核');
  const ref = {
    sourceId: 'doc',
    snapshotId: 'prior',
    blockId: 'a',
    dictionaryEntityId: 'fulfilment',
    quote: '四小时内的复核',
  };
  const visible = JSON.parse(
    sourceFragments(old, ['a'])
      .map(f => f.jsonFragment)
      .join('')
  );
  assert.equal(visible.text, old.blocks[0].text);
  assert.deepEqual(
    visible.dictionaryEntries.map(e => e.id),
    ['fulfilment', 'sales']
  );
  assert.equal(citationText(visible, ref).includes(ref.quote), true);
  assert.equal(
    citationText(visible, { ...ref, dictionaryEntityId: 'sales' }).includes(ref.quote),
    false
  );
  assert.equal(citationText(visible, { blockId: 'a' }).includes(ref.quote), false);
  assert.equal(citationText(dictionaryBlock(old, old.blocks[1]), ref), '');
  assert.equal(locateQuote(old, ref).id, 'a');
  assert.equal(locateQuote(next, ref), null);
  assert.deepEqual(compareSnapshots(old, next).changed, ['a']);
  assert.equal(compareSnapshots(old, next).kind, 'changed');
  assert.notEqual(sourceFingerprint(old), sourceFingerprint(next));
  next.dictionaryCards.fulfilment.updatedAt = '2030';
  assert.equal(compareSnapshots(snapshot('八小时内的复核'), next).kind, 'unchanged');
  assert.doesNotMatch(
    sourceFragments(next, ['b'])
      .map(f => f.jsonFragment)
      .join(''),
    /八小时/
  );
  assert.strictEqual(dictionaryBlock(old, old.blocks[2]), old.blocks[2]);
  const html = dictionaryDetails([visible, dictionaryBlock(old, old.blocks[1])], 'a', {});
  assert.match(html, /details class="section\b[^"]*" open/);
  assert.match(html, /飞书词典（2）/);
  assert.doesNotMatch(
    dictionaryDetails([visible, dictionaryBlock(old, old.blocks[1])], 'b', {}),
    /四小时/
  );
  assert.equal(dictionaryDetails([old.blocks[2]], null, null), '');
});

test('automatic term review can revisit only an exact published citation that remains eligible', () => {
  const past = snapshot('四小时内的复核'),
    current = snapshot('八小时内的复核');
  const old = {
    sourceId: 'doc',
    snapshotId: 'past',
    blockId: 'a',
    dictionaryEntityId: 'fulfilment',
    quote: '四小时内的复核',
  };
  const fresh = { ...old, snapshotId: 'current', quote: '八小时内的复核' };
  const concept = {
    id: 'term',
    kind: 'concept',
    ontologyId: 'ops',
    fields: { category: '术语' },
    evidence: [old],
  };
  const p = {
    id: 'p',
    records: [{ ...concept, evidence: [old, fresh] }],
    baseHashes: { term: sha(canonical(concept)) },
  };
  const run = {
    trigger: 'business_update',
    businessMatch: { ids: ['warehouse'] },
    ontologyId: 'ops',
    definition: { scope: { sourceIds: [] } },
  };
  let active = true;
  const agent = {
    store: {
      snapshot: { records: [concept] },
      materialRelations: { linked: () => active },
      data: { permitsCitation: () => active },
      snapshotBelongsTo: () => true,
      readSnapshot: () => past,
    },
    evidenceSource: (_run, _id, version) => {
      if (version !== 'current') throw Error('冻结范围外');
      return { snapshot: current, version: { blockIds: ['a'] } };
    },
  };
  const packet = candidatePacket(agent, run, [p], new Set(), { reviewPublishedTerms: true });
  const read = (id, blockId) =>
    packet.readBlock({ sourceId: 'doc', snapshotId: id, blockId }).original;
  const { originals } = packet.read();
  assert.deepEqual(Object.keys(originals).sort(), ['doc:current:a', 'doc:past:a']);
  assert.deepEqual(
    JSON.parse(read('past', 'a')).dictionaryEntries.map(e => e.id),
    ['fulfilment']
  );
  assert.throws(() => read('past', 'b'), /冻结范围/);
  const check = {
    proposalId: 'p',
    recordId: 'term',
    fact: '在两次记录中分别核对了复核时限',
    anchors: [
      { index: 0, excerpt: old.quote },
      { index: 1, excerpt: fresh.quote },
    ],
  };
  assert.equal(packet.recordChecks({ checks: [check] }).recorded, 1);
  assert.throws(
    () =>
      packet.recordChecks({
        checks: [{ ...check, anchors: [{ index: 0, excerpt: '销售渠道排期' }, check.anchors[1]] }],
      }),
    /不符/
  );
  for (const [mode, allow] of [
    ['manual', true],
    ['business_update', false],
  ]) {
    const scoped = candidatePacket(agent, { ...run, trigger: mode }, [p], new Set(), {
      reviewPublishedTerms: allow,
    });
    assert.throws(
      () => scoped.readBlock({ sourceId: 'doc', snapshotId: 'past', blockId: 'a' }),
      /冻结范围/
    );
  }
  const metric = { ...concept, fields: { category: '指标' } },
    definition = {
      id: 'name',
      kind: 'claim',
      ontologyId: 'ops',
      claimType: 'fact',
      objectId: metric.id,
      termDefinition: true,
      evidence: [old],
    };
  agent.store.snapshot.records = [metric, definition];
  const naming = {
    ...p,
    records: [{ ...definition, evidence: [old, fresh] }],
    baseHashes: { name: sha(canonical(definition)) },
  };
  const updated = candidatePacket(agent, run, [naming], new Set(), { reviewPublishedTerms: true });
  assert.doesNotThrow(() =>
    updated.readBlock({ sourceId: 'doc', snapshotId: 'past', blockId: 'a' })
  );
  const otherFact = { ...definition, termDefinition: false };
  agent.store.snapshot.records = [metric, otherFact];
  const reclassified = candidatePacket(
    agent,
    run,
    [{ ...naming, baseHashes: { name: sha(canonical(otherFact)) } }],
    new Set(),
    { reviewPublishedTerms: true }
  );
  assert.throws(
    () => reclassified.readBlock({ sourceId: 'doc', snapshotId: 'past', blockId: 'a' }),
    /冻结范围/
  );
  agent.store.snapshot.records = [concept];
  active = false;
  assert.throws(() => read('past', 'a'), /冻结范围/);
});
