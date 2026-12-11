import { inOntology } from '../knowledge/knowledge-model.mjs';
import { randomUUID } from 'node:crypto';
import { AppError, digest } from '../../shared/storage-utils.mjs';
import { referencedIds } from '../../shared/markdown-structure.mjs';
import { editBrief, projectTerms, writeScope } from './project-brief.mjs';
import { projectEventRefs } from './material-removal.mjs';
import {
  isActive,
  localDay,
  progressEvents,
  progressInputs,
  recordEvent,
  saveManualProgress,
  setProgressKey,
  transitionProject,
} from './project-progress.mjs';

const stamp = () => new Date().toISOString();
const demand = (condition, message, status = 400) => {
  if (!condition) throw new AppError(message, status);
};
const field = (value, limit, label, required = false) => {
  demand(
    typeof value === 'string' && value.length <= limit && (!required || value.trim()),
    '请检查' + label
  );
  return value.trim();
};
const ids = value =>
  Array.isArray(value) && value.every(id => typeof id === 'string' && id.length <= 180);
const keyOf = (source, revision) =>
  digest([source, revision.snapshotId, [...new Set(revision.blockIds)].sort()]);
const statuses = { active: '进行中', archived: '已结束' };
export class ProjectStore {
  constructor(store, mirror) {
    this.store = store;
    this.db = store.db;
    this.mirror = mirror;
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS goal_projects(id TEXT PRIMARY KEY,version INTEGER NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_project_order(id TEXT PRIMARY KEY,position INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_commands(id TEXT PRIMARY KEY,hash TEXT NOT NULL,result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_runs(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,source_id TEXT NOT NULL,revision TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(project_id,source_id,revision));
      CREATE TABLE IF NOT EXISTS goal_feed(singleton INTEGER PRIMARY KEY,cursor INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS goal_runs_status ON goal_runs(status);`);
    this.db.prepare("UPDATE goal_runs SET status='queued' WHERE status='running'").run();
  }
  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  get(id) {
    const row = this.db.prepare('SELECT * FROM goal_projects WHERE id=?').get(id);
    demand(row, '项目不存在', 404);
    return { ...JSON.parse(row.body), version: row.version };
  }
  sameEntry(a, b) {
    return a === b || this.mirror.sameSource?.(a, b) === true;
  }
  follows(project, id) {
    return project.sources.some(source => this.sameEntry(source, id));
  }
  readableRef(ref) {
    const read = this.mirror.canReadEvidence || this.mirror.permitsCitation;
    return (
      !ref.removedBy &&
      read.call(this.mirror, {
        sourceId: ref.source,
        snapshotId: ref.version,
        blockId: ref.block,
      })
    );
  }
  directoryLinks() {
    return this.db
      .prepare("SELECT body FROM goal_projects WHERE json_extract(body,'$.dutyBookId') IS NOT NULL")
      .all()
      .map(row => JSON.parse(row.body))
      .map(p => ({ id: p.id, bookId: p.dutyBookId, sourceIds: p.sources || [] }));
  }
  save(project) {
    const { version, ...body } = project;
    this.db
      .prepare(
        'INSERT INTO goal_projects VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,body=excluded.body'
      )
      .run(project.id, (version || 0) + 1, JSON.stringify(body));
  }
  #peopleNameMap() {
    const people = this.mirror?.state?.manifest?.people || [];
    const byId = new Map();
    for (const p of people) {
      if (p?.id) byId.set(p.id, p);
    }
    const resolveName = id => {
      if (!id) return null;
      const seen = new Set();
      let cur = byId.get(id);
      while (cur?.mergedInto && !seen.has(cur.id)) {
        seen.add(cur.id);
        const next = byId.get(cur.mergedInto);
        if (!next) break;
        cur = next;
      }
      return cur ? cur.name || cur.displayName || null : null;
    };
    return { resolveName };
  }
  list() {
    const positions = new Map(
      this.db
        .prepare('SELECT * FROM goal_project_order')
        .all()
        .map(r => [r.id, r.position])
    );
    const { resolveName } = this.#peopleNameMap();
    const goals = this.db
      .prepare('SELECT body FROM goal_projects ORDER BY rowid')
      .all()
      .map(row => {
        const p = JSON.parse(row.body),
          latest = progressEvents(p)[0];
        return {
          id: p.id,
          name: p.name,
          status: p.status,
          owner: p.owner,
          ownerName: resolveName(p.owner) || p.ownerName || null,
          goal: projectTerms(p).goal,
          latest: latest?.title || '',
        };
      });
    const historical = this.store.snapshot.records
      .filter(r => r.kind === 'project' && r.status !== 'deleted')
      .map(r => ({
        id: r.id,
        name: r.name,
        status: statuses[r.status] || '进行中',
        ontology: r.ontologyId,
        legacy: true,
      }));
    return [...goals, ...historical].sort(
      (a, b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity)
    );
  }
  options(kind, query = '') {
    const manifest = this.mirror.state.manifest || {};
    const values =
      kind === 'source'
        ? (manifest.sources || []).map(s => ({
            id: s.id,
            name: s.title || s.name || s.id,
            kind: s.kind,
          }))
        : kind === 'person'
          ? (manifest.people || [])
              .filter(v => !v.mergedInto)
              .map(p => ({ id: p.id, name: p.name || p.displayName || p.id }))
          : kind === 'object'
            ? this.store.snapshot.records
                .filter(
                  r =>
                    !['ontology', 'schema', 'type', 'project', 'claim'].includes(r.kind) &&
                    r.ontologyId &&
                    !r.mergedInto
                )
                .map(r => ({ id: r.id, name: r.name, ontology: r.ontologyId }))
            : kind === 'knowledge'
              ? this.store.snapshot.records
                  .filter(r => r.kind === 'claim' && (!r.state || r.state === 'adopted'))
                  .map(r => ({ id: r.id, name: r.name, ontology: r.ontologyId }))
              : [];
    return values.filter(v =>
      v.name?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    );
  }
  suggest(input) {
    demand(!this.store.sourceRemovalBusy, '正在处理资料删除，请稍后提交建议', 409);
    const p = this.get(input.id),
      item = p.items?.find(x => x.id === input.itemId),
      record = p.history.find(e => e.id === item?.eventId);
    const target = this.store.snapshot.records.find(
      r =>
        r.id === input.targetId &&
        inOntology(r, input.ontologyId) &&
        !['ontology', 'schema', 'type', 'project', 'claim'].includes(r.kind)
    );
    demand(target, '请选择建议描述的业务对象');
    demand(record?.refs?.length, '这条事项尚未附上原文依据');
    const evidence = record.refs
      .filter(
        ref =>
          !ref.removedBy &&
          ref.block &&
          ref.quote &&
          this.mirror.permitsCitation({
            sourceId: ref.source,
            snapshotId: ref.version,
            blockId: ref.block,
          })
      )
      .map(ref => ({
        sourceId: ref.source,
        snapshotId: ref.version,
        blockId: ref.block,
        quote: ref.quote,
      }));
    demand(evidence.length, '这条事项的依据当前不能用于提交建议', 409);
    return this.store.submitContribution({
      operationId: input.operationId,
      ontologyId: input.ontologyId,
      targetId: target.id,
      kind: 'information',
      summary: field(input.summary, 12000, '建议内容', true),
      evidence,
      scope: { projectId: p.id, entryId: record.id },
      submittedBy: '用户',
    });
  }
  references(kind, id) {
    if (!['source', 'person', 'knowledge'].includes(kind) || !id) return [];
    const items = [];
    for (const row of this.db.prepare('SELECT body FROM goal_projects ORDER BY rowid').iterate()) {
      const p = JSON.parse(row.body);
      const entry = p.history.find(e =>
        kind === 'source'
          ? projectEventRefs(e).some(ref => !ref.removedBy && this.sameEntry(ref.source, id))
          : e.context?.confirmedBy === id || (e.details && referencedIds(e.details, kind).has(id))
      );
      const inBrief = kind !== 'source' && referencedIds(p.brief, kind).has(id);
      const owner = kind === 'person' && p.owner === id,
        following = kind === 'source' && this.follows(p, id);
      if (owner || following || inBrief || entry)
        items.push({
          id: p.id,
          name: p.name,
          tab: following ? 'context' : inBrief || owner ? 'notes' : 'overview',
          entry: following || inBrief || owner ? undefined : entry?.id,
        });
    }
    return items;
  }
  recordReferences(sourceId, snapshotId) {
    const following = [],
      citations = [];
    for (const row of this.db.prepare('SELECT body FROM goal_projects ORDER BY rowid').iterate()) {
      const project = JSON.parse(row.body);
      if (this.follows(project, sourceId))
        following.push({ id: project.id, name: project.name, tab: 'context' });
      for (const entry of project.history) {
        const seen = new Set();
        for (const ref of projectEventRefs(entry)) {
          const key = JSON.stringify([ref.source, ref.version, ref.block || '']);
          if (seen.has(key)) continue;
          seen.add(key);
          if (
            this.sameEntry(ref.source, sourceId) &&
            ref.version === snapshotId &&
            this.readableRef(ref)
          )
            citations.push({
              id: project.id,
              name: project.name,
              tab: 'overview',
              entry: entry.id,
              sourceId: ref.source,
              snapshotId,
              blockId: ref.block,
              quote: ref.quote,
            });
        }
      }
    }
    return { following, citations };
  }
  detail(id) {
    const p = this.get(id);
    for (const event of p.history)
      for (const ref of projectEventRefs(event))
        if (!this.readableRef(ref)) {
          delete ref.quote;
          ref.unavailable = true;
        }
    const originIds = new Set([
      ...p.sources,
      ...p.history.flatMap(projectEventRefs).map(ref => ref.source),
    ]);
    const { resolveName } = this.#peopleNameMap();
    return {
      ...p,
      ownerName: resolveName(p.owner) || p.ownerName || null,
      materials: [...originIds].map(id => {
        const s = this.mirror.getSource(id);
        return {
          id,
          name: s?.title || s?.name || '历史资料',
          available: this.mirror.isActive(id),
          kind: s?.kind,
        };
      }),
      runs: this.runs(id),
    };
  }
  run(row) {
    return {
      ...JSON.parse(row.body),
      id: row.id,
      projectId: row.project_id,
      sourceId: row.source_id,
      status: row.status,
    };
  }
  runs(id) {
    return this.db
      .prepare('SELECT * FROM goal_runs WHERE project_id=? ORDER BY rowid DESC')
      .all(id)
      .map(row => this.run(row));
  }
  recentRuns(limit = 40) {
    return this.db
      .prepare('SELECT * FROM goal_runs ORDER BY rowid DESC LIMIT ?')
      .all(limit)
      .map(row => {
        const { id, projectId, sourceId, name, status, startedAt, queuedAt, finishedAt, summary } =
          this.run(row);
        return { id, projectId, sourceId, name, status, startedAt, queuedAt, finishedAt, summary };
      });
  }
  command(action, input) {
    demand(!this.store.sourceRemovalBusy, '正在处理资料删除，请稍后保存项目', 409);
    demand(
      input && typeof input === 'object' && /^[\w-]{8,100}$/.test(input.operationId || ''),
      '缺少有效的操作编号'
    );
    return this.atomic(() => {
      const hash = digest([action, input]),
        prior = this.db.prepare('SELECT * FROM goal_commands WHERE id=?').get(input.operationId);
      if (prior) {
        demand(hash === prior.hash, '操作编号已被使用', 409);
        return JSON.parse(prior.result);
      }
      const result = this.apply(action, input);
      this.db
        .prepare('INSERT INTO goal_commands VALUES(?,?,?)')
        .run(input.operationId, hash, JSON.stringify(result));
      return result;
    });
  }
  apply(action, i) {
    if (action === 'order') {
      const all = this.list().map(p => p.id);
      demand(
        ids(i.order) &&
          ids(i.previous) &&
          i.order.length === all.length &&
          new Set(i.order).size === all.length &&
          i.order.every(id => all.includes(id)) &&
          JSON.stringify(i.previous) === JSON.stringify(all),
        '项目列表已更新，请重新打开排序',
        409
      );
      i.order.forEach((id, n) =>
        this.db.prepare('INSERT OR REPLACE INTO goal_project_order VALUES(?,?)').run(id, n)
      );
      return { ordered: true };
    }
    let p, event;
    if (action === 'create') {
      const id = 'goal-' + randomUUID();
      p = {
        id,
        name: field(i.name, 150, '项目名称', true),
        status: i.status || '进行中',
        owner: i.owner || '',
        brief: field(i.brief || '', 100000, '项目说明'),
        sources: [],
        history: [],
        items: [],
        createdAt: stamp(),
      };
      demand(['待启动', '进行中'].includes(p.status), '请选择项目的初始状态');
      if (p.owner)
        demand(
          this.options('person').some(person => person.id === p.owner),
          '负责人不存在'
        );
      this.setSources(p, i.sources || []);
      let origin = null;
      if (i.origin) {
        const { source, version, block } = i.origin;
        demand(
          p.sources.includes(source) &&
            this.mirror.versions(source).some(v => v.snapshotId === version) &&
            this.mirror.permitsCitation({ sourceId: source, snapshotId: version, blockId: block }),
          '立项资料版本已停用或不属于所选来源',
          409
        );
        const snapshot = this.mirror.readSnapshot(version),
          passage = block && snapshot.blocks.find(b => b.id === block);
        demand(!block || passage, '所选原文段落不存在');
        origin = {
          source,
          version,
          name: this.mirror.getSource(source)?.title,
          block: block || null,
          position: passage?.heading || block || '全文',
          quote: passage?.text?.slice(0, 400) || '',
        };
      }
      recordEvent(p, '创建项目', '', origin, '你');
      if (origin) recordEvent(p, '选定立项依据：' + origin.name, '', origin, '你', null, '立项');
      const tail = this.db.prepare('SELECT MAX(position) AS n FROM goal_project_order').get().n;
      this.db.prepare('INSERT INTO goal_project_order VALUES(?,?)').run(id, (tail ?? 0) + 1);
    } else {
      p = this.get(i.id);
      demand(p.version === i.expectedVersion, '项目已更新。请重新核对后保存。', 409);
      switch (action) {
        case 'state':
          demand(transitionProject(p, i.target), '当前状态无法执行此操作', 409);
          break;
        case 'brief':
          if (i.name !== undefined) p.name = field(i.name, 150, '项目名称', true);
          const changed = editBrief(p, field(i.brief, 100000, '项目说明'));
          if (changed.includes('scope')) p.manualScope = true;
          if (i.owner !== undefined) {
            demand(
              !i.owner ||
                i.owner === p.owner ||
                this.options('person').some(person => person.id === i.owner),
              '负责人不存在'
            );
            p.owner = i.owner;
          }
          recordEvent(p, '修改项目说明', '', '', '你');
          break;
        case 'item': {
          const item = (p.items || []).find(row => row.id === i.itemId);
          demand(item, '跟进事项不存在', 404);
          demand(['待跟进', '已完成'].includes(i.state), '请选择跟进状态');
          Object.assign(item, {
            state: i.state,
            note: field(i.note || '', 12000, '跟进说明'),
            updatedAt: stamp(),
          });
          recordEvent(p, '更新跟进事项', item.text + ' · ' + item.state, null, '你');
          break;
        }
        case 'sources':
          this.setSources(p, i.sources);
          break;
        case 'duty-reference':
          p.dutyBookId = i.bookId || null;
          break;
        case 'progress':
          try {
            event = saveManualProgress(p, {
              id: i.eventId,
              title: field(i.title, 300, '进展标题', true),
              on: i.on,
              details: field(i.details || '', 100000, '补充说明'),
              key: i.key,
              basisIds: i.basisIds,
            });
          } catch (error) {
            throw new AppError(error.message);
          }
          break;
        case 'key':
          event = p.history.find(e => e.id === i.eventId && e.kind);
          demand(event && typeof i.key === 'boolean', '这条进展无法调整关键标记');
          setProgressKey(event, i.key);
          break;
        case 'retry': {
          const row = this.db
            .prepare('SELECT * FROM goal_runs WHERE id=? AND project_id=?')
            .get(i.runId, p.id);
          demand(
            row &&
              row.status === 'failed' &&
              isActive(p) &&
              p.sources.includes(row.source_id) &&
              this.mirror.isActive(row.source_id),
            '当前执行无法重试',
            409
          );
          this.db.prepare("UPDATE goal_runs SET status='queued' WHERE id=?").run(row.id);
          return { id: p.id, runId: row.id };
        }
        default:
          throw new AppError('项目操作不存在', 404);
      }
    }
    this.save(p);
    this.reconcileProject(p);
    return { id: p.id, version: (p.version || 0) + 1, ...(event ? { eventId: event.id } : {}) };
  }
  setSources(p, list) {
    demand(ids(list), '请选择项目资料');
    const selected = [...new Set(list)];
    demand(
      selected.every(id => p.sources.includes(id) || this.mirror.isActive(id)),
      '资料已停用或不在可跟进范围',
      409
    );
    if (
      p.removedSubscriptions &&
      (selected.some(id => !p.sources.includes(id)) || p.sources.some(id => !selected.includes(id)))
    )
      delete p.removedSubscriptions;
    for (const id of new Set([...p.sources, ...selected])) {
      const added = selected.includes(id);
      if (added === p.sources.includes(id)) continue;
      p.subscribedAfter ??= {};
      if (added) p.subscribedAfter[id] = this.mirror.state.manifest?.cursor || 0;
      else delete p.subscribedAfter[id];
      const source = this.mirror.getSource(id);
      recordEvent(
        p,
        added ? '添加项目资料' : '停止跟进资料',
        source?.title || '历史资料',
        null,
        '你'
      );
    }
    p.sources = selected;
  }
  reconcileProject(p) {
    if (!p.sources.length) return;
    for (const source of p.sources) {
      if (this.mirror.isActive(source))
        for (const version of this.mirror.selectedVersions(source))
          this.enqueue(p.id, source, version);
    }
  }
  enqueue(projectId, source, version) {
    const revision = keyOf(source, version);
    const run = {
      name: version.title || this.mirror.getSource(source)?.title || '项目资料',
      snapshotId: version.snapshotId,
      revision,
      blockIds: version.blockIds,
      queuedAt: stamp(),
    };
    this.db
      .prepare("INSERT OR IGNORE INTO goal_runs VALUES(?,?,?,?,'queued',?)")
      .run('follow-' + randomUUID(), projectId, source, revision, JSON.stringify(run));
  }
  async catchUp() {
    if (this.store.sourceRemovalBusy) return;
    const mirror = this.mirror,
      max = mirror.state.manifest?.cursor;
    if (!Number.isSafeInteger(max)) return;
    const checkpoint = this.db.prepare('SELECT cursor FROM goal_feed WHERE singleton=1').get();
    const advance = cursor =>
      this.db.prepare('INSERT OR REPLACE INTO goal_feed VALUES(1,?)').run(cursor);
    if (
      !checkpoint ||
      !this.db
        .prepare("SELECT 1 FROM goal_projects WHERE json_array_length(body,'$.sources')>0 LIMIT 1")
        .get()
    ) {
      advance(max);
      return;
    }
    let cursor = checkpoint.cursor;
    while (cursor < max) {
      const batch = await mirror.changes(cursor);
      if (this.store.sourceRemovalBusy) return;
      for (const change of batch.items) {
        if (change.sequence > max) break;
        const source = change.objectId,
          snapshotId = change.snapshotId;
        if (change.kind === 'material.saved' && snapshotId && mirror.isActive(source)) {
          const followers = () =>
            this.db
              .prepare('SELECT body FROM goal_projects')
              .all()
              .map(row => JSON.parse(row.body))
              .filter(p =>
                p.sources.some(
                  id =>
                    this.sameEntry(id, source) && (p.subscribedAfter?.[id] ?? 0) < change.sequence
                )
              );
          const material = mirror.getSource(source);
          // Chat manifests already group the currently retained messages across all snapshots.
          if (material.kind !== 'chat' && followers().length) {
            let version = mirror.selectedVersions(source).find(v => v.snapshotId === snapshotId);
            if (!version && mirror.permitsCitation({ sourceId: source, snapshotId })) {
              await mirror.prefetchCitation(source, snapshotId);
              if (this.store.sourceRemovalBusy) return;
              const snap = mirror.readSnapshot(snapshotId);
              const blockIds = snap.blocks
                .map(b => b.id)
                .filter(blockId =>
                  mirror.permitsCitation({ sourceId: source, snapshotId, blockId })
                );
              if (blockIds.length)
                version = { snapshotId, title: snap.source?.title || material.title, blockIds };
            }
            if (version)
              for (const p of followers()) {
                const subscribedId = p.sources.find(id => this.sameEntry(id, source));
                this.enqueue(p.id, subscribedId, version);
              }
          }
        }
        advance(change.sequence);
        cursor = change.sequence;
      }
      if (!batch.hasMore || !batch.items.length) break;
    }
  }
  reconcile() {
    for (const row of this.db.prepare('SELECT body FROM goal_projects').all())
      this.reconcileProject(JSON.parse(row.body));
  }
  inScope(p, run) {
    if (!isActive(p) || !this.follows(p, run.sourceId) || !this.mirror.isActive(run.sourceId))
      return false;
    const frozen = this.mirror
      .selectedVersions(run.sourceId)
      .find(v => v.snapshotId === run.snapshotId);
    if (frozen) {
      const allowed = new Set(frozen.blockIds);
      if (!run.blockIds.every(id => allowed.has(id))) return false;
    }
    const excluded = this.mirror.state.manifest?.referenceScope?.excluded || [];
    if (
      excluded.some(
        x =>
          x.sourceId === run.sourceId &&
          run.blockIds.some(id => id.startsWith('sync-' + x.componentId + '-'))
      )
    )
      return false;
    return this.mirror.permitsCitation({
      sourceId: run.sourceId,
      snapshotId: run.snapshotId,
      blockIds: run.blockIds,
    });
  }
  next() {
    if (this.store.sourceRemovalBusy) return null;
    for (const row of this.db
      .prepare("SELECT * FROM goal_runs WHERE status='queued' ORDER BY rowid")
      .iterate()) {
      const run = this.run(row),
        p = this.get(run.projectId);
      if (run.retryAfter > Date.now() || !this.inScope(p, run)) continue;
      return { project: p, run };
    }
    return null;
  }
  setRun(run, status, fields = {}) {
    const next = { ...run, ...fields, status };
    const write = this.db
      .prepare(
        "UPDATE goal_runs SET status=?,body=? WHERE id=? AND status!='cancelled' AND COALESCE(json_extract(body,'$.dispatchEpoch'),0)=?"
      )
      .run(status, JSON.stringify(next), run.id, run.dispatchEpoch || 0);
    if (write.changes) Object.assign(run, next);
  }
  finish(run, baseline, result) {
    return this.atomic(() => {
      const live = this.db
        .prepare(
          "SELECT status, COALESCE(json_extract(body,'$.dispatchEpoch'),0) AS epoch FROM goal_runs WHERE id=?"
        )
        .get(run.id);
      if (!live || live.status === 'cancelled' || live.epoch !== (run.dispatchEpoch || 0)) return;
      const p = this.get(run.projectId);
      if (!this.inScope(p, run) || p.version !== baseline.version) {
        this.setRun(run, 'queued', { summary: '等候核对最新项目内容' });
        return;
      }
      const now = stamp(),
        today = localDay(),
        entries = [];
      for (const item of result) {
        const existing = item.sameAs && p.history.find(e => e.id === item.sameAs && e.kind);
        const refs = item.refs;
        if (existing) {
          const fresh = refs.filter(
            ref =>
              !existing.refs.some(
                r => r.source === ref.source && r.version === ref.version && r.block === ref.block
              )
          );
          existing.refs.push(...fresh);
          entries.push(existing.id);
          continue;
        }
        const record = recordEvent(
          p,
          item.title,
          item.text,
          null,
          '项目 Agent',
          run.id,
          item.kind,
          item.on,
          today
        );
        Object.assign(record, {
          recordedAt: now,
          refs,
          suggestedKey: item.key,
          derivedFrom: item.inputs,
          context: item.context,
        });
        if (item.context.followUp) {
          const text = item.context.followUp.text;
          p.items ??= [];
          const task = p.items.find(x => x.text === text && x.state !== '已完成') || {
            id: 'item-' + randomUUID(),
            text,
            eventId: record.id,
            state: '待跟进',
          };
          if (!p.items.includes(task)) p.items.push(task);
          record.context.followUp = { text, itemId: task.id };
        }
        if (item.scope && !p.manualScope) writeScope(p, item.scope);
        if (item.close && (!p.reopenedOn || item.on > p.reopenedOn))
          transitionProject(p, '已结束', { actor: '项目 Agent', on: item.on, event: record });
        entries.push(record.id);
      }
      if (entries.length) this.save(p);
      this.setRun(run, 'completed', {
        finishedAt: now,
        entries,
        summary: entries.length
          ? '已核对并更新 ' + new Set(entries).size + ' 条进展'
          : '已核对原文，没有新的项目进展',
      });
    });
  }
}
