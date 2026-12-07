import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { MATERIAL_KINDS } from '../../shared/material-kinds.mjs';

export { MATERIAL_KINDS };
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
        blockCount: m.blockCount,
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
        return {
          id: source.id,
          title: source.title,
          kind: source.kind,
          url: source.url,
          selected,
          eligible: !reason,
          reason,
          versionToken: versions.length ? token(versions) : null,
          versions: versions.map(v => ({
            snapshotId: v.snapshotId,
            capturedAt: v.capturedAt,
            blocks: v.blockIds.length,
          })),
          author: source.author || null,
          summary: source.summary || '',
          revisedAt: source.revisedAt || null,
          fetchedAt: source.fetchedAt || source.capturedAt || null,
          range: source.messageRange || source.policyRange || versions[0]?.range || null,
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
      materialSelection.length > 100 ||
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
      const result = await this.catalog({ ...options, records: true, ids: selection.map(key) });
      all.push(...result.items);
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
