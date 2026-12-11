import { canonical, sha } from './storage-utils.mjs';

export const recordId = (sourceId, snapshotId) => sourceId + '~' + snapshotId;
export function materialTime(value) {
  if (value == null || value === '') return null;
  const numeric = typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value));
  const time = numeric ? Number(value) * (Number(value) < 1e12 ? 1000 : 1) : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
export function recordedRange(snapshot, policy = {}) {
  const coverage = snapshot.source?.coverage || {},
    raw = coverage.actualWindow || coverage.window || snapshot.original?.window || {};
  let start = materialTime(raw.from ?? raw.start),
    end = materialTime(raw.to ?? raw.end);
  if (start == null || end == null) {
    let earliest = Infinity,
      latest = -Infinity;
    for (const block of snapshot.blocks || []) {
      if (!['message', 'message-excerpt'].includes(block.type)) continue;
      const ms = materialTime(block.createdAt);
      if (ms != null) {
        earliest = Math.min(earliest, ms);
        latest = Math.max(latest, ms);
      }
    }
    if (start == null && Number.isFinite(earliest)) start = earliest;
    if (end == null && Number.isFinite(latest)) end = latest + 1;
  }
  const from = materialTime(policy?.from),
    to = materialTime(policy?.to);
  return {
    from: start == null ? null : new Date(Math.max(start, from ?? start)).toISOString(),
    to: end == null ? null : new Date(Math.min(end, to ?? end)).toISOString(),
  };
}
export function savedBlocks(source, snapshot, range, references = {}) {
  const excluded = (references.excluded || []).filter(item => item.sourceId === source.id);
  return (snapshot.blocks || []).filter(block => {
    if (excluded.some(item => block.id.startsWith('sync-' + item.componentId + '-'))) return false;
    if (source.kind !== 'chat') return true;
    const time = materialTime(block.createdAt);
    return (
      ['message', 'message-excerpt'].includes(block.type) &&
      Number.isFinite(time) &&
      (!range?.from || time >= Date.parse(range.from)) &&
      (!range?.to || time < Date.parse(range.to))
    );
  });
}
export const recordToken = (snapshotId, blocks, range, bindings) =>
  sha(canonical([snapshotId, blocks.map(b => b.id), range, bindings]));
const accountId = v => v?.openId || v?.open_id || v?.member_id || v?.sender_id?.open_id || v?.id;
const named = v =>
  typeof v === 'string' ? v : v?.name || v?.display_name || v?.displayName || v?.aliases?.[0] || '';
const unique = rows => [...new Map(rows.filter(Boolean).map(p => [p.key, p])).values()];
export function cleanReadableText(value, maxLength = 220) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  raw = raw
    .replace(/^\d{10,13}\s+(?:未知发言人\s+)?/, '')
    .replace(/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+/, '')
    .trim();
  const extractJson = text => {
    const start = text.search(/[{[]/);
    if (start < 0) return null;
    const prefix = text.slice(0, start).trim();
    const candidate = text.slice(start).trim();
    try {
      const parsed = JSON.parse(candidate);
      const parts = [];
      const read = node => {
        if (Array.isArray(node)) return node.forEach(read);
        if (!node || typeof node !== 'object') return;
        for (const [key, item] of Object.entries(node)) {
          if (typeof item === 'string' && ['text', 'content', 'title', 'alt', 'name'].includes(key))
            parts.push(item);
          else if (typeof item === 'object') read(item);
        }
      };
      read(parsed);
      const body = parts
        .map(part => cleanReadableText(part, maxLength))
        .filter(Boolean)
        .join(' ')
        .trim();
      return [prefix, body || '卡片消息'].filter(Boolean).join(' ');
    } catch {
      return null;
    }
  };
  if (/^[{[]/.test(raw) || /[{[]\s*"(?:title|content|elements|template)"/.test(raw)) {
    const extracted = extractJson(raw);
    if (extracted) raw = extracted;
  }
  const clean = raw
    .replace(/<cite\b[^>]*\buser-name="([^"]+)"[^>]*><\/cite>/gi, '$1 ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, label) => label || '图片')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<img\b[^>]*>/gi, ' 图片 ')
    .replace(/<\/?[a-z][\w:-]*\b[^>]*>/gi, ' ')
    .replace(/^(?:#{1,6}|[-*])\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/@_user_\d+\s*/g, '')
    .replace(
      /&(?:nbsp|amp|lt|gt|quot);/g,
      entity => ({ '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' })[entity]
    )
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, maxLength);
}

export function recordRoster(source, snapshot, people, blocks, bindings = [], metadata = null) {
  const context = snapshot.source?.identityContext;
  const appearances = new Map((snapshot.people || []).map(a => [a.openId, a]));
  const cache = new Map();
  function person(value) {
    if (!value) return null;
    const id = accountId(value),
      name = named(value),
      key = id || name;
    if (!key) return null;
    if (cache.has(key)) return cache.get(key);
    const explicit = value.account || appearances.get(id)?.account,
      account = explicit || (context && id ? { ...context, openId: id } : null);
    const scoped =
      account &&
      ['feishu', 'lark'].includes(account.provider || 'feishu') &&
      account.tenant &&
      account.scope &&
      /^ou_[a-zA-Z0-9_-]+$/.test(account.openId);
    const known = scoped
      ? people.lookup(account)
      : id && /^ou_[a-zA-Z0-9_-]+$/.test(id)
        ? people.lookupByOpenId?.(id) || null
        : null;
    const entry = {
      key: known?.id || key,
      ...(id ? { accountId: id } : {}),
      name: known?.name || name || named(appearances.get(id)) || '',
      ...(known
        ? {
            id: known.id,
            hasAvatar: people.hasAvatar ? people.hasAvatar(known) : !!known.accounts?.length,
          }
        : scoped
          ? { appearance: id }
          : {}),
    };
    cache.set(key, entry);
    return entry;
  }
  if (source.kind === 'document') {
    const rawAuthors =
      snapshot.source?.authors ?? snapshot.source?.author ?? snapshot.document?.author;
    const explicit = (Array.isArray(rawAuthors) ? rawAuthors : [rawAuthors]).filter(Boolean);
    const fallbackIds = explicit.length
      ? []
      : [
          metadata?.ownerId && { id: metadata.ownerId, name: metadata.ownerName || '' },
          metadata?.latestModifyUser &&
            metadata.latestModifyUser !== metadata.ownerId && {
              id: metadata.latestModifyUser,
              name: metadata.latestModifyUserName || '',
            },
        ].filter(Boolean);
    const members = unique([...explicit, ...fallbackIds].map(person)).filter(
      member => member.name || member.id
    );
    return {
      members,
      total: snapshot.source?.authorCount ?? (members.length || null),
      basis: explicit.length ? 'author' : members.length ? 'maintainer' : 'unknown',
    };
  }
  if (source.kind === 'chat') {
    const roster = snapshot.memberSnapshot || {},
      members = unique((roster.users || roster.members || []).map(person));
    const senders = unique(
      blocks.map(b => person(b.sender || b.author || (b.authorId ? { id: b.authorId } : null)))
    );
    return {
      members,
      senders,
      total: roster.user_total ?? (roster.has_more === false ? members.length : null),
      at: roster.capturedAt || null,
    };
  }
  if (source.kind !== 'meeting') return null;
  const raw = snapshot.original?.participants?.participants || snapshot.source?.participants || [];
  const rows = raw.filter(
    p =>
      (p.user_type == null || Number(p.user_type) === 1) &&
      (p.first_join_time == null || Number(p.first_join_time) > 0)
  );
  const bound = new Map(bindings.map(b => [b.personId, people.resolve(b.personId)]));
  const speakers = unique(
    [...bound.values()].map(p => ({
      key: p.id,
      id: p.id,
      name: p.name,
      hasAvatar: people.hasAvatar ? people.hasAvatar(p) : !!p.accounts?.length,
    }))
  );
  const marked = new Set(speakers.map(p => p.key)),
    quiet = new Set();
  for (const row of rows) {
    const p = person(row);
    if (!p) continue;
    if (row.spoke === true) marked.add(p.key);
    if (row.spoke === false) quiet.add(p.key);
  }
  const members = unique([...rows.map(person), ...speakers]);
  const spoken = members.filter(p => marked.has(p.key)),
    silent = members.filter(p => !marked.has(p.key) && quiet.has(p.key));
  const unknown = members.filter(p => !marked.has(p.key) && !quiet.has(p.key));
  const seg = new Set(bindings.filter(b => b.segmentId).map(b => b.segmentId)),
    labels = new Set(bindings.filter(b => !b.segmentId).map(b => b.label));
  const pending = new Set(
    blocks
      .filter(b => b.type === 'transcript' && !seg.has(b.id))
      .map(b => String(b.speakerId ?? b.speaker_id ?? b.speaker?.id ?? b.speaker ?? ''))
      .filter(v => v && !labels.has(v))
  );
  const src = snapshot.source || {},
    total = ['people', 'platform_accounts'].includes(src.participantCountBasis)
      ? (src.participantCount ?? null)
      : null;
  return {
    members,
    spoken,
    silent,
    unknown,
    total,
    rooms: src.meetingRooms || 0,
    accounts: src.participantAccounts ?? null,
    pendingLabels: pending.size,
  };
}
