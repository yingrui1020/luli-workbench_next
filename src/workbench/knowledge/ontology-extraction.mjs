import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { MATERIAL_KINDS } from '../../shared/material-kinds.mjs';
import { buildChatIncrementalSlice } from '../../materials/store/source-diff.mjs';

export { MATERIAL_KINDS };
const emptySet = new Set();
const imageAssetPattern = /^[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/i;
const token = versions =>
  sha(
    canonical(
      versions.map(({ snapshotId, blockIds, imageIds, range, speakerBindings }) => ({
        snapshotId,
        blockIds,
        imageIds,
        range,
        speakerBindings,
      }))
    )
  );
const pageAll = async (client, path) => {
  const items = [];
  let offset = 0;
  do {
    const page = await client.request(
      path + (path.includes('?') ? '&' : '?') + new URLSearchParams({ offset, limit: 100 })
    );
    items.push(...page.items);
    offset = page.nextOffset;
  } while (offset !== null);
  return items;
};

/** One selection contract shared by the workbench and MCP. Never starts collection. */
export class OntologyExtraction {
  constructor(store, sources, agent) {
    this.store = store;
    this.sources = sources;
    this.agent = agent;
  }
  listMaterials(options = {}) {
    return this.catalog(options);
  }
  #materialStatusResolver(ontologyId) {
    const ontology = this.store.snapshot.records.find(
      r => r.id === ontologyId && r.kind === 'ontology'
    );
    const epoch = ontology?.epoch || 0;
    const resolveSourceId = id => this.store.data?.resolveId?.(id) || id;
    const claimCountBySource = new Map();
    const citedSnapshotsBySource = new Map();
    for (const record of this.store.snapshot.records) {
      if (
        record.kind !== 'claim' ||
        record.ontologyId !== ontologyId ||
        record.state === 'withdrawn'
      )
        continue;
      const seenSources = new Set();
      for (const e of record.evidence || []) {
        if (!e?.sourceId) continue;
        const sid = resolveSourceId(e.sourceId);
        seenSources.add(sid);
        if (e.snapshotId) {
          if (!citedSnapshotsBySource.has(sid)) citedSnapshotsBySource.set(sid, new Set());
          citedSnapshotsBySource.get(sid).add(e.snapshotId);
        }
      }
      for (const sid of seenSources) {
        claimCountBySource.set(sid, (claimCountBySource.get(sid) || 0) + 1);
      }
    }
    const pausedByTarget = new Map();
    if (this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get()) {
      const hasSnapshots = !!this.store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_run_snapshots'")
        .get();
      const waitingRows = this.store.db
        .prepare(
          hasSnapshots
            ? "SELECT a.id, a.payload, s.payload AS snapshot FROM agent_runs a LEFT JOIN agent_run_snapshots s ON s.run_id=a.id WHERE a.ontology=? AND a.status='waiting' ORDER BY a.updated_at DESC, a.rowid DESC"
            : "SELECT id, payload FROM agent_runs WHERE ontology=? AND status='waiting' ORDER BY updated_at DESC, rowid DESC"
        )
        .all(ontologyId);
      for (const row of waitingRows) {
        const run = row.snapshot
          ? { ...JSON.parse(row.snapshot), ...JSON.parse(row.payload) }
          : JSON.parse(row.payload);
        if (
          run.legacy ||
          run.archivedAt ||
          run.revokedMaterial ||
          (run.epoch || 0) !== epoch ||
          run.taskType === 'overview'
        )
          continue;
        const entries = [
          ...(run.materialSelection || []).map(item => [item.sourceId, item.snapshotId || '*']),
          ...(run.sourceVersions || []).map(v => [v.id || v.sourceId, v.snapshotId || '*']),
        ];
        if (!entries.length) {
          for (const sid of run.sourceIds || []) entries.push([sid, '*']);
        }
        for (const [rawSid, snapId] of entries) {
          if (!rawSid) continue;
          const key = resolveSourceId(rawSid) + '~' + (snapId || '*');
          if (!pausedByTarget.has(key)) pausedByTarget.set(key, row.id);
        }
      }
    }
    const resolveImageCount = (sourceId, snapshotId, explicitCount) => {
      if (Number.isSafeInteger(explicitCount) && explicitCount >= 0) return explicitCount;
      if (this.store.data?.remote && snapshotId) {
        const version = this.store.data
          .selectedVersions(sourceId)
          .find(v => v.snapshotId === snapshotId);
        if (Array.isArray(version?.imageIds)) return version.imageIds.length;
      }
      if (snapshotId) {
        try {
          const snap = this.store.readSnapshot(snapshotId);
          return (snap?.media || []).filter(m => imageAssetPattern.test(m?.asset || '')).length;
        } catch {}
      }
      return 0;
    };
    return ({ sourceId, snapshotId, kind, blockCount, imageCount, range }) => {
      const sid = resolveSourceId(sourceId);
      const publishedClaimCount = claimCountBySource.get(sid) || 0;
      const citedSnapshots = citedSnapshotsBySource.get(sid) || emptySet;
      const sourceState = this.agent?.repo?.sourceState?.(ontologyId, sourceId) || null;
      const watermark =
        kind === 'chat' ? this.agent?.repo?.getWatermark?.(ontologyId, sourceId) || null : null;
      const lastExtractedSnapshotId =
        sourceState?.snapshot_id || watermark?.snapshotId || ([...citedSnapshots][0] ?? null);
      let extractionStatus = 'unextracted';
      if (sourceState?.snapshot_id || watermark?.snapshotId || citedSnapshots.size > 0) {
        if (!snapshotId) {
          extractionStatus = 'updated';
        } else if (kind === 'chat') {
          if (sourceState?.snapshot_id === snapshotId) {
            extractionStatus = 'extracted';
          } else if (watermark?.snapshotId) {
            let resolved = null;
            try {
              const snap = this.store.readSnapshot(snapshotId);
              resolved =
                buildChatIncrementalSlice(snap, watermark).newBlockIds.length === 0
                  ? 'extracted'
                  : 'updated';
            } catch {}
            if (!resolved) {
              if (
                watermark.lastMessageAt &&
                range?.to &&
                Date.parse(range.to) > Date.parse(watermark.lastMessageAt)
              )
                resolved = 'updated';
              else resolved = watermark.snapshotId === snapshotId ? 'extracted' : 'updated';
            }
            extractionStatus = resolved;
          } else {
            extractionStatus = citedSnapshots.has(snapshotId) ? 'extracted' : 'updated';
          }
        } else {
          extractionStatus =
            sourceState?.snapshot_id === snapshotId || citedSnapshots.has(snapshotId)
              ? 'extracted'
              : 'updated';
        }
      }
      const pausedRunId =
        (snapshotId && pausedByTarget.get(sid + '~' + snapshotId)) ||
        pausedByTarget.get(sid + '~*') ||
        null;
      return {
        blockCount: Number.isSafeInteger(blockCount) ? blockCount : Number(blockCount) || 0,
        imageCount: resolveImageCount(sourceId, snapshotId, imageCount),
        extractionStatus,
        lastExtractedSnapshotId,
        publishedClaimCount,
        pausedRunId,
      };
    };
  }
  async recordCatalog({ ontologyId, kind = 'all', q = '', offset = 0, limit = 20, ids }) {
    const keys = typeof ids === 'string' ? ids.split(',') : ids;
    const page = await this.sources.client.request('/v1/library/selection', {
      kind,
      q,
      offset,
      limit,
      ids: keys,
    });
    const definition = this.agent.repo.definition();
    const resolveStatus = this.#materialStatusResolver(ontologyId);
    const items = page.items.map(m => {
      let reason =
        m.usage !== 'active'
          ? '请先在资料使用设置中确认该记录可用'
          : !m.blockCount
            ? '没有可提炼的原文内容'
            : '';
      if (!definition.enabled) reason = '本体管理 Agent 已停用';
      if (definition.scope.sourceIds.length && !definition.scope.sourceIds.includes(m.id))
        reason = '资料不在 Agent 工作范围内';
      const date = m.capturedAt && new Date(m.capturedAt);
      const statusMeta = resolveStatus({
        sourceId: m.id,
        snapshotId: m.snapshotId,
        kind: m.kind,
        blockCount: m.blockCount,
        imageCount: m.imageCount,
        range: m.messageRange,
      });
      return {
        id: m.recordId,
        sourceId: m.id,
        snapshotId: m.snapshotId,
        kind: m.kind,
        title: m.title,
        selected: this.store.materialRelations.linked(ontologyId, m.id, m.snapshotId),
        eligible: !reason,
        reason,
        versionToken: m.recordToken,
        versionLabel:
          m.versionLabel ||
          (date && Number.isFinite(+date)
            ? date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + ' 保存'
            : '已保存记录'),
        versionBump: m.versionBump ?? null,
        versionReason: m.versionReason ?? null,
        pendingCount: m.pendingCount ?? 0,
        pendingItems: m.pendingItems ?? [],
        zeroContentChange: m.zeroContentChange === true,
        ...statusMeta,
        capturedAt: m.capturedAt,
        versions: [m.snapshotId],
        range: m.messageRange,
        messages: m.messages,
        gaps: m.gaps || [],
        author: typeof m.author === 'string' ? m.author : m.author?.name,
        summary: typeof m.summary === 'string' ? m.summary : '',
        revisedAt: m.revisedAt,
        fetchedAt: m.fetchedAt,
        meeting:
          m.kind === 'meeting'
            ? { time: m.meetingTime, transcript: m.transcript, recording: m.recording }
            : null,
      };
    });
    return {
      ...page,
      items,
      ontologyId,
      generation: this.store.publication().generation,
      kinds: MATERIAL_KINDS,
    };
  }
  async catalog({ ontologyId, kind = 'all', q = '', offset = 0, limit = 20, records, ids } = {}) {
    const ontology = this.store.snapshot.records.find(
      r => r.id === ontologyId && r.kind === 'ontology'
    );
    if (!ontology) throw new AppError('本体不存在', 404);
    if ((kind !== 'all' && !Object.hasOwn(MATERIAL_KINDS, kind)) || String(q).length > 300)
      throw new AppError('资料筛选无效');
    if (records && this.store.data.remote)
      return this.recordCatalog({ ontologyId, kind, q, offset, limit, ids });
    await this.sources.synchronize();
    const mirror = this.store.data,
      definition = this.agent.repo.definition();
    let candidates;
    if (mirror.remote) {
      const [registered, available, all] = await Promise.all([
        pageAll(this.sources.client, '/v1/source-catalog'),
        pageAll(this.sources.client, '/v1/library?usage=active'),
        pageAll(this.sources.client, '/v1/library?usage=all'),
      ]);
      candidates = registered.map(item => ({
        ...item.source,
        ...(all.find(v => v.id === item.source.id) || {}),
        ...(available.find(v => v.id === item.source.id) || {}),
        policyRange: item.policy.range,
        role: item.settings.role,
        usage: item.usage.effective,
      }));
    } else candidates = mirror.sources();
    const resolveStatus = this.#materialStatusResolver(ontologyId);
    const items = candidates
      .map(source => {
        const versions = mirror.remote
          ? mirror.selectedVersions(source.id)
          : source.snapshotId
            ? [
                {
                  snapshotId: source.snapshotId,
                  blockIds: this.store.readSnapshot(source.snapshotId).blocks.map(b => b.id),
                },
              ]
            : [];
        let reason = !versions.length
          ? '尚无允许使用的原文版本'
          : !versions.some(v => v.blockIds.length)
            ? '没有可提炼的原文内容'
            : '';
        if (source.role === 'pending' && !versions.length) reason = '来源用途待确认';
        if (definition.scope.sourceIds.length && !definition.scope.sourceIds.includes(source.id))
          reason = '资料不在 Agent 工作范围内';
        if (!definition.enabled) reason = '本体管理 Agent 已停用';
        const selected =
          this.store.hasSource(ontologyId, source.id) &&
          !this.store.getSource(source.id, ontologyId)?.archiveOnly;
        const headSnapshotId = source.snapshotId || versions[0]?.snapshotId || null;
        const itemRange = source.messageRange || source.policyRange || versions[0]?.range || null;
        const totalBlocks =
          source.blockCount ??
          (versions.length ? versions.reduce((sum, v) => sum + v.blockIds.length, 0) : 0);
        const totalImages =
          source.imageCount ??
          (versions.length && versions.every(v => Array.isArray(v.imageIds))
            ? versions.reduce((sum, v) => sum + v.imageIds.length, 0)
            : undefined);
        const statusMeta = resolveStatus({
          sourceId: source.id,
          snapshotId: headSnapshotId,
          kind: source.kind,
          blockCount: totalBlocks,
          imageCount: totalImages,
          range: itemRange,
        });
        return {
          id: source.id,
          sourceId: source.id,
          snapshotId: headSnapshotId,
          title: source.title,
          kind: source.kind,
          url: source.url,
          selected,
          eligible: !reason,
          reason,
          versionToken: versions.length ? token(versions) : null,
          ...statusMeta,
          versions: versions.map(v => ({
            snapshotId: v.snapshotId,
            capturedAt: v.capturedAt,
            blocks: v.blockIds.length,
          })),
          author: source.author || null,
          summary: source.summary || '',
          revisedAt: source.revisedAt || null,
          fetchedAt: source.fetchedAt || source.capturedAt || null,
          range: itemRange,
          messages: source.messages ?? null,
          gaps: source.gaps || [],
          meeting:
            source.kind === 'meeting'
              ? {
                  time: source.meetingTime || source.startedAt || null,
                  transcript: source.transcript || 'unknown',
                  recording: source.recording || 'unknown',
                }
              : null,
          origin: source.provenanceType || 'manual',
        };
      })
      .filter(item => MATERIAL_KINDS[item.kind]);
    const counts = Object.fromEntries(
      Object.keys(MATERIAL_KINDS).map(k => [k, items.filter(v => v.kind === k).length])
    );
    const matches = items.filter(
      item =>
        (kind === 'all' || item.kind === kind) &&
        (!q ||
          (item.title + ' ' + item.summary)
            .toLocaleLowerCase()
            .includes(String(q).toLocaleLowerCase()))
    );
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 20));
    return {
      ontologyId,
      generation: this.store.publication().generation,
      kinds: MATERIAL_KINDS,
      counts,
      total: matches.length,
      items: matches.slice(offset, offset + limit),
      offset,
      nextOffset: offset + limit < matches.length ? offset + limit : null,
      manual: true,
    };
  }
  async create(input, { queueTask } = {}) {
    const { materialSelection, confirmSourceScope, expectedGeneration, requestId } = input;
    if (
      confirmSourceScope !== true ||
      !Array.isArray(materialSelection) ||
      !materialSelection.length ||
      materialSelection.length > 1000 ||
      materialSelection.some(
        v =>
          !v ||
          typeof v.sourceId !== 'string' ||
          typeof v.versionToken !== 'string' ||
          Object.keys(v).some(k => !['sourceId', 'snapshotId', 'versionToken', 'range'].includes(k))
      )
    )
      throw new AppError('请明确选择并确认本次资料范围');
    if (
      !['extract', 'maintenance'].includes(input.taskType || 'extract') ||
      !String(input.instruction || '').trim()
    )
      throw new AppError('请填写提炼或核对的选题');
    if (
      typeof requestId !== 'string' ||
      !requestId.length ||
      requestId.length > 200 ||
      !Number.isSafeInteger(expectedGeneration)
    )
      throw new AppError('任务请求标识或内容版本无效');
    const exact = materialSelection.some(v => v.snapshotId !== undefined);
    if (
      exact &&
      (!this.store.data.remote ||
        materialSelection.some(v => !/^[a-f0-9]{64}$/.test(v.snapshotId || '')))
    )
      throw new AppError('请选择明确的已保存记录');
    const key = v => (exact ? v.sourceId + '~' + v.snapshotId : v.sourceId);
    const selection = [...materialSelection].sort((a, b) => key(a).localeCompare(key(b)));
    if (new Set(selection.map(key)).size !== selection.length)
      throw new AppError('不能重复选择同一资料');
    const command = {
      action: 'queueOntologyTask',
      operationId: 'task-' + sha(requestId),
      expectedGeneration,
      ontologyId: input.ontologyId,
      sourceIds: [...new Set(selection.map(v => v.sourceId))],
      materialSelection: selection,
      taskType: input.taskType || 'extract',
      instruction: String(input.instruction).trim(),
      force: input.force === true,
      ...(queueTask ? { concurrencyMode: input.concurrencyMode || 'auto' } : {}),
      projectId: input.projectId || null,
      ...(input.knowledgeIds !== undefined
        ? { knowledgeIds: input.knowledgeIds, knowledgeGeneration: input.knowledgeGeneration }
        : {}),
    };
    let prior;
    try {
      prior = this.store.receipt(command, { actor: 'human' }).prior;
    } catch (error) {
      if (!queueTask || command.concurrencyMode !== 'auto' || error.status !== 409) throw error;
      const { concurrencyMode: _concurrencyMode, ...legacy } = command;
      prior = this.store.receipt(legacy, { actor: 'human' }).prior;
      if (!prior) throw error;
    }
    if (prior) return this.agent.repo.getRun(prior.id);
    if (this.store.publication().generation !== expectedGeneration)
      throw new AppError('本体内容已变化，请刷新后重新确认', 409);
    const options = { ontologyId: input.ontologyId, limit: 100 };
    const all = [];
    if (exact) {
      await this.sources.synchronize();
      const keys = selection.map(key);
      for (let offset = 0; offset < keys.length; offset += 100) {
        const result = await this.catalog({
          ...options,
          records: true,
          ids: keys.slice(offset, offset + 100),
        });
        all.push(...result.items);
      }
    } else {
      let offset = 0;
      do {
        const page = await this.catalog({ ...options, offset });
        all.push(...page.items);
        offset = page.nextOffset;
      } while (offset !== null);
    }
    const ranges = {};
    for (const selected of selection) {
      const item = all.find(v => v.id === key(selected));
      if (!item?.eligible) throw new AppError(item?.reason || '资料不在当前允许的范围', 403);
      if (item.versionToken !== selected.versionToken)
        throw new AppError(
          `所选资料的版本或可用范围已变化。请重新查看「${item.title}」，核对后再提交。`,
          409
        );
      if (selected.range) {
        if (item.kind !== 'chat') throw new AppError('只有群聊可以选择时间范围');
        ranges[item.id] = selected.range;
      }
    }
    const manifest = this.store.data.remote
      ? await this.store.data.refresh({
          requestId: 'task-' + sha(requestId),
          sourceIds: command.sourceIds,
          ...(exact ? { records: selection } : { ranges }),
          adopt: false,
        })
      : null;
    // Recheck frozen versions: a source may update between listing and freezing.
    if (manifest && !exact)
      for (const selected of selection) {
        const versions = manifest.versions.filter(v => v.sourceId === selected.sourceId);
        if (!selected.range && token(versions) !== selected.versionToken)
          throw new AppError('资料在确认期间已更新，请刷新后重试', 409);
        if (selected.range) {
          const expected = this.store.data
            .selectedVersions(selected.sourceId)
            .map(version => ({
              snapshotId: version.snapshotId,
              blockIds: version.blockIds
                .filter(id => {
                  const block = this.store
                      .readSnapshot(version.snapshotId)
                      .blocks.find(b => b.id === id),
                    at = Date.parse(block.createdAt);
                  return (
                    at >= Date.parse(selected.range.from) && at < Date.parse(selected.range.to)
                  );
                })
                .sort(),
            }))
            .filter(v => v.blockIds.length)
            .sort((a, b) => a.snapshotId.localeCompare(b.snapshotId));
          const actual = versions
            .map(v => ({ snapshotId: v.snapshotId, blockIds: [...v.blockIds].sort() }))
            .sort((a, b) => a.snapshotId.localeCompare(b.snapshotId));
          if (canonical(expected) !== canonical(actual))
            throw new AppError('群聊在确认期间已更新，请刷新后重试', 409);
        }
      }
    if (
      input.projectId &&
      !this.store.snapshot.records.some(
        r =>
          r.id === input.projectId &&
          r.kind === 'project' &&
          r.ontologyId === input.ontologyId &&
          r.status !== 'deleted'
      )
    )
      throw new AppError('项目不在当前本体');
    const result = this.store.mutate(command, {
      actor: 'human',
      queueTask: () => {
        const task = {
          ...command,
          requestId,
          refresh: false,
          materialManifest: manifest || undefined,
        };
        return queueTask
          ? queueTask(
              task,
              selection.map(item => ({ ...all.find(v => v.id === key(item)), ...item }))
            )
          : this.agent.repo.createRun(task);
      },
    });
    queueMicrotask(() => this.agent.pump());
    return this.agent.repo.getRun(result.id);
  }
}
