import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { savedOrganizations, existingBrief, briefId } from '../store/material-brief.mjs';
import { recordChange } from '../store/catalog-state.mjs';
import { materialText } from '../store/material-library.mjs';
import { readMeeting, speakerEndpoint } from '../../people/meeting-speech.mjs';

export const findingKinds = ['要点', '提议', '决定', '待办', '待确认'];
const named = value =>
  typeof value === 'string'
    ? value
    : value?.name || value?.display_name || value?.displayName || '';
const requireText = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) throw new AppError(label + '不能为空', 422);
  return value.trim();
};
function finiteDate(value) {
  if (
    typeof value !== 'string' ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new AppError('请选择含起止时间的群聊时段');
  return new Date(value).toISOString();
}
export function organizationScope(source, input) {
  if (!source || !['meeting', 'document', 'chat'].includes(source.kind))
    throw new AppError('请选择会议、文档或群聊', 404);
  if (source.kind === 'chat') {
    const from = finiteDate(input.from),
      to = finiteDate(input.to);
    if (from >= to) throw new AppError('结束时间须晚于开始时间');
    return {
      sourceId: source.id,
      kind: 'chat',
      from,
      to,
      ...(input.materialId && { materialId: input.materialId }),
    };
  }
  if (!input.snapshotId) throw new AppError('请选择要整理的资料版本');
  return { sourceId: source.id, kind: source.kind, snapshotId: input.snapshotId };
}

function speakerContext(people, source, snapshotId) {
  const meeting = readMeeting(people, source, snapshotId),
    candidates = new Map(),
    turns = new Map();
  const raw = meeting.snapshot.source || {},
    identity = raw.identityContext || source.participantDirectory?.context;
  function add(key, name, person) {
    if (!name) return null;
    const id = person?.id || key || name;
    if (!candidates.has(id))
      candidates.set(id, {
        key: id,
        name,
        ...(person
          ? {
              personId: person.id,
              hasAvatar: people.hasAvatar ? people.hasAvatar(person) : !!person.accounts?.length,
            }
          : {}),
      });
    return id;
  }
  for (const row of meeting.joined) {
    if (row.user_type != null && Number(row.user_type) !== 1) continue;
    const id = row.account?.openId || row.openId || row.open_id || row.id,
      account = row.account || (identity && { ...identity, openId: id });
    const person =
      account?.tenant && account.scope && /^ou_[\w-]+$/.test(account.openId)
        ? people.lookup(account)
        : null;
    add(id, person?.name || named(row), person);
  }
  for (const turn of meeting.turns) {
    const { info, block, binding } = turn;
    const human = binding?.method === 'human',
      qualified = !info.room && !info.numbered && !block.ambiguousEndpoint;
    const person = human
      ? people.resolve(binding.personId)
      : qualified
        ? meeting.platformPerson(turn)
        : null;
    const status = human ? '人工更正' : person || info.signed ? '飞书署名' : '待核对';
    const name = person?.name || info.display;
    let candidate = null;
    if (status !== '待核对') {
      const matches = [...candidates.values()].filter(p => p.name === name);
      candidate = !person && matches.length === 1 ? matches[0].key : add(person?.id, name, person);
    }
    const group = info.numbered && meeting.stable.has(info.label);
    turns.set(block.id, {
      label: info.label,
      display: info.display,
      room: info.room,
      status,
      name,
      candidate,
      group: group ? info.label : null,
      endpoint: speakerEndpoint(block) || info.room || '',
    });
  }
  return { meeting, turns, candidates: [...candidates.values()] };
}

const speakerVersion = turns =>
  sha(
    canonical(
      [...turns].filter(([, s]) => s.status === '人工更正').map(([id, s]) => [id, s.candidate])
    )
  );

function citations(items, refs) {
  if (!Array.isArray(refs) || !refs.length) throw new AppError('每条判断都需要原文依据', 422);
  return refs.map(ref => {
    const row = items.get(ref?.ref);
    if (!row || typeof ref.quote !== 'string' || !ref.quote.trim() || !row.text.includes(ref.quote))
      throw new AppError('引用须逐字出自所选范围内的原文', 422);
    return {
      sourceId: row.sourceId,
      snapshotId: row.snapshotId,
      blockId: row.blockId,
      quote: ref.quote,
      ...(row.startMs != null ? { startMs: row.startMs } : {}),
      ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    };
  });
}

export function verifyBrief(reading, brief) {
  const summary = requireText(brief?.summary, '短摘要');
  if (summary.length > 500 || /[\r\n]/.test(summary))
    throw new AppError('短摘要应为一段不超过 500 字的纯文本', 422);
  if (!Array.isArray(brief.evidence) || brief.evidence.length > 20)
    throw new AppError('请提供 1 至 20 处摘要原文依据', 422);
  return {
    summary,
    evidence: citations(new Map(reading.blocks.map(row => [row.ref, row])), brief.evidence),
  };
}

export function verifyOrganization(reading, draft) {
  if (!Array.isArray(draft?.findings) || !Array.isArray(draft.speakers))
    throw new AppError('请分别提交整理结论和发言人建议', 422);
  if (!draft.findings.length && !draft.noFindingsReason?.trim())
    throw new AppError('没有可整理的结论时，请说明原文情况', 422);
  const rows = new Map(reading.blocks.map(row => [row.ref, row]));
  const findings = draft.findings.map(finding => {
    if (!findingKinds.includes(finding?.kind)) throw new AppError('结论类型无效', 422);
    return {
      kind: finding.kind,
      text: requireText(finding.text, '结论'),
      evidence: citations(rows, finding.evidence),
    };
  });
  const seen = new Set();
  const speakers = draft.speakers.map(proposal => {
    const row = rows.get(proposal?.target),
      speaker = row?.speaker;
    if (!speaker || speaker.status !== '待核对')
      throw new AppError('只能推测本场尚未核对的发言', 422);
    const key = canonical([speaker.group, speaker.group ? null : row.blockId]);
    if (seen.has(key)) throw new AppError('同一组发言只能保留一条建议', 422);
    seen.add(key);
    const evidence = citations(rows, proposal.evidence);
    const person = reading.candidates.find(p => p.key === proposal.candidate);
    if (proposal.candidate && !person) throw new AppError('此候选人不在本场范围', 422);
    const name = person?.name || requireText(proposal.name, '推测姓名');
    if (!person && !evidence.some(ref => ref.quote.includes(name)))
      throw new AppError('候选人须来自本场名册、已有署名或有姓名的本场原话', 422);
    return {
      label: speaker.label,
      display: speaker.display,
      group: speaker.group,
      blockId: row.blockId,
      name,
      personId: person?.personId || null,
      hasAvatar: !!person?.hasAvatar,
      reason: requireText(proposal.reason, '推测依据'),
      evidence,
    };
  });
  return {
    findings,
    speakers,
    ...(draft.brief ? { brief: verifyBrief(reading, draft.brief) } : {}),
    ...(!findings.length
      ? { noFindingsReason: requireText(draft.noFindingsReason, '情况说明') }
      : {}),
  };
}

function chatReadingSignature(conversation) {
  return sha(
    canonical([
      conversation.ranges,
      conversation.coveredSpans,
      conversation.gaps,
      conversation.unidentified,
      conversation.items.map(message => [
        message.sourceId,
        message.snapshotId,
        message.blockId,
        message.messageId,
        message.deleted === true,
        message.revisionUncertain === true,
      ]),
    ])
  );
}

export class MaterialOrganization {
  constructor(store, { catalog, registry, people, voice }) {
    Object.assign(this, { store, catalog, registry, people, voice });
  }
  source(id) {
    const source = this.store.getSource(id);
    if (!source || !this.registry.inScope(source.id))
      throw new AppError('资料不在当前资料库范围内', 404);
    return source;
  }
  read(input) {
    const source = this.source(input.sourceId),
      scope = organizationScope(source, input);
    const policy = this.registry.effective(source.id);
    let raw = [],
      gaps = [],
      speakerInfo = null,
      chatSignature,
      title = source.title;
    if (scope.kind === 'chat') {
      const whole = Boolean(scope.materialId);
      if (whole && this.store.materialId(source.id) !== scope.materialId)
        throw new AppError('所选群与当前资料入口不一致', 403);
      if (
        !whole &&
        ((policy.range?.from && Date.parse(scope.from) < Date.parse(policy.range.from)) ||
          (policy.range?.to && Date.parse(scope.to) > Date.parse(policy.range.to)))
      )
        throw new AppError('所选时段超出这个群允许使用的时间范围', 403);
      const conversation = this.catalog.conversation(source, {
        usage: 'active',
        from: scope.from,
        to: scope.to,
        ...(!whole && { sourceIds: [source.id] }),
      });
      chatSignature = chatReadingSignature(conversation);
      raw = conversation.items.filter(message => !message.deleted && !message.revisionUncertain);
      gaps = conversation.gaps;
    } else {
      if (
        !this.store.version(source.id, scope.snapshotId) ||
        this.registry.state(source.id, scope.snapshotId).effective !== 'active'
      )
        throw new AppError('此版本尚未允许用于整理或不属于本资料', 403);
      const snapshot = this.registry.readableSnapshot(
        source,
        this.store.readSnapshot(scope.snapshotId)
      );
      title = snapshot.source?.title || title;
      raw = snapshot.blocks || [];
      if (scope.kind === 'meeting')
        speakerInfo = speakerContext(this.people, source, scope.snapshotId);
    }
    const excluded = policy.excludedComponents || [];
    const blocks = [];
    for (const block of raw) {
      if (!block.id || excluded.some(v => block.id.startsWith('sync-' + v.componentId + '-')))
        continue;
      const text = materialText(block);
      if (!text.trim()) continue;
      const speaker = speakerInfo?.turns.get(block.id);
      const author =
        block.authorName ||
        named(block.sender) ||
        named(block.author) ||
        block.sender?.sender_id?.open_id ||
        block.authorId;
      blocks.push({
        ref: 'b' + (blocks.length + 1),
        sourceId: scope.kind === 'chat' ? block.sourceId : source.id,
        snapshotId: scope.snapshotId || block.snapshotId,
        blockId: block.id,
        text,
        ...(speaker ? { speaker } : {}),
        ...(Number.isFinite(block.startMs) ? { startMs: block.startMs } : {}),
        ...(block.createdAt ? { createdAt: block.createdAt } : {}),
        ...(author ? { author } : {}),
        ...(block.messageId ? { messageId: block.messageId } : {}),
        ...(block.parentId || block.parent_id || block.rootId || block.root_id
          ? { replyTo: block.parentId || block.parent_id || block.rootId || block.root_id }
          : {}),
      });
    }
    if (!blocks.length || (speakerInfo && !blocks.some(b => b.speaker)))
      throw new AppError(
        scope.kind === 'chat'
          ? '这个时段没有已保存且可整理的消息'
          : scope.kind === 'meeting'
            ? '这场会议还没有可整理的逐字稿'
            : '这一版还没有可整理的正文',
        409
      );
    const candidates = speakerInfo?.candidates || [],
      purpose = this.registry.settings(source.id).purpose || '';
    const revision = sha(canonical([scope, blocks, candidates, purpose]));
    return {
      scope,
      title,
      purpose,
      blocks,
      candidates,
      gaps,
      revision,
      ...(chatSignature && { chatSignature }),
      ...(speakerInfo ? { speakerVersion: speakerVersion(speakerInfo.turns) } : {}),
    };
  }
  exactChatOrganization(conversation) {
    const { from, to } = conversation.range || {};
    const origins = [...new Set(conversation.versions.map(version => version.sourceId))];
    if (!from || !to || !origins.length) return null;
    const sourceId = origins[0],
      materialId = this.store.materialId(sourceId);
    const result = this.results(
      { sourceId, materialId },
      {
        from,
        to,
        originIds: origins,
        signature: chatReadingSignature(conversation),
      }
    );
    return result.items.find(item => !item.contentChanged) || null;
  }
  results({ sourceId, snapshotId, materialId }, { from, to, originIds, signature } = {}) {
    const source = this.source(sourceId);
    if (
      source.kind !== 'chat' &&
      !this.store.versions(source.id).some(v => v.snapshotId === snapshotId)
    )
      throw new AppError('此版本不属于该资料', 404);
    if (materialId && source.kind === 'chat' && this.store.materialId(source.id) !== materialId)
      throw new AppError('所选群与当前资料入口不一致', 403);
    const entries =
      materialId && source.kind === 'chat'
        ? this.store
            .materialSources(source.id)
            .filter(
              entry =>
                this.registry.inScope(entry.id) && (!originIds || originIds.includes(entry.id))
            )
        : [source];
    const select = this.store.db.prepare(
      "SELECT rowid,payload FROM material_derivations WHERE source_id=? AND kind='organization' ORDER BY rowid DESC"
    );
    const rows = entries.flatMap(entry => select.all(entry.id)).sort((a, b) => b.rowid - a.rowid);
    const seen = new Set(),
      items = [];
    let current;
    for (const row of rows) {
      const item = JSON.parse(row.payload),
        key = canonical(item.scope);
      if (
        (item.scope.materialId && item.scope.materialId !== materialId) ||
        (from && item.scope.from !== from) ||
        (to && item.scope.to !== to) ||
        seen.has(key) ||
        (source.kind !== 'chat' && item.scope.snapshotId !== snapshotId)
      )
        continue;
      seen.add(key);
      if (entries.length > 1 && !item.scope.materialId) item.entryOnly = true;
      if (source.kind === 'meeting') {
        current ??= speakerContext(this.people, source, snapshotId);
        item.peopleChanged = item.speakerVersion !== speakerVersion(current.turns);
        item.speakers = item.speakers.flatMap(suggestion => {
          const pending = [...current.turns].filter(
            ([id, t]) =>
              t.status === '待核对' &&
              (suggestion.group ? t.group === suggestion.group : id === suggestion.blockId)
          );
          return pending.length
            ? [{ ...suggestion, blockId: pending[0][0], remaining: pending.length }]
            : [];
        });
      }
      const legacy =
        source.kind === 'chat' ? null : this.catalog?.derivations?.summary(source.id, snapshotId);
      item.brief = existingBrief(this.store.db, item, legacy);
      try {
        const reading = this.read(item.scope);
        if (signature && signature !== reading.chatSignature) continue;
        // Meetings can gain corrected speaker names. For all types a withdrawn
        // location or an inaccessible quote invalidates the saved interpretation.
        const visible = new Map(
          reading.blocks.map(block => [
            canonical([block.sourceId, block.snapshotId, block.blockId]),
            block.text,
          ])
        );
        const claims = [
          ...(item.findings || []),
          ...(item.speakers || []),
          ...(item.brief ? [item.brief] : []),
        ];
        const badQuote = claims.some(
          claim =>
            !(claim.evidence || []).length ||
            claim.evidence.some(
              ref =>
                !visible
                  .get(canonical([ref.sourceId, ref.snapshotId, ref.blockId]))
                  ?.includes(ref.quote)
            )
        );
        item.contentChanged =
          badQuote ||
          (source.kind !== 'meeting' && reading.revision !== item.revision) ||
          Boolean(item.chatSignature && item.chatSignature !== reading.chatSignature);
      } catch {
        item.contentChanged = true;
      }
      if (item.contentChanged) {
        items.push({
          scope: item.scope,
          revision: item.revision,
          createdAt: item.createdAt,
          contentChanged: true,
          ...(item.entryOnly && { entryOnly: true }),
          brief: null,
          findings: [],
          speakers: [],
          gaps: [],
          noFindingsReason: '原文或可见范围已变化，请重新整理。',
        });
        continue;
      }
      items.push(item);
    }
    return { items };
  }
  save({ scope, revision, draft, model, effort, operationId, mode, originalCreatedAt }) {
    const reading = this.read(scope);
    scope = reading.scope;
    if (reading.revision !== revision)
      throw new AppError('原文或人员核对结果已经更新，请按最新内容重新整理', 409);
    const now = new Date().toISOString(),
      legacy =
        scope.kind === 'chat'
          ? null
          : this.catalog?.derivations?.summary(scope.sourceId, scope.snapshotId);
    const completeBrief = (brief, basis) => ({
      ...brief,
      basis,
      sourceId: scope.sourceId,
      snapshotId: scope.snapshotId || null,
      origin: 'AI 整理',
      execution: { model, effort },
      createdAt: now,
    });
    const db = this.store.db;
    if (mode === 'brief') {
      const previous = savedOrganizations(db, scope.sourceId).get(canonical(reading.scope));
      if (!previous || previous.revision !== revision || previous.createdAt !== originalCreatedAt)
        throw new AppError('整理依据已变化，请重新整理', 409);
      const saved = existingBrief(db, previous, legacy);
      if (saved) return saved;
      const brief = completeBrief(verifyBrief(reading, draft.brief), 'excerpts'),
        id = briefId(reading.scope, revision);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO material_derivations VALUES(?,?,?,?,?)').run(
          id,
          scope.sourceId,
          scope.snapshotId || reading.blocks[0].snapshotId,
          'organization_brief',
          JSON.stringify(brief)
        );
        recordChange(db, 'material.summary', scope.sourceId, {
          snapshotId: scope.snapshotId || null,
          scope: reading.scope,
          derivationId: id,
        });
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return brief;
    }
    const verified = verifyOrganization(reading, draft);
    if (verified.brief) verified.brief = completeBrief(verified.brief, 'source');
    const result = {
      scope: reading.scope,
      revision,
      model,
      ...(effort ? { effort } : {}),
      createdAt: new Date().toISOString(),
      gaps: reading.gaps,
      ...(reading.chatSignature && { chatSignature: reading.chatSignature }),
      speakerVersion: reading.speakerVersion,
      ...verified,
    };
    const id =
      'organization-' +
      sha(canonical([reading.scope, revision, draft, model, operationId, effort]));
    const existing = this.store.db
      .prepare('SELECT payload FROM material_derivations WHERE id=?')
      .get(id);
    if (existing) return JSON.parse(existing.payload);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO material_derivations VALUES(?,?,?,?,?)').run(
        id,
        reading.scope.sourceId,
        reading.scope.snapshotId || reading.blocks[0].snapshotId,
        'organization',
        JSON.stringify(result)
      );
      if (verified.brief)
        recordChange(db, 'material.summary', scope.sourceId, {
          snapshotId: scope.snapshotId || null,
          scope: reading.scope,
          derivationId: id,
        });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return result;
  }
  async compare({ scope, revision, ref, candidate }) {
    const reading = this.read(scope),
      row = reading.blocks.find(b => b.ref === ref),
      person = reading.candidates.find(p => p.key === candidate);
    if (
      reading.scope.kind !== 'meeting' ||
      reading.revision !== revision ||
      row?.speaker?.status !== '待核对' ||
      !person
    )
      throw new AppError('只可比对本场待核对发言与本场候选人', 422);
    const source = this.source(scope.sourceId),
      ctx = speakerContext(this.people, source, scope.snapshotId);
    const snapshot = ctx.meeting.snapshot,
      recording = (snapshot.media || []).find(m => m.asset && m.type === 'recording');
    if (!recording || snapshot.source?.transcriptOrigin?.timeline !== 'recording_elapsed')
      return { available: false, reason: '本场录音与逐字稿还不能按时间对应' };
    const audioKey = /^[a-f0-9]{64}\.(?:wav|mp3|m4a|mp4|ogg|flac|webm)$/;
    const clip = block => {
      if (
        !audioKey.test(recording.asset) ||
        !block ||
        block.overlap ||
        !Number.isInteger(block.startMs) ||
        block.startMs < 0 ||
        !Number.isInteger(block.endMs) ||
        block.endMs - block.startMs < 6000
      )
        return null;
      const endMs = Math.min(block.endMs, block.startMs + 16000);
      return recording.durationMs != null && endMs > recording.durationMs
        ? null
        : { asset: recording.asset, startMs: block.startMs, endMs };
    };
    const target = clip(ctx.meeting.turns.find(t => t.block.id === row.blockId)?.block);
    if (!target) return { available: false, reason: '这段发言过短、混声或没有可用时间标记' };
    const references = [];
    function add(value, basis) {
      if (
        !value ||
        (target.asset === value.asset &&
          target.startMs < value.endMs &&
          value.startMs < target.endMs)
      )
        return;
      if (
        references.some(
          r => r.asset === value.asset && r.startMs === value.startMs && r.endMs === value.endMs
        )
      )
        return;
      references.push({ ...value, key: 'reference-' + references.length, candidate, basis });
    }
    for (const { block } of ctx.meeting.turns) {
      const speaker = ctx.turns.get(block.id);
      if (speaker.candidate === candidate && speaker.endpoint === row.speaker.endpoint)
        add(clip(block), '本场已署名发言');
      if (references.length >= 3) break;
    }
    if (person.personId && references.length < 3) {
      for (const sample of this.people.samples(person.personId)) {
        if (
          sample.status !== 'active' ||
          !audioKey.test(sample.asset) ||
          !this.registry.inScope(sample.sourceId) ||
          this.registry.state(sample.sourceId, sample.snapshotId).effective !== 'active'
        )
          continue;
        const confirmed = readMeeting(this.people, this.source(sample.sourceId), sample.snapshotId);
        const conflicts = confirmed.turns.some(
          ({ block, binding }) =>
            binding?.method === 'human' &&
            binding.personId !== person.personId &&
            block.startMs < sample.endMs &&
            block.endMs > sample.startMs
        );
        if (!conflicts)
          add(
            {
              asset: sample.asset,
              startMs: sample.startMs,
              endMs: Math.min(sample.endMs, sample.startMs + 16000),
            },
            '该候选人已确认的参考录音'
          );
        if (references.length >= 3) break;
      }
    }
    return this.voice.compareReferences({ ...target, key: 'target' }, references);
  }
}
