import { randomUUID } from 'node:crypto';
import { AppError } from '../knowledge/store.mjs';
import { effectiveClaims, inOntology, validId } from '../knowledge/knowledge-model.mjs';

const fail = (message, status = 400) => {
  throw new AppError(message, status);
};
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const uniqueIds = (value, label) => {
  if (!Array.isArray(value) || value.length > 50000 || value.some(id => !validId(id)))
    fail(`${label}格式无效`);
  return [...new Set(value)];
};
const point = value => {
  if (
    !object(value) ||
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.y) ||
    Math.abs(value.x) > 1e7 ||
    Math.abs(value.y) > 1e7
  )
    fail('画布位置无效');
  return { x: value.x, y: value.y };
};

function overlayPreferences(value, seeds) {
  if (value === undefined) return {};
  if (
    !object(value) ||
    seeds.length !== 1 ||
    seeds[0] !== value.scope ||
    !['current', 'cited'].includes(value.edition)
  )
    fail('项目分工范围无效');
  const ref = id =>
    typeof id === 'string' &&
    /^(?:directory-person:)?[a-zA-Z0-9_-]{1,100}(?:@[1-9][0-9]{0,9})?$/.test(id);
  const list = ids => {
    if (!Array.isArray(ids) || ids.length > 5000 || ids.some(id => !ref(id)))
      fail('项目分工标识无效');
    return [...new Set(ids)];
  };
  const positions = value.positions || {};
  if (!object(positions)) fail('节点位置格式无效');
  const keys = list(Object.keys(positions)),
    pinned = list(value.pinned || []);
  if (pinned.some(id => !Object.hasOwn(positions, id))) fail('固定团队需要画布位置');
  const { scope, edition, knowledge = '', focus = '', memberTeam = '' } = value;
  if (
    (knowledge && !validId(knowledge)) ||
    (focus && !ref(focus)) ||
    (memberTeam && !ref(memberTeam)) ||
    typeof value.visible !== 'boolean'
  )
    fail('项目分工显示方式无效');
  return {
    teamOverlay: {
      scope,
      edition,
      knowledge,
      focus,
      memberTeam,
      visible: value.visible,
      open: list(value.open || []),
      pinned,
      positions: Object.fromEntries(keys.map(id => [id, point(positions[id])])),
    },
  };
}

/** User interface preferences only. Never publishes knowledge or starts an Agent. */
export class ExplorationStore {
  constructor(store, { owner = 'local' } = {}) {
    this.store = store;
    this.db = store.db;
    this.owner = owner;
    this.db.exec(`CREATE TABLE IF NOT EXISTS ui_explorations(
      id TEXT PRIMARY KEY,owner TEXT NOT NULL,ontology TEXT NOT NULL,name TEXT NOT NULL,name_key TEXT NOT NULL,
      revision INTEGER NOT NULL,payload TEXT NOT NULL,reference_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(owner,ontology,name_key)
    );`);
  }
  ontology(id) {
    if (!this.store.snapshot.records.some(r => r.kind === 'ontology' && r.id === id))
      fail('本体不存在', 404);
    return id;
  }
  row(ontology, id) {
    this.ontology(ontology);
    const row = this.db
      .prepare('SELECT * FROM ui_explorations WHERE owner=? AND ontology=? AND id=?')
      .get(this.owner, ontology, id);
    if (!row) fail('已保存探索不存在', 404);
    return row;
  }
  summary(row) {
    const config = JSON.parse(row.payload);
    return {
      id: row.id,
      ontologyId: row.ontology,
      name: row.name,
      revision: row.revision,
      objectCount: config.ids.length,
      mode: config.mode,
      layout: config.layout,
      referenceGeneration: row.reference_generation,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  list(ontology) {
    this.ontology(ontology);
    return this.db
      .prepare(
        'SELECT * FROM ui_explorations WHERE owner=? AND ontology=? ORDER BY updated_at DESC,id'
      )
      .all(this.owner, ontology)
      .map(row => this.summary(row));
  }
  get(ontology, id) {
    const row = this.row(ontology, id),
      config = JSON.parse(row.payload),
      records = this.store.snapshot.records,
      types = new Set(records.filter(r => r.kind === 'type').map(r => r.typeKey));
    const available = new Set(
      records
        .filter(r => types.has(r.kind) && !r.mergedInto && inOntology(r, ontology))
        .map(r => r.id)
    );
    const usable = new Set(
      effectiveClaims(records, { ontologyId: ontology, projectId: 'all' }).map(c => c.id)
    );
    return {
      ...this.summary(row),
      config,
      changed: row.reference_generation !== this.store.publication().generation,
      missingObjectIds: config.ids.filter(id => !available.has(id)),
      unavailableClaimIds: config.claimIds.filter(id => !usable.has(id)),
    };
  }
  normalize(ontology, value, previous) {
    if (!object(value)) fail('缺少探索配置');
    const records = this.store.snapshot.records,
      byId = new Map(records.map(r => [r.id, r])),
      types = new Set(records.filter(r => r.kind === 'type').map(r => r.typeKey));
    const ids = uniqueIds(value.ids, '对象集合'),
      claimIds = uniqueIds(value.claimIds || [], '关系依据'),
      known = new Set(ids),
      prior = new Set(previous?.ids || []),
      priorClaims = new Set(previous?.claimIds || []);
    for (const id of ids) {
      const r = byId.get(id);
      if (r ? !types.has(r.kind) || !inOntology(r, ontology) : !prior.has(id))
        fail('探索对象必须属于当前本体');
    }
    for (const id of claimIds) {
      const r = byId.get(id);
      if (r ? r.kind !== 'claim' || !inOntology(r, ontology) : !priorClaims.has(id))
        fail('关系依据必须属于当前本体');
    }
    const seeds = uniqueIds(value.seeds || [], '起点'),
      selected = uniqueIds(value.selected || [], '所选对象'),
      pinned = uniqueIds(value.pinned || [], '固定对象');
    if ([...seeds, ...selected, ...pinned].some(id => !known.has(id)))
      fail('起点、选中和固定对象必须在探索对象集合中');
    const kinds = value.kinds ?? [...types];
    if (!Array.isArray(kinds) || kinds.some(k => !types.has(k))) fail('对象类型无效');
    if (
      !['all', 'local'].includes(value.mode) ||
      !['free', 'hierarchy'].includes(value.layout || 'free') ||
      !['smart', 'all'].includes(value.labels || 'smart')
    )
      fail('探索显示方式无效');
    const relation = value.relation || 'all',
      relations = new Set([
        'all',
        'assignment',
        ...records.filter(r => r.kind === 'type').flatMap(r => (r.relations || []).map(x => x.key)),
      ]);
    if (!relations.has(relation)) fail('关系筛选无效');
    if (!object(value.positions || {})) fail('节点位置格式无效');
    const positions = Object.fromEntries(
      Object.entries(value.positions || {}).map(([id, p]) => {
        if (!known.has(id)) fail('节点位置不属于当前探索');
        return [id, point(p)];
      })
    );
    let viewport = null;
    if (value.viewport != null) {
      if (
        !object(value.viewport) ||
        !Number.isFinite(value.viewport.zoom) ||
        value.viewport.zoom < 0.01 ||
        value.viewport.zoom > 20
      )
        fail('画布缩放无效');
      viewport = { zoom: value.viewport.zoom, pan: point(value.viewport.pan) };
    }
    let branchState;
    if (value.branchState !== undefined) {
      if (!object(value.branchState) || seeds.length !== 1 || value.mode !== 'local')
        fail('分支探索需要一个起点');
      const expanded = uniqueIds(value.branchState.expanded, '已展开对象'),
        added = uniqueIds(value.branchState.added, '加入画布的对象'),
        hidden = uniqueIds(value.branchState.hidden, '移出的对象');
      if (
        [...expanded, ...added, ...hidden].some(id => !known.has(id)) ||
        hidden.includes(seeds[0])
      )
        fail('分支对象不属于当前探索');
      branchState = {
        expanded,
        added,
        hidden,
        ...(value.branchState.layoutVersion === 2 ? { layoutVersion: 2 } : {}),
      };
    }
    return {
      schema: 1,
      ...(branchState ? { branchState } : {}),
      ...overlayPreferences(value.teamOverlay, seeds),
      mode: value.mode,
      ids,
      claimIds,
      seeds,
      selected,
      pinned,
      kinds: [...new Set(kinds)],
      relation,
      positions,
      viewport,
      layout: value.layout || 'free',
      labels: value.labels || 'smart',
      showIsolated: !!value.showIsolated,
    };
  }
  save(ontology, { id, name, expectedRevision, config } = {}) {
    this.ontology(ontology);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60)
      fail('探索名称需要 1–60 个字');
    name = name.trim();
    const nameKey = name.normalize('NFKC').toLowerCase();
    if (id && !validId(id)) fail('探索标识无效');
    const key = id || `exploration-${randomUUID()}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = id ? this.row(ontology, id) : null;
      if (
        previous &&
        (!Number.isInteger(expectedRevision) || expectedRevision !== previous.revision)
      )
        fail('探索已被更新，请重新打开后再保存', 409);
      const duplicate = this.db
        .prepare('SELECT id FROM ui_explorations WHERE owner=? AND ontology=? AND name_key=?')
        .get(this.owner, ontology, nameKey);
      if (duplicate && duplicate.id !== id) fail('已有同名探索，请修改名称或更新原探索', 409);
      const normalized = this.normalize(
          ontology,
          config,
          previous ? JSON.parse(previous.payload) : null
        ),
        time = new Date().toISOString();
      const generation = this.store.publication().generation;
      if (previous)
        this.db
          .prepare(
            'UPDATE ui_explorations SET name=?,name_key=?,revision=revision+1,payload=?,reference_generation=?,updated_at=? WHERE id=? AND owner=?'
          )
          .run(name, nameKey, JSON.stringify(normalized), generation, time, key, this.owner);
      else
        this.db
          .prepare('INSERT INTO ui_explorations VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(
            key,
            this.owner,
            ontology,
            name,
            nameKey,
            1,
            JSON.stringify(normalized),
            generation,
            time,
            time
          );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.get(ontology, key);
  }
  remove(ontology, { id, expectedRevision } = {}) {
    const row = this.row(ontology, id);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== row.revision)
      fail('探索已被更新，请重新打开后再移除', 409);
    this.db
      .prepare('DELETE FROM ui_explorations WHERE id=? AND owner=? AND ontology=? AND revision=?')
      .run(id, this.owner, ontology, expectedRevision);
    return { removedId: id };
  }
}
