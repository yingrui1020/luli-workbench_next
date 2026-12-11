import { meetingRosterSnapshot } from './meeting-directory.mjs';

// These are read models of archived meetings. A display name never becomes a person ID.
const normalize = value =>
  String(value ?? '')
    .trim()
    .toLocaleLowerCase();
const includes = (query, fields) =>
  !query || fields.some(value => normalize(value).includes(query));
const speakerId = block =>
  String(block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? '');
const numbered = /^(?:speaker|说话人|发言人|讲话人)[\s_-]*(\d+)(?:\s*[-–—]\s*(.+))?$/iu;
const roomNumber = /(?:^|[-\s])((?:B|F)\d{1,3}[-–]\d{1,4})(?=$|[^\p{L}\p{N}])/iu;
const roomDevice = /会议室|🎦|meeting room|conference room|feishu rooms|lark rooms/iu;
const unknown =
  /^(?:unknown(?: speaker)?|anonymous|unidentified|speaker|说话人|未[标署]名(?:发言人)?|未知(?:发言人)?|匿名(?:发言人)?|未识别|访客|guest|设备)$/iu;

export function speakerEndpoint(block) {
  const display = String(
    block.speaker?.name || (typeof block.speaker === 'string' ? block.speaker : speakerId(block))
  );
  return String(
    block.endpointId ||
      block.speaker?.endpointId ||
      numbered.exec(display)?.[2] ||
      (block.sourceKind === 'room' ? display : '')
  );
}
export const ambiguousSpeakerGroup = blocks =>
  blocks.some(b => b.ambiguousEndpoint) || new Set(blocks.map(speakerEndpoint)).size > 1;

function page(items, { offset, limit }) {
  limit = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 20));
  offset = Math.min(
    Math.max(0, Math.floor(Number(offset)) || 0),
    Math.max(0, Math.floor((items.length - 1) / limit) * limit)
  );
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    offset,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
}

function startTime(source) {
  const value = source.meeting?.start_time ?? source.meetingTime ?? source.publishedAt;
  if (!value) return '';
  const time = /^\d{10,13}$/.test(String(value))
    ? Number(value) * (Number(value) < 1e11 ? 1000 : 1)
    : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : '';
}
const recent = (a, b) =>
  b.meetingTime.localeCompare(a.meetingTime) || a.sourceId.localeCompare(b.sourceId);
const shortRoom = name =>
  name.match(roomNumber)?.[1] ||
  name.match(/[（(]([^()（）]*\p{Script=Han}[^()（）]*)[)）]/u)?.[1] ||
  (name.length <= 24 ? name : '会议室');

function labelInfo(block, source, devices) {
  const label = speakerId(block);
  const display = String(
    block.speaker?.name || (typeof block.speaker === 'string' && block.speaker) || label
  ).trim();
  const match = numbered.exec(display) || /^(\d+)$/u.exec(display);
  const device = match?.[2] || display;
  const code = device.match(roomNumber);
  const room =
    block.sourceKind === 'room' ||
    devices.has(device) ||
    roomDevice.test(device) ||
    (source.meetingRooms > 0 && !!code);
  const unsigned =
    room ||
    match ||
    block.ambiguousEndpoint ||
    !display ||
    unknown.test(display) ||
    /麦克风|话筒|会议设备|电话接入|\bmicrophone\b/iu.test(display) ||
    /^(?:ou_|on_|spk[_-]?\d|speaker[_-]?\d)/i.test(display);
  return {
    label,
    display: match ? '说话人 ' + match[1] : room ? shortRoom(device) : display || '未署名',
    room: room ? device : '',
    numbered: !!match && !block.ambiguousEndpoint,
    signed: !unsigned,
  };
}

export function readMeeting(people, source, snapshotId = source.snapshotId) {
  const snapshot = meetingRosterSnapshot(source, people.store.readSnapshot(snapshotId)),
    origin = { ...source, ...snapshot.source };
  const roster =
    snapshot.original?.participants?.participants || snapshot.source?.participants || [];
  const joined = roster.filter(p => p.first_join_time == null || Number(p.first_join_time) > 0);
  const rooms = new Set(
    joined
      .filter(p => Number(p.user_type) === 2)
      .map(p => p.name || p.display_name || p.room_name)
      .filter(Boolean)
  );
  const bindings = people.bindings(source.id, snapshotId),
    byBlock = new Map(),
    byLabel = new Map();
  for (const binding of bindings)
    (binding.segmentId ? byBlock : byLabel).set(binding.segmentId || binding.label, binding);
  const context = origin.identityContext,
    rosterNames = new Map(),
    scopedAccounts = new Map();
  if (context?.tenant && context?.scope) {
    for (const person of [
      ...joined.filter(p => p.user_type == null || Number(p.user_type) === 1),
      ...(snapshot.people || []),
    ]) {
      const id = person.account?.openId || person.openId || person.open_id || person.id;
      if (!/^ou_[\w-]+$/.test(id || '')) continue;
      const account = person.account || { ...context, openId: id };
      if (account.tenant !== context.tenant || account.scope !== context.scope) continue;
      scopedAccounts.set(id, account);
      for (const name of [
        person.name,
        person.display_name,
        account.displayName,
        ...(person.aliases || []),
      ].filter(Boolean)) {
        const key = normalize(name),
          accounts = rosterNames.get(key) || new Set();
        accounts.add(id);
        rosterNames.set(key, accounts);
      }
    }
  }
  const grouped = new Map(),
    turns = [];
  for (const block of snapshot.blocks || []) {
    if (
      !block.id ||
      (block.type !== 'transcript' && (block.type || !speakerId(block))) ||
      (!speakerId(block) && !Number.isFinite(block.startMs))
    )
      continue;
    const info = labelInfo(block, origin, rooms);
    if (info.room) rooms.add(info.room);
    if (!grouped.has(info.label)) grouped.set(info.label, []);
    grouped.get(info.label).push(block);
    turns.push({ block, info, binding: byBlock.get(block.id) || byLabel.get(info.label) });
  }
  function platformPerson({ block, info }) {
    const direct = block.speaker?.openId || block.speaker?.open_id || info.label;
    let account = scopedAccounts.get(direct);
    if (!account && /^ou_[\w-]+$/.test(direct) && context?.tenant && context?.scope)
      account = { ...context, openId: direct };
    if (!account && info.signed) {
      const ids = rosterNames.get(normalize(info.display));
      if (ids?.size === 1) account = scopedAccounts.get([...ids][0]);
    }
    return account ? people.lookup(account) : null;
  }
  const stable = new Set(
    [...grouped].filter(([, blocks]) => !ambiguousSpeakerGroup(blocks)).map(([label]) => label)
  );
  return {
    sourceId: source.id,
    snapshotId,
    title: source.title || '未命名会议',
    meetingTime: startTime(origin),
    snapshot,
    joined,
    rooms,
    turns,
    stable,
    platformPerson,
  };
}

export function meetingReview(people, params) {
  const sources = params.sourceId
    ? [people.store.getSource(params.sourceId)].filter(Boolean)
    : people.store.sources();
  const items = [],
    query = normalize(params.q);
  for (const source of sources) {
    if (source.kind !== 'meeting' || !source.snapshotId) continue;
    const snapshotId = (params.sourceId && params.snapshotId) || source.snapshotId;
    if (snapshotId !== source.snapshotId) people.snapshot({ sourceId: source.id, snapshotId });
    const m = readMeeting(people, source, snapshotId),
      groups = new Map(),
      labels = new Map(),
      pending = [];
    for (const turn of m.turns) {
      const { block, info, binding } = turn;
      if (params.group === 'pending') {
        const facts = labels.get(info.label) || {
          label: info.label,
          display: info.display,
          room: info.room ? shortRoom(info.room) : '',
          canGroup: true,
          total: 0,
          separate: 0,
        };
        facts.canGroup &&= info.numbered && m.stable.has(info.label);
        facts.total++;
        if (binding?.method === 'human' && binding.segmentId) facts.separate++;
        labels.set(info.label, facts);
      }
      if (binding || info.signed || (!info.room && !info.numbered && m.platformPerson(turn)))
        continue;
      const row = groups.get(info.label) || {
        sourceId: m.sourceId,
        snapshotId,
        label: info.label,
        display: info.display,
        room: info.room ? shortRoom(info.room) : '',
        canGroup: info.numbered && m.stable.has(info.label),
        blocks: [],
        remaining: 0,
      };
      row.canGroup &&= info.numbered;
      row.blocks.push({ id: block.id, startMs: block.startMs, text: block.text || '' });
      row.remaining++;
      groups.set(info.label, row);
      pending.push(block);
    }
    if (params.group === 'pending')
      return {
        ...page([...groups.values()], params),
        labels: [...labels.values()],
        remaining: pending.length,
        firstBlockId: pending[0]?.id || '',
      };
    if (!pending.length) continue;
    const rooms = [...m.rooms].map(name => ({ name, short: shortRoom(name) }));
    if (!includes(query, [m.title, ...rooms.flatMap(r => [r.name, r.short])])) continue;
    items.push({
      sourceId: m.sourceId,
      snapshotId,
      title: m.title,
      meetingTime: m.meetingTime,
      rooms,
      remaining: pending.length,
      firstBlockId: pending[0].id,
    });
  }
  return page(items.sort(recent), params);
}

export function recordingList(people, params) {
  const samples = people.db
    .prepare('SELECT payload FROM voice_samples ORDER BY rowid DESC')
    .all()
    .map(row => JSON.parse(row.payload));
  const query = normalize(params.q),
    meetings = new Map(),
    directory = new Map(),
    groups = new Map(),
    clips = [];
  const personFor = id => {
    if (!directory.has(id)) directory.set(id, people.resolve(id));
    return directory.get(id);
  };
  const meetingFor = (source, snapshotId) => {
    const key = JSON.stringify([source.id, snapshotId]);
    if (!meetings.has(key)) meetings.set(key, readMeeting(people, source, snapshotId));
    return meetings.get(key);
  };
  function add(clip, person, meeting, block) {
    if (params.personId && person.id !== params.personId) return;
    if (
      !includes(query, [
        person.name,
        ...person.aliases,
        ...person.accounts.flatMap(a => [a.displayName, a.openId]),
        meeting.title,
        clip.label,
        block?.text,
      ])
    )
      return;
    const latest = {
      sourceId: meeting.sourceId,
      snapshotId: meeting.snapshotId,
      title: meeting.title,
      meetingTime: meeting.meetingTime,
    };
    if (params.group === 'clips') {
      clips.push({
        ...clip,
        ...latest,
        personId: person.id,
        personName: person.name,
        sourceTitle: meeting.title,
        blockId: block?.id,
        text: block?.text || '',
      });
      return;
    }
    const group = groups.get(person.id) || {
      person: {
        id: person.id,
        name: person.name,
        hasAvatar: people.hasAvatar ? people.hasAvatar(person) : !!person.accounts?.length,
        accounts: person.accounts.map(a => ({ displayName: a.displayName || '' })),
      },
      count: 0,
      needsReview: 0,
      sources: new Set(),
      latest,
    };
    group.count++;
    if (clip.needsReview) group.needsReview++;
    group.sources.add(meeting.sourceId);
    if (recent(latest, group.latest) < 0) group.latest = latest;
    groups.set(person.id, group);
  }
  if (params.scope === 'candidate') {
    if (people.sampleQuality) {
      const enrolled = new Map();
      for (const s of samples) {
        const list = enrolled.get(s.asset) || [];
        list.push(s);
        enrolled.set(s.asset, list);
      }
      for (const source of people.store.sources()) {
        if (source.kind !== 'meeting' || !source.snapshotId) continue;
        const m = meetingFor(source, source.snapshotId);
        if (m.snapshot.source?.transcriptOrigin?.timeline !== 'recording_elapsed') continue;
        const recording = (m.snapshot.media || []).find(
          item =>
            item.asset && (item.type === 'recording' || /^(audio|video)\//.test(item.mime || ''))
        );
        if (!recording) continue;
        for (const turn of m.turns) {
          const { block, binding, info } = turn;
          if (
            !Number.isInteger(block.startMs) ||
            !Number.isInteger(block.endMs) ||
            block.startMs < 0 ||
            block.endMs - block.startMs < 6000 ||
            block.overlap === true ||
            binding?.method === 'voice'
          )
            continue;
          const startMs = block.startMs,
            endMs = Math.min(block.endMs, startMs + 16000);
          if (recording.durationMs != null && endMs > recording.durationMs) continue;
          if (
            (enrolled.get(recording.asset) || []).some(s => s.startMs < endMs && startMs < s.endMs)
          )
            continue;
          if (!binding && (info.room || info.numbered || block.ambiguousEndpoint)) continue;
          const person =
            binding?.method === 'human' ? personFor(binding.personId) : m.platformPerson(turn);
          if (!person || (params.personId && person.id !== params.personId)) continue;
          const clip = { asset: recording.asset, startMs, endMs };
          if (people.sampleQuality(clip))
            add(
              {
                ...clip,
                id: JSON.stringify([m.sourceId, m.snapshotId, block.id]),
                label: info.label,
                status: 'candidate',
              },
              person,
              m,
              block
            );
        }
      }
    }
  } else {
    for (const s of samples) {
      if (params.personId && s.personId !== params.personId) continue;
      const source = people.store.getSource(s.sourceId);
      if (!source) continue;
      const m = meetingFor(source, s.snapshotId);
      const covered = m.turns.filter(
        ({ block }) =>
          Number.isFinite(block.startMs) &&
          block.startMs < s.endMs &&
          (Number.isFinite(block.endMs) ? block.endMs > s.startMs : block.startMs >= s.startMs)
      );
      const needsReview = covered.some(
        turn => turn.binding?.method === 'human' && turn.binding.personId !== s.personId
      );
      add({ ...s, needsReview }, personFor(s.personId), m, covered[0]?.block);
    }
  }
  if (params.group === 'clips')
    return page(
      clips.sort((a, b) => recent(a, b) || a.startMs - b.startMs || a.id.localeCompare(b.id)),
      params
    );
  const items = [...groups.values()].sort(
    (a, b) =>
      recent(a.latest, b.latest) ||
      a.person.name.localeCompare(b.person.name, 'zh-CN') ||
      a.person.id.localeCompare(b.person.id)
  );
  return page(
    items.map(({ sources, ...row }) => ({ ...row, sourceCount: sources.size })),
    params
  );
}
