import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { BoundedCache } from '../../shared/bounded-cache.mjs';
import { projectSnapshot } from '../../materials/store/material-read-scope.mjs';
import { selectedChatAssets } from '../../shared/chat-assets.mjs';

const digest = /^[a-f0-9]{64}$/;
const mirrorCacheMb = Math.max(32, Number(process.env.LULI_MIRROR_CACHE_MB) || 256);
const mirrorCacheLimits = {
  maxBytes: mirrorCacheMb * 1024 ** 2,
  maxEntryBytes: 64 * 1024 ** 2,
  maxEntries: 512,
};
const MAX_CITATION_INDEX_ENTRIES = 2048;
const MAX_PROJECTED_SNAPSHOT_ENTRIES = 16;
function atomic(path, value) {
  const temporary = path + '.' + randomUUID() + '.pending';
  writeFileSync(temporary, value, { flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}
function manifestCore(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  const { id: _id, requestId: _requestId, createdAt: _createdAt, ...rest } = manifest;
  return rest;
}

/** Consumer-owned cache. The shared database and collection cursors stay private
 * to the data service; cached immutable bytes keep existing citations readable. */
export class MaterialMirror {
  #savedRef = null;
  #savedCanonical = null;

  constructor(root, client) {
    this.root = join(root, 'material-cache');
    this.rawRoot = join(this.root, 'raw');
    this.client = client;
    this.readOnly = true;
    this.cache = new BoundedCache(mirrorCacheLimits);
    this.verifiedSources = new Map();
    this.verifiedVersions = new Map();
    this.remote = true;
    mkdirSync(this.rawRoot, { recursive: true, mode: 0o700 });
    this.stateFile = join(this.root, 'catalog.json');
    const hasFile = existsSync(this.stateFile);
    this.state = hasFile
      ? JSON.parse(readFileSync(this.stateFile, 'utf8'))
      : { schemaVersion: 1, manifest: null, sources: {}, aliases: {}, versions: {} };
    if (this.state.schemaVersion !== 1) throw new AppError('本体资料缓存版本不兼容', 500);
    if (hasFile) {
      this.#savedRef = this.state;
      this.#savedCanonical = canonical(this.state);
    }
  }
  #saveState(next) {
    const nextCanonical = canonical(next);
    const currentCanonical =
      this.#savedRef === this.state ? this.#savedCanonical : canonical(this.state);
    if (existsSync(this.stateFile) && nextCanonical === currentCanonical) {
      this.state = next;
      this.#savedRef = next;
      this.#savedCanonical = nextCanonical;
      return false;
    }
    atomic(this.stateFile, JSON.stringify(next));
    this.state = next;
    this.#savedRef = next;
    this.#savedCanonical = nextCanonical;
    return true;
  }
  removeSources(sources, cutoff, cursor) {
    const next = structuredClone(this.state),
      hashes = new Set(),
      assets = new Set(),
      kept = new Set();
    next.removals ||= {};
    for (const source of sources) {
      const id = source.id,
        versions = [
          ...new Set([...(next.versions[id] || []).map(v => v.snapshotId), ...source.versions]),
        ];
      next.removals[id] = { cutoff, cursor, blocked: true };
      delete next.sources[id];
      delete next.versions[id];
      for (const hash of versions) if (/^[a-f0-9]{64}$/.test(hash)) hashes.add(hash);
    }
    const removed = new Set(sources.map(s => s.id));
    if (next.manifest)
      for (const key of ['sources', 'versions', 'excludedVersions'])
        if (next.manifest[key])
          next.manifest[key] = next.manifest[key].filter(
            item => !removed.has(item.sourceId || item.id)
          );
    const collect = (hash, target) => {
      const path = join(this.rawRoot, hash + '.json');
      if (!existsSync(path)) return;
      const snap = JSON.parse(readFileSync(path, 'utf8'));
      for (const item of [
        ...(snap.media || []),
        ...(snap.attachments || []),
        ...(snap.blocks || []),
      ])
        if (/^[a-f0-9]{64}\\.[a-z0-9]+$/.test(item.asset || '')) target.add(item.asset);
    };
    for (const hash of hashes) collect(hash, assets);
    if (assets.size)
      for (const entries of Object.values(next.versions))
        for (const v of entries) collect(v.snapshotId, kept);
    this.#saveState(next);
    for (const hash of hashes) {
      this.cache.delete(hash);
      this.verifiedSources.delete(hash);
      this.verifiedVersions.delete(hash);
      const path = join(this.rawRoot, hash + '.json');
      if (existsSync(path)) unlinkSync(path);
    }
    for (const asset of assets)
      if (!kept.has(asset)) {
        const path = join(this.root, 'assets', asset);
        if (existsSync(path)) unlinkSync(path);
      }
  }
  releaseSources(ids) {
    let changed = false;
    const next = structuredClone(this.state);
    for (const id of ids)
      if (next.removals?.[id]?.blocked) {
        next.removals[id].blocked = false;
        changed = true;
      }
    if (changed) this.#saveState(next);
  }
  assertCurrentManifest(manifest) {
    for (const source of manifest.sources) {
      const fence = this.state.removals?.[source.id];
      if (
        fence &&
        (fence.cursor
          ? manifest.cursor < fence.cursor
          : (Date.parse(manifest.createdAt) || 0) <= fence.cutoff)
      )
        throw new AppError('资料清单已失效，请刷新后重试', 409);
    }
  }
  resolveId(id) {
    return typeof id === 'string' ? this.state.aliases[id] || id : null;
  }
  sameSource(a, b) {
    return this.resolveId(a) === this.resolveId(b);
  }
  getSource(id) {
    const value = this.state.sources[this.resolveId(id)];
    return value ? structuredClone({ ...value, consumerAllowed: this.isActive(value.id) }) : null;
  }
  #ensureStateIndexes() {
    if (this.citationState === this.state) return;
    this.citationState = this.state;
    this.citationIndex = new Map();
    this.citationScopes = new Map();
    const manifest = this.state.manifest;
    this.activeSourceIds = new Set((manifest?.sources || []).map(source => source.id));
    this.excludedVersionKeys = new Set(
      (manifest?.excludedVersions || []).map(v => `${v.sourceId}~${v.snapshotId}`)
    );
  }
  isActive(id) {
    this.#ensureStateIndexes();
    return this.activeSourceIds.has(this.resolveId(id));
  }
  permitsCitation(evidence) {
    this.#ensureStateIndexes();
    const id = this.resolveId(evidence.sourceId);
    return (
      this.activeSourceIds.has(id) &&
      !this.excludedVersionKeys.has(`${id}~${evidence.snapshotId}`) &&
      this.canReadEvidence(evidence)
    );
  }
  #projectScope(id, snapshotId) {
    const manifest = this.state.manifest;
    const source = this.state.sources[id],
      policy = manifest?.readPolicies?.[id];
    if (!source || !policy || this.state.removals?.[id]?.blocked)
      throw new AppError('当前无法核实这条原始依据的读取范围，请刷新资料连接', 403);
    if (!(this.state.versions[id] || []).some(version => version.snapshotId === snapshotId))
      throw new AppError('原文不属于指定来源', 404);
    const raw = this.readSnapshot(snapshotId);
    if (!this.sameSource(raw.source?.id, id)) throw new AppError('历史引用来源身份不一致', 422);
    const snapshot = projectSnapshot(source, raw, policy);
    const blocks = new Set((snapshot.blocks || []).map(row => row.id));
    const assets = source.kind === 'chat' ? selectedChatAssets(snapshot, [...blocks]) : snapshot;
    const indexEntry = {
      blocks,
      files: new Set([...(assets.media || []), ...(assets.attachments || [])].map(row => row.id)),
      people: new Set((snapshot.people || []).map(person => person.openId)),
    };
    return { snapshot, indexEntry };
  }
  #rememberCitationIndex(key, indexEntry) {
    if (this.citationIndex.has(key)) this.citationIndex.delete(key);
    else if (this.citationIndex.size >= MAX_CITATION_INDEX_ENTRIES)
      this.citationIndex.delete(this.citationIndex.keys().next().value);
    this.citationIndex.set(key, indexEntry);
  }
  readableSnapshot(sourceId, snapshotId) {
    const id = this.resolveId(sourceId);
    this.#ensureStateIndexes();
    const key = id + '~' + snapshotId;
    let snapshot = this.citationScopes.get(key);
    if (!snapshot) {
      const projected = this.#projectScope(id, snapshotId);
      snapshot = projected.snapshot;
      this.#rememberCitationIndex(key, projected.indexEntry);
      if (this.citationScopes.size >= MAX_PROJECTED_SNAPSHOT_ENTRIES)
        this.citationScopes.delete(this.citationScopes.keys().next().value);
      this.citationScopes.set(key, snapshot);
    } else {
      this.citationScopes.delete(key);
      this.citationScopes.set(key, snapshot);
    }
    return snapshot;
  }
  canReadEvidence(evidence) {
    this.#ensureStateIndexes();
    const id = this.resolveId(evidence.sourceId);
    if (!evidence.snapshotId)
      return Boolean(
        this.state.manifest?.readPolicies?.[id] && !this.state.removals?.[id]?.blocked
      );
    const key = id + '~' + evidence.snapshotId;
    let scope = this.citationIndex.get(key);
    if (!scope) {
      try {
        const projected = this.#projectScope(id, evidence.snapshotId);
        scope = projected.indexEntry;
        this.#rememberCitationIndex(key, scope);
      } catch {
        return false;
      }
    } else {
      this.citationIndex.delete(key);
      this.citationIndex.set(key, scope);
    }
    return (
      [...(evidence.blockIds || []), evidence.blockId]
        .filter(Boolean)
        .every(id => scope.blocks.has(id)) &&
      [
        ...(evidence.imageIds || []),
        evidence.mediaId,
        evidence.imageId,
        evidence.attachmentId,
        evidence.assetId,
      ]
        .filter(Boolean)
        .every(id => scope.files.has(id)) &&
      (!evidence.appearanceId || scope.people.has(evidence.appearanceId))
    );
  }
  sources() {
    return (this.state.manifest?.sources || []).map(source => this.getSource(source.id));
  }
  versions(id) {
    return structuredClone(this.state.versions[this.resolveId(id)] || []);
  }
  selectedVersions(id, manifest = this.state.manifest) {
    return structuredClone(
      (manifest?.versions || []).filter(version => version.sourceId === this.resolveId(id))
    );
  }
  jobs() {
    return [];
  }
  readSnapshot(id) {
    if (!digest.test(id || '')) throw new AppError('快照编号无效');
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    const path = join(this.rawRoot, id + '.json');
    if (!existsSync(path)) throw new AppError('此原文尚未通过资料接口读取，请刷新资料连接', 409);
    const raw = readFileSync(path, 'utf8');
    if (sha(raw) !== id) throw new AppError('本体资料缓存校验失败', 500);
    const parsed = JSON.parse(raw);
    this.cache.set(id, parsed, Buffer.byteLength(raw));
    return parsed;
  }
  async refresh({
    requestId = 'consumer-' + randomUUID(),
    sourceIds,
    ranges,
    records,
    adopt = true,
    authority,
  } = {}) {
    const manifest = await this.client.request('/v1/consumer/manifest', {
      requestId,
      ...(sourceIds ? { sourceIds } : {}),
      ...(ranges ? { ranges } : {}),
      ...(records ? { records } : {}),
    });
    return this.cacheManifest(manifest, { adopt, authority });
  }
  async cacheManifest(manifest, { adopt = true, authority } = {}) {
    if (
      authority &&
      (!adopt ||
        authority.cursor !== manifest.cursor ||
        typeof authority.batch !== 'string' ||
        !Array.isArray(authority.entries))
    )
      throw new AppError('资料目录与本体清单不属于同一批次', 409);
    if (
      manifest.schemaVersion !== 1 ||
      !Array.isArray(manifest.sources) ||
      !Array.isArray(manifest.versions) ||
      !Number.isSafeInteger(manifest.cursor)
    )
      throw new AppError('资料服务未返回有效版本清单', 502);
    this.assertCurrentManifest(manifest);
    const fresh = manifest.sources.filter(s => this.state.removals?.[s.id]?.blocked);
    if (fresh.length) this.releaseSources(fresh.map(s => s.id));
    const diskStamp = id => {
      try {
        const st = statSync(join(this.rawRoot, id + '.json'));
        return { size: st.size, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    };
    const sourceMatches = (snapSourceId, targetId) =>
      snapSourceId === targetId ||
      this.sameSource(snapSourceId, targetId) ||
      (manifest.aliases || []).some(
        alias => alias.id === snapSourceId && alias.sourceId === targetId
      );
    for (const source of manifest.sources) {
      const cached = this.verifiedSources.get(source.snapshotId);
      const stamp = cached ? diskStamp(source.snapshotId) : null;
      if (cached && stamp && cached.size === stamp.size && cached.mtimeMs === stamp.mtimeMs) {
        if (!sourceMatches(cached.sourceId, source.id))
          throw new AppError('来源当前版本的原文身份不一致', 422);
        continue;
      }
      await this.prefetch(source.id, source.snapshotId, manifest.id);
      const snapshot = this.readSnapshot(source.snapshotId);
      if (!sourceMatches(snapshot.source?.id, source.id))
        throw new AppError('来源当前版本的原文身份不一致', 422);
      const nextStamp = diskStamp(source.snapshotId);
      if (nextStamp)
        this.verifiedSources.set(source.snapshotId, {
          sourceId: snapshot.source?.id,
          ...nextStamp,
        });
    }
    for (const version of manifest.versions) {
      if (
        !manifest.sources.some(source => source.id === version.sourceId) ||
        !digest.test(version.snapshotId) ||
        !Array.isArray(version.blockIds)
      )
        throw new AppError('资料版本清单与来源不匹配', 422);
      const vKey = version.sourceId + '|' + sha(canonical(version.blockIds));
      const cachedV = this.verifiedVersions.get(version.snapshotId);
      const stamp = cachedV ? diskStamp(version.snapshotId) : null;
      if (
        cachedV &&
        stamp &&
        cachedV.size === stamp.size &&
        cachedV.mtimeMs === stamp.mtimeMs &&
        cachedV.keys.has(vKey)
      )
        continue;
      await this.prefetch(version.sourceId, version.snapshotId, manifest.id);
      const snapshot = this.readSnapshot(version.snapshotId);
      if (!sourceMatches(snapshot.source?.id, version.sourceId))
        throw new AppError('原文与资料来源身份不一致', 422);
      const blockIds = new Set(snapshot.blocks.map(block => block.id));
      if (version.blockIds.some(id => !blockIds.has(id)))
        throw new AppError('资料清单包含不存在的原文位置', 422);
      const nextStamp = diskStamp(version.snapshotId);
      if (nextStamp) {
        const entry =
          cachedV && cachedV.size === nextStamp.size && cachedV.mtimeMs === nextStamp.mtimeMs
            ? cachedV
            : { ...nextStamp, keys: new Set() };
        entry.keys.add(vKey);
        this.verifiedVersions.set(version.snapshotId, entry);
      }
    }
    this.assertCurrentManifest(manifest);
    const next = structuredClone(this.state);
    adopt = adopt && (!this.state.manifest || manifest.cursor >= this.state.manifest.cursor);
    for (const source of manifest.sources)
      if (adopt || !next.sources[source.id]) next.sources[source.id] = source;
    for (const alias of manifest.aliases || []) next.aliases[alias.id] = alias.sourceId;
    for (const version of manifest.versions) {
      const versions = (next.versions[version.sourceId] ||= []);
      if (!versions.some(row => row.snapshotId === version.snapshotId))
        versions.push({ snapshotId: version.snapshotId, capturedAt: version.capturedAt });
      versions.sort((a, b) => (Date.parse(b.capturedAt) || 0) - (Date.parse(a.capturedAt) || 0));
    }
    for (const source of manifest.sources) {
      const versions = (next.versions[source.id] ||= []);
      if (!versions.some(version => version.snapshotId === source.snapshotId))
        versions.unshift({ snapshotId: source.snapshotId, capturedAt: source.capturedAt });
    }
    if (authority) {
      next.sources = Object.fromEntries(authority.entries.map(e => [e.source.id, e.source]));
      next.versions = Object.fromEntries(authority.entries.map(e => [e.source.id, e.versions]));
      next.aliases = Object.fromEntries(authority.aliases.map(e => [e.id, e.sourceId]));
      next.materialIds = Object.fromEntries(
        authority.entries.map(e => [e.source.id, e.materialId])
      );
      next.catalogBatch = authority.batch;
    }
    if (adopt) {
      next.manifest =
        this.state.manifest &&
        canonical(manifestCore(manifest)) === canonical(manifestCore(this.state.manifest))
          ? this.state.manifest
          : manifest;
    }
    this.#saveState(next);
    return structuredClone(manifest);
  }
  async prefetch(sourceId, snapshotId, manifestId = null) {
    if (!digest.test(snapshotId || '')) throw new AppError('快照编号无效');
    if (existsSync(join(this.rawRoot, snapshotId + '.json'))) {
      this.readSnapshot(snapshotId);
      return;
    }
    let raw;
    if (manifestId) {
      const result = await this.client.request(
        '/v1/consumer/snapshot?' + new URLSearchParams({ manifestId, sourceId, snapshotId })
      );
      raw = result.raw;
    } else throw new AppError('首次读取原文须提供冻结的资料清单', 403);
    if (typeof raw !== 'string' || sha(raw) !== snapshotId)
      throw new AppError('资料服务返回的原文字节校验失败', 422);
    if (this.state.removals?.[this.resolveId(sourceId)]?.blocked)
      throw new AppError('来源已删除', 404);
    JSON.parse(raw);
    atomic(join(this.rawRoot, snapshotId + '.json'), raw);
  }
  async changes(after = this.state.manifest?.cursor || 0) {
    return this.client.request('/v1/changes?' + new URLSearchParams({ after, limit: 100 }));
  }
  async prefetchCitation(sourceId, snapshotId) {
    if (!digest.test(snapshotId || '')) throw new AppError('快照编号无效');
    if (this.state.removals?.[this.resolveId(sourceId)]?.blocked)
      throw new AppError('来源已删除', 404);
    if (
      existsSync(join(this.rawRoot, snapshotId + '.json')) &&
      this.versions(sourceId).some(v => v.snapshotId === snapshotId)
    ) {
      this.readSnapshot(snapshotId);
      return;
    }
    const value = await this.client.request(
      '/v1/consumer/citation?' + new URLSearchParams({ sourceId, snapshotId })
    );
    if (
      value.snapshotId !== snapshotId ||
      value.sourceId !== value.source?.id ||
      typeof value.raw !== 'string' ||
      sha(value.raw) !== snapshotId
    )
      throw new AppError('历史引用原文字节校验失败', 422);
    const snapshot = JSON.parse(value.raw);
    if (
      snapshot.source?.id !== value.sourceId &&
      snapshot.source?.id !== sourceId &&
      !this.sameSource(snapshot.source?.id, value.sourceId)
    )
      throw new AppError('历史引用来源身份不一致', 422);
    if (this.state.removals?.[this.resolveId(sourceId)]?.blocked)
      throw new AppError('来源已删除', 404);
    const rawPath = join(this.rawRoot, snapshotId + '.json');
    if (!existsSync(rawPath)) atomic(rawPath, value.raw);
    this.cache.set(snapshotId, snapshot, Buffer.byteLength(value.raw));
    const next = structuredClone(this.state);
    if (!next.sources[value.sourceId]) next.sources[value.sourceId] = value.source;
    next.aliases[sourceId] = value.sourceId;
    const versions = (next.versions[value.sourceId] ||= []);
    if (!versions.some(version => version.snapshotId === snapshotId))
      versions.push({ snapshotId, capturedAt: snapshot.source?.capturedAt || null });
    this.#saveState(next);
  }
  async asset(sourceId, snapshotId, asset) {
    if (!/^[a-f0-9]{64}\.[a-z0-9]+$/.test(asset || '')) throw new AppError('附件编号无效');
    const snapshot = this.readableSnapshot(sourceId, snapshotId);
    const media = [...(snapshot.media || []), ...(snapshot.attachments || [])].find(
      item =>
        item.asset === asset && this.canReadEvidence({ sourceId, snapshotId, mediaId: item.id })
    );
    if (!media) throw new AppError('附件不属于指定资料版本', 404);
    const root = join(this.root, 'assets'),
      path = join(root, asset);
    if (existsSync(path)) {
      const bytes = readFileSync(path);
      if (sha(bytes) !== asset.slice(0, 64)) throw new AppError('本体附件缓存校验失败', 500);
      return { bytes, mime: media.mime || 'application/octet-stream' };
    }
    const result = await this.client.file(
      '/v1/material/asset?' + new URLSearchParams({ id: sourceId, snapshotId, asset })
    );
    if (sha(result.bytes) !== asset.slice(0, 64)) throw new AppError('资料附件字节校验失败', 422);
    if (!this.canReadEvidence({ sourceId, snapshotId, mediaId: media.id }))
      throw new AppError('附件已移出当前可读取范围', 403);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    atomic(path, result.bytes);
    return result;
  }
  saveSource() {
    throw new AppError('本体不能写入共享原文，请通过资料服务采集', 403);
  }
  close() {}
}
