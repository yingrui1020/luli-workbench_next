import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { AppError } from '../shared/storage-utils.mjs';
import { recordChange } from '../materials/store/catalog-state.mjs';

// Project a verified directory observation onto a saved meeting without changing the original.
export function meetingRosterSnapshot(source, snapshot) {
  const directory = source.participantDirectory;
  if (source.kind !== 'meeting' || !directory?.context?.scope) return snapshot;
  const own = snapshot.source || {},
    official = snapshot.original?.participants;
  const meetingId =
    official?.id ||
    own.meeting?.meeting_id ||
    own.meeting?.id ||
    snapshot.original?.meeting?.meeting_id;
  const minute = own.minuteToken || own.meeting?.minute_token;
  if (
    meetingId
      ? String(meetingId) !== directory.meetingId
      : !minute || minute !== directory.minuteToken
  )
    return snapshot;
  const context = own.identityContext,
    scope = directory.context;
  if (context && ['tenant', 'scope', 'provider'].some(key => context[key] !== scope[key]))
    return snapshot;

  const profiles = new Map(directory.members.map(p => [p.id, p]));
  const archived = official?.participants ?? own.participants;
  const rows = Array.isArray(archived)
    ? archived
    : directory.members.map(p => ({ id: p.id, user_type: 1 }));
  const participants = rows.map(p => {
    const profile = (p.user_type == null || Number(p.user_type) === 1) && profiles.get(p.id);
    if (!profile) return p;
    return {
      ...p,
      name: profile.name || p.name || p.display_name,
      account: { ...scope, openId: p.id },
    };
  });
  const metadata = { ...own, ...(Array.isArray(archived) ? {} : directory.counts) };
  if (own.publishedAt == null && directory.timing?.publishedAt)
    metadata.publishedAt = directory.timing.publishedAt;
  if (own.durationMs == null && directory.timing?.durationMs != null)
    metadata.durationMs = directory.timing.durationMs;
  return {
    ...snapshot,
    source: metadata,
    original: { ...snapshot.original, participants: { ...official, participants } },
  };
}

export async function refreshMeetingDirectory(codeRoot, store, registry, source) {
  const directory = await new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      [join(codeRoot, 'scripts/collectors/meeting_participants.py')],
      { cwd: codeRoot, timeout: 180000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        let value;
        try {
          value = JSON.parse(stdout);
        } catch {}
        if (error || !value?.ok)
          return reject(new AppError(value?.error || '会议人员查询未完成', 502));
        resolve(value.result);
      }
    );
    child.stdin.end(
      JSON.stringify({
        meetingId: source.meetingId,
        minuteToken: source.minuteToken,
        title: source.title,
        tenant: source.tenant,
        participantDirectory: source.participantDirectory,
      })
    );
  });
  const current = store.getSource(source.id);
  if (
    !current ||
    !registry.inScope(source.id) ||
    current.identity !== source.identity ||
    current.createdAt !== source.createdAt ||
    current.snapshotId !== source.snapshotId ||
    JSON.stringify(current.participantDirectory) !== JSON.stringify(source.participantDirectory)
  )
    throw new AppError('会议资料在查询期间发生变化，请重试', 409);
  if (JSON.stringify(directory) !== JSON.stringify(current.participantDirectory)) {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      store.saveSource({ ...current, participantDirectory: directory });
      recordChange(store.db, 'meeting.participants', source.id, { snapshotId: current.snapshotId });
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    accounts: directory.members.length,
    named: directory.members.filter(p => p.name).length,
    unresolvedOnRead: directory.unresolvedOnRead,
  };
}
