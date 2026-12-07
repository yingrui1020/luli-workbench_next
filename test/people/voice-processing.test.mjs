import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { VoiceProcessing } from '../../src/people/voice-processing.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';

test('confirmed enrollment is reused across meetings; strangers remain unresolved and human corrections win', async () => {
  const data = new DataStore(mkdtempSync(join(tmpdir(), 'luli-voice-process-'))),
    people = new PeopleStore(data),
    registry = new SourceRegistry(data),
    bytes = Buffer.from('synthetic audio fixture'),
    asset = sha(bytes) + '.wav';
  writeFileSync(join(data.rawRoot, 'assets', asset), bytes);
  const person = people.command({ operationId: 'person', action: 'create', name: '注册人员' }),
    other = people.command({ operationId: 'other', action: 'create', name: '人工核对人员' });
  const meeting = key => {
    const source = registry.register({
      url: 'https://example.larkoffice.com/minutes/' + key,
      title: key,
    }).source;
    return data.saveSource(source, {
      source: { coverage: { complete: true }, transcriptOrigin: { timeline: 'recording_elapsed' } },
      blocks: [
        {
          id: 'recognized',
          type: 'transcript',
          speakerId: '1',
          text: '清晰单人发言',
          startMs: 0,
          endMs: 10000,
        },
        {
          id: 'stranger',
          type: 'transcript',
          speakerId: '2',
          text: '其他人员',
          startMs: 10000,
          endMs: 20000,
        },
        {
          id: 'short',
          type: 'transcript',
          speakerId: '3',
          text: '短发言',
          startMs: 20000,
          endMs: 20500,
        },
      ],
      media: [{ type: 'recording', asset, durationMs: 20500 }],
    });
  };
  const first = meeting('First'),
    later = meeting('Later');
  const sample = people.command(
    {
      operationId: 'enroll',
      action: 'registerSample',
      personId: person.id,
      sourceId: first.id,
      snapshotId: first.snapshotId,
      asset,
      startMs: 0,
      endMs: 20000,
      listened: true,
      reason: '用户已回听确认',
    },
    { actor: 'human' }
  );
  const model = join(data.root, 'model.onnx');
  writeFileSync(model, 'model fixture');
  const config = {
    enabled: true,
    modelPath: model,
    pythonPath: process.execPath,
    modelSha256: 'bf1a75b9930474cf3389ef415e6e5d38ca96fea4a3a00f7e301d080a58ee2239',
    acceptScore: 0.8,
    margin: 0.15,
    stabilityScore: 0.7,
    validation: {
      crossMeetingSamePersonConfirmed: true,
      differentPersonConfirmed: true,
      acceptedByHuman: true,
      reportHash: 'test-report',
    },
  };
  let calls = 0;
  const worker = async (_root, c, clips) => {
    calls++;
    return {
      modelSha256: c.modelSha256,
      items: clips.map(clip => ({
        key: clip.key,
        vector: clip.key === 'stranger' ? [-1, 0] : [1, 0],
        quality: { usable: true, consistency: 1 },
      })),
    };
  };
  const voice = new VoiceProcessing(data, {
    people,
    registry,
    codeRoot: process.cwd(),
    config,
    worker,
    modelVerifier: () => true,
    automatic: false,
  });
  try {
    await voice.tick();
    const jobs = voice.list().items;
    assert.ok(jobs.every(job => job.state === 'completed'));
    assert.equal(people.samples(person.id).length, 1);
    const bindings = people.bindings(later.id, later.snapshotId);
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].personId, person.id);
    assert.equal(bindings[0].method, 'voice');
    assert.equal(
      people.review({ sourceId: later.id }).items.reduce((n, row) => n + row.remaining, 0),
      2
    );
    const used = calls;
    await voice.tick();
    assert.equal(calls, used);
    people.command(
      {
        operationId: 'manual',
        action: 'bindSpeaker',
        sourceId: later.id,
        snapshotId: later.snapshotId,
        label: '1',
        personId: other.id,
        segmentId: 'recognized',
        bindingVersion: 1,
        reason: '人工回听更正',
      },
      { actor: 'human' }
    );
    assert.equal(
      people
        .bindings(later.id, later.snapshotId)
        .find(binding => binding.segmentId === 'recognized').personId,
      other.id
    );
    people.command(
      {
        operationId: 'disable',
        action: 'sampleState',
        id: sample.id,
        version: sample.version,
        status: 'disabled',
        reason: '发现注册样本有问题',
      },
      { actor: 'human' }
    );
    assert.equal(people.bindings(first.id, first.snapshotId).length, 0);
    assert.equal(people.bindings(later.id, later.snapshotId).length, 1);
    assert.equal(people.bindings(later.id, later.snapshotId)[0].method, 'human');
    assert.equal(data.readSnapshot(first.snapshotId).blocks[0].text, '清晰单人发言');
  } finally {
    await voice.close();
    data.close();
  }
});

test('absence of cross-meeting acceptance keeps automatic identity associations disabled', async () => {
  const data = new DataStore(mkdtempSync(join(tmpdir(), 'luli-voice-gate-'))),
    people = new PeopleStore(data),
    registry = new SourceRegistry(data);
  const voice = new VoiceProcessing(data, {
    people,
    registry,
    codeRoot: process.cwd(),
    automatic: false,
  });
  try {
    assert.equal(voice.status().ready, false);
    assert.throws(() => people.autoBind({}), /尚未通过/);
    await voice.tick();
    assert.equal(voice.list().total, 0);
  } finally {
    await voice.close();
    data.close();
  }
});
