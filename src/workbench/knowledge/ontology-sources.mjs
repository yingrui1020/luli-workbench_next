import { randomUUID } from 'node:crypto';
import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { dateInZone } from './knowledge-model.mjs';
import { changedCurrentDuties } from '../../people/organization-scope.mjs';

/** Ontology owns only links and processing state. Collection remains in the data service. */
export class OntologySources {
  #inflightSync = null;

  constructor(store, client) {
    this.store = store;
    this.client = client;
    this.syncing = false;
    this.lastError = null;
  }
  projectPeople(people, { ontologyId = null, personIds = [], appearances = [] } = {}) {
    if (!this.store.sharedIdentities) return;
    const input = { people, ontologyId, personIds, appearances };
    const generation = this.store.publication().generation;
    return this.store.mutate(
      {
        action: 'projectPeople',
        operationId: 'directory-' + sha(canonical([input, generation])),
        expectedGeneration: generation,
        ...input,
      },
      { actor: 'agent', sharedProjection: true }
    );
  }
  async synchronize({ requestId, force = false } = {}) {
    if (!this.store.data.remote) {
      this.store.observeSources();
      return null;
    }
    if (!requestId && !force) {
      if (this.#inflightSync) return this.#inflightSync;
      const promise = this.#synchronizeImpl({ requestId, force });
      this.#inflightSync = promise;
      try {
        return await promise;
      } finally {
        if (this.#inflightSync === promise) this.#inflightSync = null;
      }
    }
    return this.#synchronizeImpl({ requestId, force });
  }
  async #synchronizeImpl({ requestId, force = false } = {}) {
    const previous = this.store.data.state.manifest;
    const day = dateInZone();
    if (
      !requestId &&
      !force &&
      previous?.organizationIndexVersion === 2 &&
      this.checkedDirectoryDay === day
    ) {
      const changes = await this.store.data.changes();
      if (changes.currentSequence <= previous.cursor) return previous;
    }
    const manifest = await this.store.data.refresh({
      requestId: requestId || 'workbench-' + randomUUID(),
    });
    this.store.observeSources();
    this.projectPeople(manifest.people || []);
    const booksByOntology = new Map();
    for (const record of this.store.snapshot.records.filter(
      r => r.kind === 'claim' && r.organizationUse === 'current'
    )) {
      if (!booksByOntology.has(record.ontologyId))
        booksByOntology.set(record.ontologyId, this.store.organizationBooks(record.ontologyId));
      const changed = changedCurrentDuties(record, booksByOntology.get(record.ontologyId), day);
      if (!changed.length) continue;
      const id =
        'duty-check-' + sha(canonical([record.ontologyId, record.id, changed])).slice(0, 40);
      if (!this.store.db.prepare('SELECT 1 FROM contributions WHERE id=?').get(id))
        this.store.submitContribution({
          operationId: id,
          ontologyId: record.ontologyId,
          kind: 'information',
          targetId: record.id,
          summary:
            '「' + record.name + '」所引的当前分工已变化，请核对承担人、职责范围和适用日期。',
          evidence: record.evidence,
          submittedBy: '组织分工变更',
        });
    }
    const affected = new Set(
      previous?.sources
        .filter(source => !manifest.sources.some(current => current.id === source.id))
        .map(source => source.id)
    );
    const versions = (value, id) =>
      canonical(
        value.versions
          .filter(version => version.sourceId === id)
          .map(({ snapshotId, blockIds, speakerBindings, role, range }) => ({
            snapshotId,
            blockIds,
            speakerBindings: speakerBindings || [],
            role,
            range,
          }))
      );
    if (previous)
      for (const source of manifest.sources) {
        if (versions(previous, source.id) === versions(manifest, source.id)) continue;
        if (source.kind === 'chat') {
          const currentBlocks = new Set(
            manifest.versions
              .filter(version => version.sourceId === source.id)
              .flatMap(version => version.blockIds)
          );
          if (
            previous.versions.some(
              version =>
                version.sourceId === source.id &&
                version.blockIds.some(id => !currentBlocks.has(id))
            )
          )
            affected.add(source.id);
        }
        for (const ontologyId of this.store.getSource(source.id)?.ontologyIds || []) {
          if (this.store.getSource(source.id, ontologyId).archiveOnly) continue;
          this.store.db
            .prepare(
              'INSERT OR IGNORE INTO agent_events(id,ontology,type,payload,created_at) VALUES(?,?,?,?,?)'
            )
            .run(
              'material-' + sha(canonical([ontologyId, source.id, versions(manifest, source.id)])),
              ontologyId,
              'source',
              JSON.stringify({ sourceId: source.id, snapshotId: source.snapshotId }),
              new Date().toISOString()
            );
        }
        const bindings = value =>
          canonical(
            value.versions
              .filter(version => version.sourceId === source.id)
              .flatMap(version => version.speakerBindings || [])
          );
        if (bindings(previous) !== bindings(manifest))
          for (const record of this.store.snapshot.records.filter(
            record =>
              record.kind === 'claim' &&
              record.evidence?.some(evidence => evidence.sourceId === source.id)
          )) {
            const id =
              'speaker-check-' +
              sha(canonical([source.id, bindings(manifest), record.id])).slice(0, 40);
            if (!this.store.db.prepare('SELECT 1 FROM contributions WHERE id=?').get(id))
              this.store.submitContribution({
                operationId: id,
                ontologyId: record.ontologyId,
                kind: 'information',
                targetId: record.id,
                summary: `已确认发言人关联发生变化，请核对「${record.name}」的发言归属与适用范围；原始逐字稿保持不变。`,
                evidence: record.evidence,
                submittedBy: '发言归属变更',
              });
          }
      }
    const globalScope = value => canonical([value.scope?.window, value.scope?.exclusions]);
    if (previous && globalScope(previous) !== globalScope(manifest))
      previous.sources.forEach(source => affected.add(source.id));
    if (previous && canonical(previous.referenceScope) !== canonical(manifest.referenceScope)) {
      const hosts = [
        ...(previous.referenceScope?.excluded || []),
        ...(manifest.referenceScope?.excluded || []),
      ]
        .map(item => item.sourceId)
        .filter(Boolean);
      (hosts.length ? hosts : previous.sources.map(source => source.id)).forEach(id =>
        affected.add(id)
      );
    }
    if (affected.size) {
      for (const record of this.store.snapshot.records.filter(
        record =>
          record.kind === 'claim' &&
          record.evidence?.some(evidence =>
            affected.has(this.store.data.resolveId(evidence.sourceId))
          )
      )) {
        const id = 'material-scope-' + sha(canonical([manifest.cursor, record.id])).slice(0, 40);
        if (!this.store.db.prepare('SELECT 1 FROM contributions WHERE id=?').get(id))
          this.store.submitContribution({
            operationId: id,
            ontologyId: record.ontologyId,
            kind: 'information',
            targetId: record.id,
            summary: `资料使用范围或同步块排除决定已调整，请重新核对「${record.name}」的适用范围；保留原始引用和人工决定。`,
            evidence: record.evidence,
            submittedBy: '资料范围变更',
          });
      }
    }
    this.checkedDirectoryDay = day;
    this.lastError = null;
    return manifest;
  }
  async freeze(run, sourceIds) {
    await this.synchronize();
    const manifest = run.materialManifest
      ? await this.store.data.cacheManifest(run.materialManifest, { adopt: false })
      : await this.synchronize({ requestId: 'ontology-run-' + run.id });
    if (
      manifest &&
      sourceIds.some(
        id =>
          !this.store.data.isActive(id) ||
          manifest.versions.some(
            v =>
              v.sourceId === id &&
              ((this.store.data.state.manifest.excludedVersions || []).some(
                x => x.sourceId === id && x.snapshotId === v.snapshotId
              ) ||
                v.blockIds.some(
                  blockId =>
                    !this.store.data.permitsCitation({
                      sourceId: id,
                      snapshotId: v.snapshotId,
                      blockId,
                    })
                ))
          )
      )
    )
      throw new AppError('本次资料的使用状态或时间范围已变化，请重新选择', 409);
    if (!manifest) return null;
    const selected = sourceIds.filter(id => manifest.sources.some(source => source.id === id));
    const usable = manifest.versions.filter(
      v =>
        selected.includes(v.sourceId) &&
        this.store.materialRelations?.edge(run.ontologyId, v.sourceId, v.snapshotId)?.active !== 0
    );
    if (
      run.materialManifest &&
      usable.length !== manifest.versions.filter(v => selected.includes(v.sourceId)).length
    )
      throw new AppError('本轮的材料关联已撤销，请重新选择', 409);
    const manual =
      this.store.snapshot.records.find(r => r.id === run.ontologyId)?.constructionMode === 'manual';
    const roster = await this.client.request('/v1/consumer/people', {
      manifestId: manifest.id,
      sourceIds: selected,
      readOnly: manual,
      records: usable.map(({ sourceId, snapshotId }) => ({ sourceId, snapshotId })),
    });
    if (!Array.isArray(roster?.people))
      throw new AppError('资料服务未返回有效人员列表，已保留任务进度', 502);
    const people = [
      ...new Map(
        [...(manifest.people || []), ...roster.people].map(person => [person.id, person])
      ).values(),
    ];
    if (!manual)
      this.projectPeople(people, {
        ontologyId: run.ontologyId,
        personIds: roster.people.map(person => person.id),
        appearances: roster.appearances,
      });
    const orgScope = {
      ...this.store.directoryScope(run.ontologyId),
      projectId: run.projectId || null,
      sourceIds: [...new Set(usable.map(v => v.sourceId))],
    };
    let organizationBooks = [];
    if (this.store.organizationBooks(run.ontologyId).length) {
      if (!manual) {
        await this.prepareOrganization?.(orgScope);
        await this.synchronize();
      }
      organizationBooks = (
        await this.client.request('/v1/org/context', {
          ...orgScope,
          discoverActivities: true,
          freeze: true,
        })
      ).books;
    }
    roster.organizationBooks = organizationBooks;
    roster.directory = people;
    return { ...manifest, versions: usable, roster };
  }
  async register(input) {
    if (this.store.data.remote) throw new AppError('请在来源管理中批量添加来源，再关联本体', 409);
    if (
      !this.store.snapshot.records.some(
        record => record.id === input.ontologyId && record.kind === 'ontology'
      )
    )
      throw new AppError('本体不存在');
    if (input.id && !this.store.hasSource(input.ontologyId, input.id))
      throw new AppError('来源不在当前本体', 404);
    const { ontologyId, archiveOnly, ...data } = input;
    const saved = await this.client.request('/v1/sources', data);
    return this.store.linkSource(ontologyId, saved.id, { archiveOnly });
  }
  async start(id, options = {}) {
    if (this.store.data.remote) {
      const task = await this.client.request('/v1/collection-tasks', {
        requestId: 'ontology-request-' + randomUUID(),
        sourceIds: [id],
        mode: options.supplement ? 'repair' : 'incremental',
        reason: '从本体资料入口请求更新',
      });
      return { jobId: task.id, task };
    }
    return this.client.request('/v1/sources/refresh', { id, supplement: !!options.supplement });
  }
  async refresh(id, options = {}) {
    if (this.store.data.remote) {
      await this.synchronize({ force: true });
      return this.store.getSource(id);
    }
    const saved = await this.client.request('/v1/sources/refresh', {
      id,
      supplement: !!options.supplement,
      wait: true,
    });
    this.store.observeSources({ originRunId: options.originRunId });
    return this.store.getSource(saved.id);
  }
  async close() {}
}
