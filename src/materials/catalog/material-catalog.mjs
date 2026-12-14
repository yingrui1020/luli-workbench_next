import { selectedChatAssets } from '../../shared/chat-assets.mjs';
import { readConversation } from './chat-conversation.mjs';
import { recordScope, savedOrganizations, existingBrief } from '../store/material-brief.mjs';
import { AppError, canonical } from '../../shared/storage-utils.mjs';
import { materialText } from '../store/material-library.mjs';
import { meetingRosterSnapshot } from '../../people/meeting-directory.mjs';
import {
  cleanReadableText,
  materialTime as time,
  recordId,
  recordedRange,
  recordRoster,
  recordToken,
  savedBlocks,
} from '../../shared/material-record.mjs';
import { dictionaryBlock } from '../../shared/dictionary-evidence.mjs';
import { displayVersions, meetingSummary } from './version-classifier.mjs';
import { unifiedSearch } from './unified-search.mjs';
import {
  describeRecord,
  displayedVersions,
  materialEntries,
  recordsFor,
  selectionDescriptor,
  selectRecords,
  updateEntries,
} from './select-material-records.mjs';
import { messageMatches, normalized, projectChat } from './material-search-fields.mjs';

const text = materialText;
const dayInShanghai = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });

function blockExcerpt(block) {
  const value =
    block.text || block.quotedText || block.quote || block.text_run?.text || text(block);
  const lines = String(value || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
  return readableExcerpt(lines.filter((s, i) => i === 0 || s !== lines[i - 1]).join(' '));
}
function readableExcerpt(value) {
  return cleanReadableText(value, 220);
}
const page = (items, { offset = 0, limit = 50 } = {}) => {
  offset = Math.max(0, Number(offset) || 0);
  limit = Math.min(200, Math.max(1, Number(limit) || 50));
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    offset,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
};
const summaryText = value =>
  typeof value === 'string'
    ? value
    : typeof value?.document?.content === 'string'
      ? value.document.content
      : null;
const meetingPartStatus = (declared, present) =>
  present ? 'acquired' : declared === 'acquired' ? 'unavailable' : declared || 'unknown';
const meetingSummaryStatus = snapshot =>
  meetingPartStatus(snapshot.source?.coverage?.parts?.summary, meetingSummary(snapshot));
const versionMetadata = version => ({
  versionLabel: version?.versionLabel ?? null,
  versionBump: ['initial', 'minor', 'major'].includes(version?.versionBump)
    ? version.versionBump
    : null,
  versionReason: version?.versionReason || '',
});

export function uncoveredRanges(range, records, asOf = Date.now()) {
  if (!range?.from) return [];
  const from = time(range.from),
    to = Math.min(time(range.to) ?? asOf, asOf);
  if (from == null || to <= from) return [];
  const intervals = records
    .flatMap(record => {
      if (record.complete && time(record.to) <= time(record.at)) return [[record.from, record.to]];
      if (record.actualComplete && time(record.actualTo) <= time(record.at))
        return [[record.from, record.actualTo]];
      return [];
    })
    .map(([start, end]) => [Math.max(from, time(start)), Math.min(to, time(end))])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  let cursor = from;
  const gaps = [];
  for (const [start, end] of intervals) {
    if (start > cursor)
      gaps.push({ from: new Date(cursor).toISOString(), to: new Date(start).toISOString() });
    cursor = Math.max(cursor, end);
  }
  if (cursor < to)
    gaps.push({ from: new Date(cursor).toISOString(), to: new Date(to).toISOString() });
  return gaps;
}

/** Views derive from shared immutable materials and decisions; no business facts live here. */
export class MaterialCatalog {
  constructor(store, { registry, people, library }) {
    this.store = store;
    this.registry = registry;
    this.people = people;
    this.library = library;
    library.registry = registry;
    library.catalog = this;
  }
  versions(id, usage = 'all') {
    const source = this.store.getSource(id);
    return source
      ? displayVersions(this.store, source).filter(
          version =>
            usage === 'all' || this.registry.state(id, version.snapshotId).effective === usage
        )
      : [];
  }
  syncStatus(id) {
    const pendingItems = this.store.sync.openItems(id);
    return {
      confirmedProgress: this.store.sync.progress(id),
      pendingItems,
      pendingCount: pendingItems.length,
    };
  }
  materialMetadata(id, snapshotId) {
    const source = this.store.getSource(id);
    let version = snapshotId ? this.store.version(id, snapshotId) : null;
    if (version && !version.versionBump && source?.kind && source.kind !== 'chat')
      version = displayVersions(this.store, source).find(row => row.snapshotId === snapshotId);
    return { ...versionMetadata(version), ...this.store.pendingSummary(id) };
  }
  selectionText(source, snapshotId) {
    const snapshot = this.library.readableSnapshot(source, snapshotId);
    const title = snapshot.source?.title || source.title || '未命名资料';
    const summary =
      source.kind === 'meeting'
        ? meetingSummaryStatus(snapshot)
        : (!snapshot.readScope?.restricted &&
            this.derivations?.summary(source.id, snapshotId)?.summary) ||
          summaryText(snapshot.derived?.summary);
    return (title + ' ' + (typeof summary === 'string' ? summary : '')).toLowerCase();
  }
  metadata(
    source,
    snapshotId,
    { compactPending = false } = {},
    snapshot = snapshotId ? this.library.readableSnapshot(source, snapshotId) : {}
  ) {
    const base = this.library.metadata(source, snapshotId, snapshot);
    const own = snapshot.source || {},
      usage = this.registry.state(source.id, snapshotId),
      config = this.registry.settings(source.id);
    const author = own.author ?? snapshot.document?.author ?? null,
      online = this.registry.metadata(source.id, snapshotId, snapshot.source);
    const brief =
      !snapshot.readScope?.restricted && this.derivations?.summary(source.id, snapshotId);
    const versions = displayVersions(this.store, source),
      version = versions.find(v => v.snapshotId === snapshotId);
    return {
      ...base,
      ...(compactPending
        ? {
            confirmedProgress: this.store.sync.progress(source.id),
            ...this.store.pendingSummary(source.id),
          }
        : this.syncStatus(source.id)),
      ...versionMetadata(version),
      latestVersionLabel:
        versions.find(v => v.snapshotId === source.snapshotId)?.versionLabel ?? null,
      usage: usage.effective,
      decision: usage,
      role: config.role,
      purpose: config.purpose,
      author,
      revisedAt: base.revisedAt || online?.localModifiedAt || null,
      remoteRevisedAt: online?.modifiedAt || null,
      syncState: online?.syncState || 'unknown',
      summary:
        brief?.summary ||
        (!snapshot.readScope?.restricted && summaryText(snapshot.derived?.summary)) ||
        null,
      summaryOrigin: brief?.origin || snapshot.derived?.provider || null,
      summaryBasis: brief?.basis || null,
      summaryExecution: brief?.execution || null,
      fetchedAt: base.capturedAt,
      newerPendingVersion:
        !!source.snapshotId &&
        snapshotId !== source.snapshotId &&
        this.registry.state(source.id, source.snapshotId).effective === 'pending',
    };
  }
  conversation(source, options) {
    return readConversation(this, source, options);
  }
  meeting(source, snapshotId) {
    const snapshot = meetingRosterSnapshot(
        source,
        this.library.readableSnapshot(source, snapshotId)
      ),
      coverage = snapshot.source?.coverage || {},
      turns = (snapshot.blocks || []).filter(
        block =>
          block.type === 'transcript' &&
          (Number.isFinite(block.startMs) || block.speakerId != null || block.speaker != null)
      );
    const labels = new Set(
      turns
        .map(block =>
          String(block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? '')
        )
        .filter(Boolean)
    );
    const bindings = this.people.bindings(source.id, snapshotId);
    const persons = new Set();
    let unresolved = 0;
    for (const block of turns) {
      const label = String(
        block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? ''
      );
      const binding =
        bindings.find(binding => binding.segmentId === block.id) ||
        bindings.find(binding => binding.label === label && !binding.segmentId);
      if (!binding) unresolved++;
      else persons.add(this.people.resolve(binding.personId).id);
    }
    const recording = (snapshot.media || []).some(
      item => item.asset && (item.type === 'recording' || /^(audio|video)\//.test(item.mime || ''))
    );
    return {
      meetingTime: snapshot.source?.publishedAt || null,
      durationMs: snapshot.source?.durationMs ?? null,
      voiceEngine: this.people.voiceStatus?.() || { ready: false, state: 'not_enabled' },
      participantCount: ['people', 'platform_accounts'].includes(
        snapshot.source?.participantCountBasis
      )
        ? snapshot.source.participantCount
        : null,
      participantCountBasis: snapshot.source?.participantCountBasis,
      participantAccounts: snapshot.source?.participantAccounts,
      meetingRooms: snapshot.source?.meetingRooms,
      otherEndpoints: snapshot.source?.otherEndpoints,
      speakerCount: turns.length && unresolved === 0 ? persons.size : null,
      speakerLabelCount: labels.size,
      identifiedSpeakers: persons.size,
      unresolvedTurns: unresolved,
      transcript: meetingPartStatus(
        coverage.parts?.transcript,
        snapshot.blocks?.some(row => row.type === 'transcript' && row.text?.trim())
      ),
      summary: meetingSummaryStatus(snapshot),
      recording: recording
        ? 'acquired'
        : coverage.parts?.recording === 'acquired'
          ? 'unavailable'
          : coverage.parts?.recording || 'unknown',
      speakerBindings: bindings.map(binding => ({
        ...binding,
        personName: this.people.resolve(binding.personId).name,
      })),
      processing: [
        {
          step: 'acquire',
          label: '获取会议资料',
          state:
            coverage.complete === true ? 'complete' : source.snapshotId ? 'partial' : 'pending',
        },
        { step: 'text', label: '准备文字内容', state: turns.length ? 'complete' : 'pending' },
        {
          step: 'speakers',
          label: '识别发言人',
          state: !turns.length
            ? 'pending'
            : unresolved === 0
              ? 'complete'
              : persons.size
                ? 'partial'
                : 'pending',
        },
      ],
    };
  }
  recordParts(source, snapshotId, options) {
    const snapshot = this.library.readableSnapshot(source, snapshotId),
      item = this.metadata(source, snapshotId, options, snapshot);
    const range =
      source.kind === 'chat'
        ? recordedRange(snapshot, this.registry.effective(source.id).range)
        : null;
    const blocks = savedBlocks(source, snapshot, range, this.registry.referenceScope?.()),
      bindings = source.kind === 'meeting' ? this.people.bindings(source.id, snapshotId) : [];
    Object.assign(item, {
      recordId: recordId(source.id, snapshotId),
      snapshotId,
      blockCount: blocks.length,
      messageRange: range,
      recordToken: recordToken(snapshotId, blocks, range, bindings),
    });
    if (source.kind === 'meeting') Object.assign(item, this.meeting(source, snapshotId));
    if (source.kind === 'chat') {
      const dates = new Map();
      for (const b of blocks) {
        const day = dayInShanghai.format(new Date(time(b.createdAt)));
        dates.set(day, (dates.get(day) || 0) + 1);
      }
      Object.assign(item, {
        messages: blocks.length,
        messageDistribution: [...dates].sort().map(([date, count]) => ({ date, count })),
        gaps: uncoveredRanges(
          range,
          this.registry.coverage(source.id),
          time(snapshot.source?.capturedAt)
        ),
      });
    }
    return { snapshot, item, blocks, bindings };
  }
  selectionItem(source, snapshotId) {
    const { item } = this.recordParts(source, snapshotId, { compactPending: true });
    const {
      id,
      recordId,
      kind,
      title,
      usage,
      recordToken,
      blockCount,
      capturedAt,
      messageRange,
      messages,
      gaps,
      author,
      summary,
      revisedAt,
      fetchedAt,
      meetingTime,
      transcript,
      recording,
      versionLabel,
      versionBump,
      versionReason,
      pendingCount,
      pendingItems,
    } = item;
    const aliases = this.store.db
      .prepare('SELECT id FROM source_aliases WHERE source_id=?')
      .all(id)
      .map(row => row.id);
    return {
      id,
      recordId,
      snapshotId,
      kind,
      title,
      usage,
      recordToken,
      blockCount,
      capturedAt,
      messageRange,
      messages,
      gaps,
      aliases,
      author: typeof author === 'string' ? author : author?.name,
      summary,
      revisedAt,
      fetchedAt,
      meetingTime,
      transcript,
      recording,
      versionLabel,
      versionBump,
      versionReason,
      pendingCount,
      pendingItems,
    };
  }
  savedRecord(source, snapshotId, { roster = true, compactPending = false } = {}) {
    const { snapshot, item, blocks, bindings } = this.recordParts(source, snapshotId, {
      compactPending,
    });
    const saved = this.store.versions(source.id),
      scope = recordScope(item);
    item.versionNumber = saved.length - saved.findIndex(v => v.snapshotId === snapshotId);
    const organized =
      this.derivations && scope && !snapshot.readScope?.restricted
        ? savedOrganizations(this.store.db, source.id).get(canonical(scope))
        : null;
    const legacy = snapshot.readScope?.restricted
      ? null
      : this.derivations?.summary(source.id, snapshotId);
    const humanSummary =
      source.kind === 'manual'
        ? snapshot.source?.summary || summaryText(snapshot.derived?.summary)
        : null;
    item.brief = humanSummary
      ? { summary: humanSummary, origin: '提交人摘要', evidence: [] }
      : this.derivations
        ? existingBrief(this.store.db, organized, legacy)
        : null;
    item.hasOrganization = !!organized;
    item.canBackfill = !!organized?.findings.length && !item.brief && item.usage === 'active';
    item.submitter =
      source.kind === 'manual'
        ? snapshot.source?.submitterName ||
          { human: '人工提交', agent: 'Agent 代录' }[
            snapshot.source?.submittedBy || source.submittedBy
          ] ||
          '未注明'
        : null;
    const finding = organized?.findings[0],
      platform =
        source.kind === 'meeting'
          ? summaryText(snapshot.derived?.summaryText) || summaryText(snapshot.derived?.summary)
          : null;
    const platformOrigin =
      snapshot.derived?.noteSummaryOrigin ||
      (snapshot.original?.note || snapshot.derived?.noteMarkdown ? '飞书智能纪要' : '飞书妙记总结');
    if (source.kind === 'meeting') {
      item.meetingArtifacts = snapshot.source?.meetingArtifacts || null;
      item.noteMarkdown = snapshot.derived?.noteMarkdown || null;
    }
    const ordered =
      source.kind === 'chat'
        ? [...blocks].sort((a, b) => time(b.createdAt) - time(a.createdAt))
        : blocks;
    const normalized = value => value.replace(/\s+/g, '').toLocaleLowerCase();
    const title = normalized(item.title);
    let excerpt = '';
    const first = ordered.find(block => {
      if (source.kind === 'meeting' && block.type !== 'transcript') return false;
      excerpt = blockExcerpt(block);
      return excerpt && normalized(excerpt) !== title;
    });
    const who = first?.sender?.name || first?.author?.name || first?.authorName || '';
    const fallback =
      platform || (source.kind === 'chat' && who ? who + '：' : '') + (first ? excerpt : '');
    item.summaryPreview = item.brief
      ? { text: item.brief.summary, origin: item.brief.origin || '摘要' }
      : finding
        ? { text: finding.text, origin: finding.kind + '摘录 · 摘要待补' }
        : {
            text: fallback.replace(/\s+/g, ' ').trim().slice(0, 220),
            origin: platform
              ? platformOrigin
              : first
                ? source.kind === 'chat'
                  ? '末条消息'
                  : source.kind === 'meeting'
                    ? '发言摘录'
                    : '原文摘录'
                : '',
          };
    item.summaryPreview.text = readableExcerpt(item.summaryPreview.text);
    if (!item.summaryPreview.text && organized?.noFindingsReason)
      item.summaryPreview = {
        text: readableExcerpt(organized.noFindingsReason),
        origin: '整理说明',
      };
    if (!item.summaryPreview.text && ordered.some(b => normalized(blockExcerpt(b)) === title))
      item.summaryPreview = { text: '仅有标题', origin: '' };
    if (roster)
      item.roster = recordRoster(
        source,
        meetingRosterSnapshot(source, snapshot),
        this.people,
        blocks,
        bindings,
        source.kind === 'document'
          ? this.registry.metadata(source.id, snapshotId, snapshot.source)
          : null
      );
    return item;
  }
  appearanceAccount({ id, snapshotId, appearance }) {
    const source = this.store.getSource(id);
    if (
      !source ||
      !/^ou_[a-zA-Z0-9_-]+$/.test(appearance || '') ||
      !this.store.versions(source.id).some(v => v.snapshotId === snapshotId)
    )
      throw new AppError('原文中没有此头像', 404);
    const snap = meetingRosterSnapshot(source, this.library.readableSnapshot(source, snapshotId)),
      ctx = snap.source?.identityContext;
    const matches = v =>
      [v?.id, v?.member_id, v?.openId, v?.open_id, v?.account?.openId].includes(appearance);
    const author = snap.source?.authors || snap.source?.author || snap.document?.author;
    const row = [
      ...(snap.people || []),
      ...(snap.memberSnapshot?.users || []),
      ...(snap.original?.participants?.participants || []),
      ...(Array.isArray(author) ? author : [author]),
      ...(snap.blocks || []).map(b => b.sender || b.author),
    ].find(matches);
    if (!row || (!row.account && !ctx)) throw new AppError('原文未提供可核验的头像账号', 404);
    return [row.account || { ...ctx, openId: appearance }];
  }
  list(options = {}) {
    const { records, kind = 'all', usage = 'active', q = '', offset, limit, lite } = options;
    if (!['all', 'latest'].includes(records)) return unifiedSearch(this, options);
    if (String(q).length > 300 || !['all', 'active', 'pending', 'retained'].includes(usage))
      throw new AppError('资料筛选无效');
    const terms = normalized(q).split(/\s+/).filter(Boolean);
    const candidates = [];
    for (const source of this.store.sources()) {
      if (!this.registry.inScope(source.id) || (kind !== 'all' && kind !== source.kind)) continue;
      const versions = this.versions(source.id, usage);
      for (const v of records === 'latest' && source.kind !== 'chat'
        ? versions.slice(0, 1)
        : versions) {
        const read = () =>
          this.savedRecord(source, v.snapshotId, { roster: !lite, compactPending: true });
        let item;
        if (terms.length) {
          item = read();
          const snap = this.library.readableSnapshot(source, v.snapshotId);
          const body = [
            item.title,
            item.summaryPreview?.text,
            item.submitter,
            ...(item.roster?.members || []).map(p => p.name),
            ...(item.roster?.senders || []).map(p => p.name),
            ...savedBlocks(source, snap, item.messageRange).map(text),
          ]
            .join(' ')
            .toLowerCase();
          if (terms.some(term => !body.includes(term))) continue;
        }
        candidates.push({ source, v, read: item ? () => item : read });
      }
    }
    candidates.sort(
      (a, b) =>
        (time(b.v.capturedAt) || 0) - (time(a.v.capturedAt) || 0) ||
        recordId(a.source.id, a.v.snapshotId).localeCompare(recordId(b.source.id, b.v.snapshotId))
    );
    const result = page(candidates, { offset, limit });
    return {
      ...result,
      items: result.items.map(row => row.read()),
      kind,
      usage,
      contractVersion: 2,
    };
  }
  detail({
    id,
    snapshotId,
    section = 'body',
    usage = snapshotId ? 'all' : 'active',
    offset = 0,
    limit = 100,
    blockId,
    speechQuery = '',
    q = '',
    hit = 0,
    from,
    to,
    readback = false,
    recordKeys,
    forRelations,
  } = {}) {
    const sources = materialEntries(this, id);
    if (!sources.length) throw new AppError('资料不存在或当前不可读', 404);
    let keys;
    if (recordKeys !== undefined) {
      try {
        keys = typeof recordKeys === 'string' ? JSON.parse(recordKeys) : recordKeys;
      } catch {
        throw new AppError('保存记录范围格式无效');
      }
      if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string'))
        throw new AppError('保存记录范围格式无效');
      keys = new Set(keys);
    }
    const allRows = recordsFor(this, sources);
    const rows = keys ? allRows.filter(r => keys.has(r.recordId)) : allRows;
    const { latest, visible } = selectRecords(this, rows, { usage });
    const origin = this.store.getSource(id);
    if (snapshotId && origin && !this.registry.inScope(origin.id))
      throw new AppError('这条原文当前不可读', 404);
    const entries = sources.map(s => ({
      id: s.id,
      title: s.title,
      url: s.url,
      state: this.registry.entryState?.(s.id) ?? null,
    }));
    const context = {
      materialId: this.store.materialId?.(id) || id,
      entries,
      entryIds: entries.map(s => s.id),
      updateEntryIds: updateEntries(this, sources),
      versions: displayedVersions(this, visible, r => ({
        ...describeRecord(r),
        current: r === latest,
      })),
      ...(forRelations === '1' && { savedRecords: visible.map(r => selectionDescriptor(this, r)) }),
    };
    if (!allRows.length && !keys && !snapshotId && usage === 'all') {
      const source = sources[0];
      return {
        ...context,
        source: {
          id: source.id,
          kind: source.kind,
          title: source.title,
          url: source.url,
          materialId: context.materialId,
          entryIds: context.entryIds,
          updateEntryIds: context.updateEntryIds,
          hasContent: false,
          awaitingContent: true,
          snapshotId: null,
          records: [],
        },
        section,
        items: [],
        total: 0,
        offset: 0,
        nextOffset: null,
        contractVersion: 2,
      };
    }
    let chosen = readback === true && origin ? visible.find(r => r.sourceId === origin.id) : latest;
    if (snapshotId) {
      const belongs = row =>
        row.snapshotId === snapshotId && (!origin || row.sourceId === origin.id);
      if (!rows.some(belongs)) throw new AppError('该版本不属于这份资料', 404);
      chosen = visible.find(belongs);
    }
    if (!chosen) throw new AppError('当前状态下没有可读的资料版本', 404);
    const source = chosen.source;
    id = source.id;
    const { materialId } = context;
    if (
      !snapshotId &&
      source.kind === 'chat' &&
      ['body', 'images', 'attachments', 'comments'].includes(section)
    ) {
      const checking = readback === true;
      const allowed = visible.filter(r => !checking || r.sourceId === id);
      const chat = this.conversation(source, {
        usage,
        sourceIds: checking ? [source.id] : context.entryIds,
        ...(keys && { records: allowed.map(describeRecord) }),
        from,
        to,
        readback: checking,
      });
      if (!chat.versions.length) throw new AppError('当前状态下没有资料版本', 404);
      let items = chat.items;
      const warnings = [...chat.warnings];
      const terms = normalized(speechQuery || q)
        .split(/\s+/)
        .filter(Boolean);
      if (terms.join(' ').length > 300) throw new AppError('查找内容过长');
      const matches = messageMatches(items, terms);
      const index = matches.length
        ? (((Number(hit) || 0) % matches.length) + matches.length) % matches.length
        : 0;
      const target = blockId || matches[index]?.blockId || null;
      if (section !== 'body') {
        items = [];
        const groups = new Map();
        for (const m of chat.items) {
          if (m.deleted || m.revisionUncertain) continue;
          const key = recordId(m.sourceId || id, m.snapshotId);
          if (!groups.has(key))
            groups.set(key, { sourceId: m.sourceId || id, snapshotId: m.snapshotId, ids: [] });
          groups.get(key).ids.push(m.blockId);
        }
        for (const group of groups.values()) {
          const entry = sources.find(s => s.id === group.sourceId);
          const snap = this.library.readableSnapshot(entry, group.snapshotId);
          const assets = selectedChatAssets(snap, group.ids);
          if (assets.unknownMediaScope) warnings.push('部分附件无法定位到当前可读消息');
          const list =
            section === 'comments' ? [] : assets[section === 'images' ? 'media' : 'attachments'];
          items.push(
            ...list.map(item => ({
              ...item,
              sourceId: group.sourceId,
              snapshotId: group.snapshotId,
            }))
          );
        }
      }
      if (target) {
        const pos = items.findIndex(m => (m.blockId || m.id) === target);
        if (pos >= 0) offset = Math.floor(pos / Number(limit || 100)) * Number(limit || 100);
      }
      const row = projectChat(
        this,
        this.savedRecord(source, chosen.snapshotId),
        chat,
        matches,
        chat.versions
      );
      return {
        ...context,
        source: {
          ...row,
          materialId,
          entryIds: context.entryIds,
          updateEntryIds: context.updateEntryIds,
          hasContent: true,
          records: allowed.map(r => selectionDescriptor(this, r)),
        },
        ...(checking
          ? { items, total: items.length, offset: 0, nextOffset: null }
          : page(items, { offset, limit })),
        section,
        range: chat.range,
        memberSnapshot: chat.memberSnapshot,
        distribution: chat.distribution,
        coveredSpans: chat.coveredSpans || [],
        unidentified: chat.unidentified || [],
        gaps: chat.gaps,
        recentMessageAt: row.recentMessageAt,
        lastCheckedAt: row.lastCheckedAt,
        navigation: { matches: matches.length, hit: index, target },
        warnings: [...new Set(warnings)],
        contractVersion: 2,
      };
    }
    snapshotId = chosen.snapshotId;
    let navigation;
    if (source.kind === 'meeting' && section === 'body') {
      const snapshot = this.library.readableSnapshot(source, snapshotId),
        turns = (snapshot.blocks || []).filter(b => b.type === 'transcript');
      const bindings = this.people.bindings(source.id, snapshotId),
        names = new Map();
      for (const b of bindings)
        names.set(
          b.segmentId ? 'block:' + b.segmentId : 'label:' + b.label,
          this.people.resolve(b.personId).name
        );
      const anchors = [],
        matches = [],
        needle = String(speechQuery).trim().toLowerCase();
      if (needle.length > 300) throw new AppError('查找内容过长');
      let priorBucket = -1,
        priorChapter = '';
      for (const b of turns) {
        const ms = Number(b.startMs),
          bucket = Number.isFinite(ms) ? Math.floor(ms / 900000) : null,
          chapter = typeof b.chapter === 'string' ? b.chapter : b.chapter?.title;
        if (
          (chapter && chapter !== priorChapter) ||
          (!chapter && bucket !== null && bucket !== priorBucket)
        ) {
          anchors.push({ blockId: b.id, ms, title: chapter || '' });
          priorBucket = bucket;
          priorChapter = chapter || '';
        }
        if (
          needle &&
          [
            b.text,
            b.speaker?.name || b.speaker,
            names.get('block:' + b.id) ||
              names.get('label:' + String(b.speakerId ?? b.speaker ?? '')),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(needle)
        )
          matches.push(b.id);
      }
      const index = matches.length
        ? (((Number(hit) || 0) % matches.length) + matches.length) % matches.length
        : 0;
      if (needle) blockId = matches[index] || null;
      navigation = {
        turns: turns.length,
        anchors,
        matches: matches.length,
        hit: index,
        target: blockId || null,
      };
    }
    const detail = this.library.detail({ id, snapshotId, section, offset, limit, blockId });
    Object.assign(detail, context);
    const record = {
      ...this.savedRecord(source, snapshotId),
      materialId,
      entryIds: context.entryIds,
      updateEntryIds: context.updateEntryIds,
      hasContent: true,
      records: [selectionDescriptor(this, chosen)],
      latestVersionLabel: latest?.versionLabel ?? null,
    };
    if (source.kind === 'chat' && section === 'body') {
      const snapshot = this.library.readableSnapshot(source, snapshotId);
      const blocks = savedBlocks(
        source,
        snapshot,
        record.messageRange,
        this.registry.referenceScope?.()
      ).sort((a, b) => time(a.createdAt) - time(b.createdAt));
      if (blockId) {
        const index = blocks.findIndex(b => b.id === blockId);
        if (index >= 0)
          offset = Math.floor(index / (Number(limit) || 100)) * (Number(limit) || 100);
      }
      const result = page(blocks, { offset, limit });
      return {
        ...detail,
        ...result,
        items: result.items.map(b => ({
          ...dictionaryBlock(snapshot, b),
          sourceId: source.id,
          snapshotId,
          blockId: b.id,
        })),
        source: record,
        range: record.messageRange,
        gaps: record.gaps,
      };
    }
    return {
      ...detail,
      source: record,
      navigation,
      items: detail.items.map(item => ({
        ...item,
        sourceId: source.id,
        snapshotId,
        blockId: item.id,
      })),
      contractVersion: 2,
    };
  }
}
