import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meetingRosterSnapshot } from '../../src/people/meeting-directory.mjs';

const scope = { provider: 'feishu', tenant: 'example', scope: 'app-A' };
const directory = {
  context: scope,
  meetingId: '11',
  minuteToken: 'minute-A',
  members: [{ id: 'ou_one', name: '林一' }],
  counts: {
    participantAccounts: 1,
    meetingRooms: 1,
    participantCount: null,
    participantCountBasis: 'physical_people_unknown',
  },
};
const source = { kind: 'meeting', participantDirectory: directory };

test('historical attendance uses only matching accounts and keeps the archived membership and original snapshot', () => {
  const members = [
    { id: 'ou_one', user_type: 1 },
    { id: 'ou_gone', user_type: 1 },
    { id: 'room', user_type: 2 },
  ];
  const old = { source: {}, original: { participants: { id: '11', participants: members } } };
  const rows = meetingRosterSnapshot(source, old).original.participants.participants;
  assert.equal(rows[0].name, '林一');
  assert.deepEqual(rows[0].account, { ...scope, openId: 'ou_one' });
  assert.deepEqual(rows.slice(1), members.slice(1));
  assert.equal(members[0].name, undefined);
  const changed = { ...old, source: { identityContext: { ...scope, scope: 'app-B' } } };
  assert.equal(meetingRosterSnapshot(source, changed), changed);
});

test('an old recording without attendance uses the directory only for the same verified recording or conference', () => {
  const recording = { source: { minuteToken: 'minute-A' } };
  const joined = meetingRosterSnapshot(source, recording);
  assert.equal(joined.original.participants.participants[0].name, '林一');
  assert.equal(joined.source.meetingRooms, 1);
  assert.equal(joined.source.participantCount, null);
  for (const own of [
    { minuteToken: 'different' },
    { meeting: { meeting_id: '22' }, minuteToken: 'minute-A' },
    {},
  ]) {
    const other = { source: own };
    assert.equal(meetingRosterSnapshot(source, other), other);
  }
});

test('verified meeting timing fills missing historical fields and preserves recorded values', () => {
  const timed = {
    ...source,
    participantDirectory: {
      ...directory,
      timing: { publishedAt: '2026-11-16T04:01:02Z', durationMs: 2938000 },
    },
  };
  const old = { source: { minuteToken: 'minute-A', publishedAt: null, durationMs: null } };
  const projected = meetingRosterSnapshot(timed, old);
  assert.equal(projected.source.durationMs, 2938000);
  assert.equal(projected.source.publishedAt, timed.participantDirectory.timing.publishedAt);
  const own = { ...old.source, publishedAt: '2026-11-16T04:02:00Z', durationMs: 0 };
  assert.equal(meetingRosterSnapshot(timed, { source: own }).source.durationMs, 0);
  assert.equal(meetingRosterSnapshot(timed, { source: own }).source.publishedAt, own.publishedAt);
  assert.equal(
    meetingRosterSnapshot(timed, { source: { minuteToken: 'different' } }).source.durationMs,
    undefined
  );
});
