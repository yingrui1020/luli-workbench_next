import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';

const human = { actor: 'human' };
const context = { provider: 'feishu', tenant: 'sample', scope: 'test' };
const device = 'Shanghai The Springs Center Building 5(尚浦领世中心5座)-F7-07🎦(8)';
const label = 'Speaker 1 - ' + device;
const turn = (id, speaker, startMs) => ({
  type: 'transcript',
  id,
  speakerId: speaker,
  speaker,
  text: '一段发言',
  startMs,
  endMs: startMs + 8000,
});

function setup() {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-speech-'))),
    people = new PeopleStore(store);
  const person = id =>
    people.command({
      action: 'create',
      operationId: 'person-' + id,
      name: '陈禾',
      accounts: [{ ...context, openId: 'ou_' + id, displayName: '账号 ' + id }],
    });
  const one = person('one'),
    two = person('two');
  function meeting(id, blocks, day) {
    const audio = Buffer.from('isolated test audio ' + id),
      asset = sha(audio) + '.wav';
    writeFileSync(join(store.rawRoot, 'assets', asset), audio);
    const source = {
      id,
      kind: 'meeting',
      title: '项目例会 ' + day,
      publishedAt: day + 'T09:00:00Z',
      meetingRooms: 1,
      identityContext: context,
      transcriptOrigin: { timeline: 'recording_elapsed' },
    };
    const saved = store.saveSource(source, {
      source,
      blocks,
      people: [],
      original: {
        participants: {
          participants: [
            { user_type: 1, id: 'ou_one', display_name: '飞书姓名', first_join_time: '1' },
          ],
        },
      },
      media: [{ type: 'recording', asset, durationMs: 65000, mime: 'audio/wav' }],
    });
    return { ...saved, asset };
  }
  const bind = (m, person, label, segmentId) =>
    people.command(
      {
        action: 'bindSpeaker',
        sourceId: m.id,
        snapshotId: m.snapshotId,
        personId: person.id,
        label,
        segmentId,
        reason: '回听确认',
        operationId: 'bind-' + m.id + (segmentId || 'group'),
      },
      human
    );
  const enroll = (m, person, block) =>
    people.command(
      {
        action: 'registerSample',
        sourceId: m.id,
        snapshotId: m.snapshotId,
        personId: person.id,
        label: block.speakerId,
        asset: m.asset,
        startMs: block.startMs,
        endMs: block.endMs,
        listened: true,
        reason: '听清单人发言',
        operationId: 'sample-' + m.id + block.id,
      },
      human
    );
  return { store, people, meeting, one, two, bind, enroll };
}

test('核对队列按整场计数，保留飞书署名，会议室分组与单段更正各有范围', () => {
  const { store, people, meeting, one, two, bind } = setup();
  try {
    const m = meeting(
      'meeting-a',
      [
        turn('a', '飞书姓名', 0),
        turn('b', label, 8000),
        turn('c', device, 16000),
        turn('d', label, 24000),
        turn('e', '', 32000),
      ],
      '2026-02-02'
    );
    meeting('meeting-b', [turn('a', label, 0)], '2026-02-03');
    const review = (extra = {}) => people.review({ group: 'meeting', ...extra });
    assert.deepEqual(
      review({ q: 'F7-07' }).items.map(r => [r.sourceId, r.remaining, r.firstBlockId]),
      [
        ['meeting-b', 1, 'a'],
        ['meeting-a', 4, 'b'],
      ]
    );
    assert.equal(review({ limit: 1, offset: 1 }).items[0].rooms[0].short, 'F7-07');
    const pending = people.review({ group: 'pending', sourceId: m.id, snapshotId: m.snapshotId });
    assert.equal(pending.items.find(x => x.label === label).canGroup, true);
    assert.equal(pending.items.find(x => x.label === device).canGroup, false);
    bind(m, two, label, 'b');
    bind(m, one, label);
    bind(m, one, '', 'e');
    assert.deepEqual(
      review().items.map(x => x.remaining),
      [1, 1]
    );
    assert.equal(
      people.bindings(m.id, m.snapshotId).find(b => b.segmentId === 'b').personId,
      two.id
    );
    bind(m, one, device, 'c');
    assert.equal(review().total, 1);
  } finally {
    store.close();
  }
});

test('录音以稳定人员分组，搜索、候选、来源数和更正都基于真实片段', () => {
  const { store, people, meeting, one, two, bind, enroll } = setup();
  try {
    const blocks = [
      turn('p', '飞书姓名', 0),
      turn('q', label, 8000),
      turn('r', label, 16000),
      turn('s', '飞书姓名', 24000),
    ];
    const m = meeting('meeting-a', blocks, '2026-02-02'),
      n = meeting('meeting-b', blocks, '2026-02-03');
    enroll(m, one, blocks[0]);
    enroll(m, one, blocks[1]);
    enroll(n, one, blocks[0]);
    enroll(n, two, blocks[1]);
    bind(m, two, label, 'q');
    bind(m, two, label, 'r');
    const list = (extra = {}) => people.sampleList({ group: 'person', ...extra });
    assert.equal(list().total, 2);
    const row = list({ q: '账号 one' }).items[0];
    assert.deepEqual(
      [row.count, row.sourceCount, row.latest.sourceId, row.needsReview],
      [3, 2, n.id, 1]
    );
    assert.equal(list({ q: '2026-02-02' }).items[0].count, 2);
    assert.equal(list({ group: 'clips', personId: one.id, q: '2026-02-02' }).total, 2);
    assert.equal(list({ scope: 'candidate' }).total, 0);
    people.sampleQuality = clip => clip.asset === m.asset && [16000, 24000].includes(clip.startMs);
    const candidates = list({ scope: 'candidate' });
    assert.deepEqual(candidates.items.map(x => x.person.id).sort(), [one.id, two.id].sort());
    const detail = list({ group: 'clips', scope: 'candidate', personId: two.id });
    assert.equal(detail.items[0].blockId, 'r');
    assert.equal(detail.items[0].asset, m.asset);
    assert.equal(people.sampleList({}).total, 4);
  } finally {
    store.close();
  }
});
