import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, sha, canonical } from '../../shared/storage-utils.mjs';
import { selectedChatAssets } from '../../shared/chat-assets.mjs';
import { recordsFor, selectRecords } from '../catalog/select-material-records.mjs';
import { savedBlocks, recordId } from '../../shared/material-record.mjs';

function consumerBlockIds(source, snapshot, blockIds) {
  if (source.kind === 'chat') return blockIds;
  const blocks = snapshot.blocks || [];
  const tablesWithRows = new Set(
    blocks
      .filter(b => ['row', 'sheet-row', 'table-row'].includes(b.type) && b.table)
      .map(b => b.table)
  );
  const byId = new Map(blocks.map(b => [b.id, b]));
  return blockIds.filter(id => {
    const block = byId.get(id);
    if (!block) return true;
    if (!block.table || !tablesWithRows.has(block.table)) return true;
    if (
      ['row', 'sheet-row', 'table-row', 'image', 'img', 'image-ocr', 'file', 'attachment'].includes(
        block.type
      )
    )
      return true;
    return !(block.inTableCell || block.cellId);
  });
}

function isDecorativeImage(item) {
  if (item.decorative === true || item.messageType === 'sticker') return true;
  if (
    Number.isFinite(item.width) &&
    Number.isFinite(item.height) &&
    item.width > 0 &&
    item.height > 0 &&
    item.width < 72 &&
    item.height < 72 &&
    !item.ocr?.lines?.length
  )
    return true;
  return false;
}

const WORKBENCH_SYNC_MANIFEST_KEY =
  /^workbench-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_WORKBENCH_SYNC_MANIFESTS = 5;
const MAX_CONSUMER_ITEMS = 1000;

/** Freeze accepted original versions for independent consumers, without resetting acquisition. */
export class MaterialConsumer {
  constructor(store, { registry, catalog, people, orgDirectory }) {
    this.orgDirectory = orgDirectory;
    this.store = store;
    this.db = store.db;
    this.registry = registry;
    this.catalog = catalog;
    this.people = people;
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS material_consumer_manifests(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,input_hash TEXT NOT NULL,payload TEXT NOT NULL)'
    );
    this.pruneWorkbenchSyncManifests();
  }
  pruneWorkbenchSyncManifests(keep = MAX_WORKBENCH_SYNC_MANIFESTS) {
    const limit = Math.max(1, Number(keep) || MAX_WORKBENCH_SYNC_MANIFESTS);
    const rows = this.db
      .prepare(
        "SELECT rowid, request_key FROM material_consumer_manifests WHERE request_key LIKE 'workbench-%' ORDER BY rowid DESC"
      )
      .all()
      .filter(row => WORKBENCH_SYNC_MANIFEST_KEY.test(row.request_key));
    if (rows.length <= limit) return 0;
    const stale = rows.slice(limit);
    const remove = this.db.prepare('DELETE FROM material_consumer_manifests WHERE rowid=?');
    for (const row of stale) remove.run(row.rowid);
    return stale.length;
  }
  freeze({ requestId, sourceIds, ranges = {}, records } = {}) {
    if (
      !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId || '') ||
      (sourceIds !== undefined &&
        (!Array.isArray(sourceIds) ||
          sourceIds.length > MAX_CONSUMER_ITEMS ||
          sourceIds.some(id => typeof id !== 'string')))
    )
      throw new AppError('消费者清单请求无效');
    const ids = sourceIds
      ? [...new Set(sourceIds.map(id => this.store.resolveId(id)))].sort()
      : null;
    if (
      !ranges ||
      typeof ranges !== 'object' ||
      Array.isArray(ranges) ||
      Object.keys(ranges).some(id => !ids?.includes(id))
    )
      throw new AppError('时间范围必须对应本次明确选择的群聊');
    for (const [id, range] of Object.entries(ranges)) {
      const source = this.store.getSource(id),
        allowed = this.registry.effective(id).range;
      if (
        source?.kind !== 'chat' ||
        !range ||
        typeof range.from !== 'string' ||
        typeof range.to !== 'string' ||
        ![range.from, range.to].every(value =>
          /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
        ) ||
        Object.keys(range).some(key => !['from', 'to'].includes(key)) ||
        !Number.isFinite(Date.parse(range.from)) ||
        !Number.isFinite(Date.parse(range.to)) ||
        Date.parse(range.from) >= Date.parse(range.to)
      )
        throw new AppError('群聊时间范围无效');
      if (
        (allowed?.from && Date.parse(range.from) < Date.parse(allowed.from)) ||
        (allowed?.to && Date.parse(range.to) > Date.parse(allowed.to))
      )
        throw new AppError('本次群聊时间不能超出来源允许的范围', 403);
    }
    if (
      records !== undefined &&
      (!Array.isArray(records) ||
        !records.length ||
        records.length > MAX_CONSUMER_ITEMS ||
        !ids ||
        Object.keys(ranges).length ||
        records.some(
          r =>
            !r ||
            !ids.includes(r.sourceId) ||
            !/^[a-f0-9]{64}$/.test(r.snapshotId) ||
            !r.versionToken
        ) ||
        ids.some(id => !records.some(r => r.sourceId === id)) ||
        new Set(records.map(r => recordId(r.sourceId, r.snapshotId))).size !== records.length)
    )
      throw new AppError('材料记录范围无效');
    const inputHash = sha(
      canonical(records ? { ids, records } : Object.keys(ranges).length ? { ids, ranges } : ids)
    );
    const old = this.db
      .prepare('SELECT * FROM material_consumer_manifests WHERE request_key=?')
      .get(requestId);
    if (old) {
      if (old.input_hash !== inputHash)
        throw new AppError('同一消费者请求不能改用其他来源范围', 409);
      return this.checked(JSON.parse(old.payload));
    }
    const sources = [],
      versions = [];
    const candidates = ids
      ? ids.map(id => this.store.getSource(id)).filter(Boolean)
      : this.store.sources();
    const inScope = candidates.filter(source => this.registry.inScope(source.id));
    const chats = new Map();
    for (const source of inScope) {
      const selectedRecords = records?.filter(record => record.sourceId === source.id);
      const allowed =
        selectedRecords ||
        (source.kind === 'document'
          ? selectRecords(this.catalog, recordsFor(this.catalog, [source]), { usage: 'active' })
              .eligible
          : this.catalog.versions(source.id, 'active'));
      if (!allowed.length) continue;
      const settings = this.registry.settings(source.id);
      sources.push({
        ...source,
        snapshotId: allowed[0].snapshotId,
        role: settings.role,
        purpose: settings.purpose,
        usage: 'active',
      });
      const scopedChatRecords = [];
      if (source.kind === 'chat') {
        const id = this.store.materialId(source.id);
        if (!chats.has(id)) chats.set(id, []);
        chats.get(id).push({
          source,
          role: settings.role,
          defaultId: allowed[0].snapshotId,
          records: scopedChatRecords,
        });
      }
      if (records) {
        for (const record of selectedRecords) {
          if (
            !this.store.version(source.id, record.snapshotId) ||
            this.registry.state(source.id, record.snapshotId).effective !== 'active'
          )
            throw new AppError('记录已移出允许使用的范围', 409);
          const { item } = this.catalog.recordParts(source, record.snapshotId);
          if (record.versionToken !== item.recordToken)
            throw new AppError('记录或人员核对结果已变化，请刷新后重新选择', 409);
          const range = record.range || item.messageRange;
          if (
            record.range &&
            (source.kind !== 'chat' ||
              !Number.isFinite(Date.parse(range.from)) ||
              !Number.isFinite(Date.parse(range.to)) ||
              Date.parse(range.from) >= Date.parse(range.to) ||
              (item.messageRange.from &&
                Date.parse(range.from) < Date.parse(item.messageRange.from)) ||
              (item.messageRange.to && Date.parse(range.to) > Date.parse(item.messageRange.to)))
          )
            throw new AppError('所选时段超出这条群聊记录');
          if (source.kind === 'chat') {
            scopedChatRecords.push({ sourceId: source.id, snapshotId: record.snapshotId, range });
            continue;
          }
          const readable = this.registry.readableSnapshot(
            source,
            this.store.readSnapshot(record.snapshotId)
          );
          const blocks = savedBlocks(source, readable, range, this.registry.referenceScope());
          if (
            !blocks.length &&
            !(
              source.kind === 'meeting' &&
              typeof readable.derived?.noteMarkdown === 'string' &&
              readable.derived.noteMarkdown.trim()
            )
          )
            throw new AppError('这条记录在所选范围内没有可提炼的原文');
          versions.push(
            this.version(
              source,
              record.snapshotId,
              blocks.map(b => b.id),
              { role: settings.role, range, gaps: item.gaps || [], aggregate: false }
            )
          );
        }
      } else if (source.kind !== 'chat') {
        const snapshot = this.registry.readableSnapshot(
          source,
          this.store.readSnapshot(allowed[0].snapshotId)
        );
        versions.push(
          this.version(
            source,
            allowed[0].snapshotId,
            snapshot.blocks.map(block => block.id),
            { role: settings.role, aggregate: false }
          )
        );
      }
    }
    for (const origins of chats.values())
      versions.push(...this.chatVersions(origins, records, ranges));
    if (ids && ids.some(id => !sources.some(source => source.id === id)))
      throw new AppError('请求包含未允许使用、未获取或已移出范围的资料', 403);
    let offset = 0,
      persons = [];
    do {
      const page = this.people.list({ limit: 100, offset, includeMerged: true });
      persons.push(...page.items);
      offset = page.nextOffset;
    } while (offset !== null);
    const scope = this.registry.activeScope(),
      cursor = Number(
        this.db.prepare('SELECT COALESCE(MAX(sequence),0) n FROM catalog_changes').get().n
      );
    const references = this.registry.referenceScope();
    const aliases = this.db
      .prepare(
        'SELECT id,source_id AS sourceId FROM source_aliases WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY rowid'
      )
      .all(JSON.stringify(sources.map(source => source.id)));
    const exclusionScope =
      ids && !records
        ? this.store.sources().filter(source => this.registry.inScope(source.id))
        : inScope;
    const excludedVersions = exclusionScope.flatMap(source =>
      this.store.versions(source.id).flatMap(version => {
        const usage = this.registry.state(source.id, version.snapshotId).effective;
        return usage === 'active'
          ? []
          : [{ sourceId: source.id, snapshotId: version.snapshotId, usage }];
      })
    );
    const organizationScopes = this.orgDirectory?.referenceIndex() || [];
    const value = {
      schemaVersion: 1,
      requestId,
      cursor,
      organizationIndexVersion: 2,
      organizationScopes,
      scope: scope
        ? {
            id: scope.id,
            version: scope.version,
            window: scope.window,
            exclusions: scope.exclusions,
          }
        : null,
      referenceScope: references,
      readPolicies: Object.fromEntries(
        inScope.map(source => [source.id, this.readPolicy(source.id)])
      ),
      sources,
      versions,
      excludedVersions,
      aliases,
      people: persons,
      createdAt: new Date().toISOString(),
    };
    value.id = 'manifest-' + sha(canonical(value));
    this.db
      .prepare('INSERT INTO material_consumer_manifests VALUES(?,?,?,?)')
      .run(value.id, requestId, inputHash, JSON.stringify(value));
    if (
      !ids &&
      !records &&
      !Object.keys(ranges).length &&
      WORKBENCH_SYNC_MANIFEST_KEY.test(requestId)
    )
      this.pruneWorkbenchSyncManifests();
    return value;
  }
  chatVersions(origins, records, ranges) {
    const selected = origins.flatMap(origin => origin.records);
    const conversation = this.catalog.conversation(origins[0].source, {
      usage: 'active',
      sourceIds: origins.map(({ source }) => source.id),
      rangesBySource: ranges,
      ...(records && { records: selected }),
    });
    const messages = conversation.items.filter(
      message => !message.deleted && !message.revisionUncertain
    );
    if (!messages.length && (records || origins.some(({ source }) => ranges[source.id])))
      throw new AppError('所选群聊时段没有已获取且允许使用的消息');
    const selections = new Map();
    for (const record of selected)
      selections.set(recordId(record.sourceId, record.snapshotId), { ...record, blockIds: [] });
    for (const message of messages) {
      const key = recordId(message.sourceId, message.snapshotId);
      if (!selections.has(key))
        selections.set(key, {
          sourceId: message.sourceId,
          snapshotId: message.snapshotId,
          range: ranges[message.sourceId] || conversation.range,
          blockIds: [],
        });
      selections.get(key).blockIds.push(message.blockId);
    }
    return origins.flatMap(({ source, role, defaultId }) => {
      const owned = [...selections.values()].filter(record => record.sourceId === source.id);
      if (!owned.length)
        owned.push({
          snapshotId: defaultId,
          range: ranges[source.id] || conversation.range,
          blockIds: [],
        });
      return owned.map(record =>
        this.version(source, record.snapshotId, record.blockIds, {
          role,
          range: record.range,
          gaps: conversation.gaps,
          aggregate: false,
        })
      );
    });
  }
  version(source, snapshotId, blockIds, extra) {
    const snapshot = this.registry.readableSnapshot(source, this.store.readSnapshot(snapshotId)),
      { media, unknownMediaScope } =
        source.kind === 'chat'
          ? selectedChatAssets(snapshot, blockIds)
          : { media: snapshot.media || [], unknownMediaScope: 0 };
    const filteredBlockIds = consumerBlockIds(source, snapshot, blockIds);
    return {
      sourceId: source.id,
      snapshotId,
      kind: source.kind,
      title: source.title,
      blockIds: filteredBlockIds,
      imageIds: media
        .filter(item => item.asset && /^image\//.test(item.mime || '') && !isDecorativeImage(item))
        .map(item => item.id),
      ...(source.kind === 'meeting'
        ? { speakerBindings: this.people.bindings(source.id, snapshotId) }
        : {}),
      coverage: {
        ...(snapshot.source.coverage || {}),
        ...(unknownMediaScope ? { unknownMediaScope } : {}),
      },
      publishedAt: snapshot.source.publishedAt || null,
      revisedAt: snapshot.source.revisedAt || null,
      capturedAt: snapshot.source.capturedAt || null,
      ...extra,
    };
  }
  readPolicy(id) {
    const {
      parts,
      range,
      exclude,
      excludedComponents,
      referenceScopeVersion,
      allowedSyncedBlocks,
    } = this.registry.effective(id);
    return {
      parts,
      ...(range && { range }),
      ...(exclude?.length && { exclude }),
      ...(referenceScopeVersion && { referenceScopeVersion, allowedSyncedBlocks }),
      ...(excludedComponents?.length && { excludedComponents }),
    };
  }
  checked(manifest) {
    for (const source of manifest.sources) {
      if (
        this.db
          .prepare(
            'SELECT 1 FROM source_removal_fences WHERE source_id=? AND (removed=1 OR cutoff>=?)'
          )
          .get(source.id, Date.parse(manifest.createdAt) || 0)
      )
        throw new AppError('资料清单中的来源已删除，请重新选择', 409);
      if (
        !this.registry.inScope(source.id) ||
        (manifest.readPolicies &&
          canonical(manifest.readPolicies[source.id]) !== canonical(this.readPolicy(source.id)))
      )
        throw new AppError('资料读取范围已变化，请重新选择', 409);
    }
    if (
      manifest.versions.some(
        v => this.registry.state(v.sourceId, v.snapshotId).effective !== 'active'
      )
    )
      throw new AppError('资料使用状态已变化，请重新选择', 409);
    // Legacy frozen selections predate per-entry policy metadata. Verify their
    // original locations against today's projection before acknowledging their ID.
    if (!manifest.readPolicies) {
      for (const version of manifest.versions) {
        const source = this.store.getSource(version.sourceId);
        if (
          !source ||
          !this.registry.inScope(source.id) ||
          !this.store.version(source.id, version.snapshotId)
        )
          throw new AppError('旧资料清单中的原始入口已变化，请重新选择', 409);
        const snapshot = this.registry.readableSnapshot(
          source,
          this.store.readSnapshot(version.snapshotId)
        );
        const blockIds = new Set((snapshot.blocks || []).map(block => block.id));
        const files =
          source.kind === 'chat' ? selectedChatAssets(snapshot, version.blockIds || []) : snapshot;
        const imageIds = new Set((files.media || []).map(row => row.id));
        if (
          !Array.isArray(version.blockIds) ||
          version.blockIds.some(id => !blockIds.has(id)) ||
          (version.imageIds || []).some(id => !imageIds.has(id))
        )
          throw new AppError('旧资料清单中有原句或附件已不可读取，请重新选择', 409);
      }
    }
    return manifest;
  }
  get(id) {
    const row = this.db
      .prepare('SELECT payload FROM material_consumer_manifests WHERE id=?')
      .get(id);
    if (!row) throw new AppError('冻结的资料清单不存在', 404);
    return this.checked(JSON.parse(row.payload));
  }
  resolvePeople({ manifestId, sourceIds, records, readOnly = false } = {}) {
    const manifest = this.get(manifestId),
      ids = sourceIds || manifest.sources.map(source => source.id);
    if (!Array.isArray(ids) || ids.some(id => !manifest.sources.some(source => source.id === id)))
      throw new AppError('人员出现记录不在本次资料范围内', 403);
    if (
      records !== undefined &&
      (!Array.isArray(records) ||
        records.some(
          r =>
            !r ||
            !ids.includes(r.sourceId) ||
            !manifest.versions.some(v => v.sourceId === r.sourceId && v.snapshotId === r.snapshotId)
        ))
    )
      throw new AppError('人员出现记录不在本次材料内', 403);
    const selected = manifest.versions.filter(
        v =>
          ids.includes(v.sourceId) &&
          (!records ||
            records.some(r => r.sourceId === v.sourceId && r.snapshotId === v.snapshotId))
      ),
      persons = new Map(),
      appearances = [],
      speakers = [],
      unresolved = [];
    for (const version of selected) {
      if (
        !this.registry.inScope(version.sourceId) ||
        this.registry.state(version.sourceId, version.snapshotId).effective !== 'active'
      )
        throw new AppError('资料使用范围已变化，不能再建立新人员', 409);
      const source = this.store.getSource(version.sourceId);
      const snapshot = this.registry.readableSnapshot(
        source,
        this.store.readSnapshot(version.snapshotId)
      );
      const selectedIds = new Set(version.blockIds);
      const partialChat =
        source.kind === 'chat' &&
        (!selectedIds.size || snapshot.blocks.some(b => !selectedIds.has(b.id)));
      const allowedSenders = partialChat
        ? new Set(
            snapshot.blocks
              .filter(b => selectedIds.has(b.id))
              .flatMap(b => [
                b.sender?.id,
                b.sender?.open_id,
                b.authorId,
                ...(b.mentions || []).map(p => p.id || p.openId),
              ])
          )
        : null;
      for (const appearance of snapshot.people || []) {
        if (allowedSenders && !allowedSenders.has(appearance.openId)) continue;
        try {
          const person = this.people.resolveAppearance(
            { ...version, appearanceId: appearance.openId },
            { readOnly }
          );
          persons.set(person.id, person);
          appearances.push({
            sourceId: version.sourceId,
            snapshotId: version.snapshotId,
            appearanceId: appearance.openId,
            personId: person.id,
          });
        } catch (error) {
          if (![400, 409].includes(error.status)) throw error;
          unresolved.push({
            sourceId: version.sourceId,
            snapshotId: version.snapshotId,
            appearanceId: appearance.openId,
            reason: error.message,
          });
        }
      }
      for (const binding of version.speakerBindings || []) {
        const person = this.people.resolve(binding.personId);
        persons.set(person.id, person);
        speakers.push({
          ...binding,
          personId: person.id,
          sourceId: version.sourceId,
          snapshotId: version.snapshotId,
        });
      }
    }
    return { people: [...persons.values()], appearances, speakers, unresolved };
  }
  snapshot({ manifestId, sourceId, snapshotId }) {
    const manifest = this.get(manifestId),
      id = this.store.resolveId(sourceId);
    if (
      !manifest.versions.some(
        version => version.sourceId === id && version.snapshotId === snapshotId
      ) &&
      !manifest.sources.some(source => source.id === id && source.snapshotId === snapshotId)
    )
      throw new AppError('原文不在本次冻结的资料版本中', 403);
    // The receiver can verify the exact immutable bytes, independent of its parser.
    const raw = readFileSync(join(this.store.rawRoot, snapshotId + '.json'), 'utf8');
    if (sha(raw) !== snapshotId) throw new AppError('原文快照校验失败', 500);
    return { manifestId, sourceId: id, snapshotId, raw };
  }
  citation({ sourceId, snapshotId }) {
    const source = this.store.getSource(sourceId);
    if (
      !source ||
      !this.registry.inScope(source.id) ||
      !this.store.versions(source.id).some(version => version.snapshotId === snapshotId)
    )
      throw new AppError('历史引用的来源与版本不匹配', 404);
    const raw = readFileSync(join(this.store.rawRoot, snapshotId + '.json'), 'utf8');
    if (sha(raw) !== snapshotId) throw new AppError('历史原文快照校验失败', 500);
    return {
      source,
      sourceId: source.id,
      snapshotId,
      raw,
      usage: this.registry.state(source.id, snapshotId).effective,
      meaning: '历史引用读取不表示当前允许参与整理',
    };
  }
}
