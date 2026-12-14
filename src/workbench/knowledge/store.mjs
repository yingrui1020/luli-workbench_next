import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
  openSync,
  closeSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DataStore } from '../../materials/store/data-store.mjs';
import { sha, canonical, AppError, isLarkHost } from '../../shared/storage-utils.mjs';
export { sha, canonical, AppError } from '../../shared/storage-utils.mjs';

const iso = () => new Date().toISOString();
export const recordId = () => randomUUID();
const validId = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v);
const kinds = new Set(['ontology', 'person', 'role', 'assignment', 'concept', 'relation']);
function atomic(path, value, mode = 0o600) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, value, { mode, flag: 'wx' });
    renameSync(temp, path);
  } catch (error) {
    if (error.code !== 'EEXIST' && existsSync(temp)) unlinkSync(temp);
    throw error;
  }
}
function matchesGitBlob(bytes, id) {
  const hash = createHash(id.length === 64 ? 'sha256' : 'sha1');
  return hash.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === id;
}
function markdown(record) {
  const { body = '', statements, ...meta } = record;
  return `---\n${Object.entries(meta)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(
      '\n'
    )}\n---\n\n${body}${statements?.length ? `\n\n<!-- luli:statements:v1 -->\n\`\`\`json\n${JSON.stringify(statements, null, 2)}\n\`\`\`\n<!-- /luli:statements -->` : ''}\n`;
}
function parseMarkdown(value) {
  const match = value.match(/^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/);
  if (!match) throw Error('invalid knowledge record');
  const statementSection = match[2].match(
    /\n\n<!-- luli:statements:v1 -->\n```json\n([\s\S]*)\n```\n<!-- \/luli:statements -->\n?$/
  );
  return {
    ...Object.fromEntries(
      match[1].split('\n').map(l => {
        const n = l.indexOf(':');
        return [l.slice(0, n), JSON.parse(l.slice(n + 1))];
      })
    ),
    body: (statementSection ? match[2].slice(0, statementSection.index) : match[2]).replace(
      /\n$/,
      ''
    ),
    ...(statementSection ? { statements: JSON.parse(statementSection[1]) } : {}),
  };
}

export function retainStatements(
  existing,
  record,
  { actor = 'user', runId = null, reason = '' } = {}
) {
  if (record.kind === 'ontology') return record;
  const previous =
    existing?.statements ||
    (existing?.body || existing?.scope
      ? [
          {
            id: `st-${sha(canonical([existing.id, existing.body, existing.scope])).slice(0, 24)}`,
            text: existing.body || existing.scope,
            evidence: existing.evidence || [],
            scope: existing.scope || '',
            state: 'adopted',
            adoptedBy: existing.adoptedBy || 'user',
            createdAt: existing.updatedAt || null,
          },
        ]
      : []);
  const changedBody =
    existing && (record.body !== existing.body || record.scope !== existing.scope);
  const supplied =
    record.statements &&
    !(changedBody && canonical(record.statements) === canonical(existing.statements || []));
  const incoming = supplied
    ? record.statements.filter(s => s.state !== 'superseded' && s.state !== 'withdrawn')
    : record.body || record.scope
      ? [
          {
            text: record.body || record.scope,
            evidence: record.evidence || [],
            scope: record.scope || '',
          },
        ]
      : [];
  const active = incoming.map(s => {
    const old = previous.find(
      p =>
        !['withdrawn', 'superseded'].includes(p.state) &&
        p.text === s.text &&
        canonical(p.scope || '') === canonical(s.scope || '')
    );
    const evidence = [
      ...new Map(
        [...(old?.evidence || []), ...(s.evidence || [])].map(e => [canonical(e), e])
      ).values(),
    ];
    return {
      ...s,
      evidence,
      id:
        old?.id ||
        s.id ||
        `st-${sha(canonical([record.id, s.text, s.scope || '', evidence])).slice(0, 24)}`,
      state: s.state === 'contested' ? 'contested' : 'adopted',
      adoptedBy: old?.adoptedBy || actor,
      runId: old?.runId || runId,
      createdAt: old?.createdAt || s.createdAt || iso(),
    };
  });
  const history = previous
    .filter(old => !active.some(next => next.id === old.id))
    .map(s =>
      ['withdrawn', 'superseded'].includes(s.state)
        ? s
        : { ...s, state: 'superseded', supersededAt: iso(), reason: reason || '内容已修订' }
    );
  return { ...record, statements: [...history, ...active] };
}

export class Store {
  constructor(
    root,
    {
      exclusive = true,
      dataRoot = join(root, 'materials'),
      dataReadOnly = false,
      dataAccessor = null,
    } = {}
  ) {
    this.root = resolve(root);
    this.lock = join(root, 'runtime', 'writer.lock');
    this.lockFd = null;
    for (const part of ['knowledge', 'runtime', 'derived'])
      mkdirSync(join(root, part), { recursive: true, mode: 0o700 });
    if (exclusive) {
      try {
        this.lockFd = openSync(this.lock, 'wx', 0o600);
        writeFileSync(this.lockFd, String(process.pid));
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const pid = Number(readFileSync(this.lock, 'utf8'));
        let dead = false;
        try {
          process.kill(pid, 0);
        } catch (err) {
          if (err.code === 'ESRCH') dead = true;
        }
        if (!dead) throw Error('本体存储已有写入进程');
        unlinkSync(this.lock);
        this.lockFd = openSync(this.lock, 'wx', 0o600);
        writeFileSync(this.lockFd, String(process.pid));
      }
    }
    this.repo = join(root, 'knowledge', 'repository.git');
    if (!existsSync(this.repo)) execFileSync('git', ['init', '--bare', '--quiet', this.repo]);
    this.db = new DatabaseSync(join(root, 'runtime', 'runtime.sqlite'));
    this.db
      .exec(`PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=268435456; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS publication(singleton INTEGER PRIMARY KEY CHECK(singleton=1),generation INTEGER,commit_id TEXT,index_id TEXT,created_at TEXT);
      CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,ontology TEXT,payload TEXT,state TEXT,updated_at TEXT);
      CREATE INDEX IF NOT EXISTS proposal_run_lookup ON proposals(json_extract(payload,'$.runId'));
      CREATE INDEX IF NOT EXISTS proposal_queue_lookup ON proposals(ontology,state);
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,request_hash TEXT,result TEXT,created_at TEXT);
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,generation INTEGER,action TEXT,record_id TEXT,created_at TEXT);
      CREATE TABLE IF NOT EXISTS agent_events(id TEXT PRIMARY KEY,ontology TEXT NOT NULL,type TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_links(ontology TEXT NOT NULL,source_id TEXT NOT NULL,archive_only INTEGER NOT NULL DEFAULT 0,seen_snapshot TEXT,PRIMARY KEY(ontology,source_id));
      CREATE TABLE IF NOT EXISTS store_migrations(id TEXT PRIMARY KEY);
    `);
    this.data = dataAccessor || new DataStore(dataRoot, { readOnly: dataReadOnly });
    this.rawRoot = this.data.rawRoot;
    if (!dataAccessor && !dataReadOnly) this.data.importLegacy(root);
    if (!this.db.prepare("SELECT 1 FROM store_migrations WHERE id='shared-sources-v1'").get()) {
      const legacySources = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='sources'")
        .get()
        ? this.db.prepare('SELECT ontology,payload FROM sources').all()
        : [];
      for (const row of legacySources) {
        const source = JSON.parse(row.payload);
        if (!this.data.getSource(source.id)) throw Error('资料服务尚未完成历史迁移');
        this.db
          .prepare('INSERT OR IGNORE INTO source_links VALUES(?,?,?,?)')
          .run(
            row.ontology,
            this.data.resolveId(source.id),
            source.archiveOnly ? 1 : 0,
            source.snapshotId || null
          );
      }
      this.db.prepare("INSERT INTO store_migrations VALUES('shared-sources-v1')").run();
    }
    this.currentDir = join(this.root, 'knowledge', 'current');
    this.mirrorNeedsRepair = true;
    try {
      this.snapshot = this.loadPublished();
      if (exclusive) this.repairCurrentMirror();
    } catch (error) {
      this.close();
      throw error;
    }
    for (const row of this.db
      .prepare("SELECT id,payload FROM proposals WHERE state='pending'")
      .all()) {
      const p = JSON.parse(row.payload);
      if (p.baseRecordHash !== undefined) continue;
      const current = this.snapshot.records.find(r => r.id === (p.targetId || p.record?.id));
      p.baseRecordHash = current ? sha(canonical(current)) : null;
      this.db.prepare('UPDATE proposals SET payload=? WHERE id=?').run(JSON.stringify(p), row.id);
    }
  }
  git(args, input, env = {}) {
    const batch = args[0] === 'cat-file' && args[1] === '--batch';
    const result = execFileSync(
      'git',
      ['--git-dir', this.repo, '--work-tree', join(this.root, 'runtime'), ...args],
      {
        input,
        encoding: batch ? null : 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          ...env,
          GIT_AUTHOR_NAME: '陆离本体',
          GIT_AUTHOR_EMAIL: 'local@luli.invalid',
          GIT_COMMITTER_NAME: '陆离本体',
          GIT_COMMITTER_EMAIL: 'local@luli.invalid',
        },
      }
    );
    return batch || args[0] === 'show' ? result : result.trim();
  }
  publication() {
    return (
      this.db
        .prepare(
          'SELECT generation,commit_id AS commitId,index_id AS indexId,created_at AS createdAt FROM publication'
        )
        .get() || { generation: 0, commitId: null, indexId: null }
    );
  }
  loadPublished() {
    const pub = this.publication();
    if (!pub.commitId) return { records: [] };
    const path = join(this.root, 'derived', `${pub.indexId}.json`);
    if (existsSync(path)) {
      try {
        const data = JSON.parse(readFileSync(path, 'utf8'));
        if (data.commitId === pub.commitId && sha(canonical(data)) === pub.indexId) return data;
      } catch {
        /* Rebuild only from the published immutable commit. */
      }
    }
    const names = this.git(['ls-tree', '--name-only', pub.commitId]).split('\n').filter(Boolean);
    const records = names
      .map(name => parseMarkdown(this.git(['show', `${pub.commitId}:${name}`])))
      .sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const data = { commitId: pub.commitId, records };
    if (sha(canonical(data)) !== pub.indexId) throw Error('发布索引校验失败');
    atomic(path, JSON.stringify(data));
    if (this.lockFd !== null) this.pruneDerivedSnapshots(5, [pub.indexId]);
    return data;
  }
  pruneDerivedSnapshots(keep = 5, protectedIds = []) {
    const derivedDir = join(this.root, 'derived');
    if (!existsSync(derivedDir)) return;
    const pinned = new Set([this.publication().indexId, ...protectedIds].filter(Boolean));
    const entries = [];
    for (const entry of readdirSync(derivedDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = join(derivedDir, entry.name);
      if (/\.json\.[0-9a-f-]{36}\.tmp$/.test(entry.name)) {
        try {
          unlinkSync(fullPath);
        } catch {}
        continue;
      }
      if (!entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      try {
        const stat = statSync(fullPath, { bigint: true });
        entries.push({ id, fullPath, mtimeNs: stat.mtimeNs, pinned: pinned.has(id) });
      } catch {}
    }
    entries.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (b.mtimeNs !== a.mtimeNs) return b.mtimeNs > a.mtimeNs ? 1 : -1;
      return a.id.localeCompare(b.id, 'en');
    });
    const limit = Math.max(keep, pinned.size);
    for (const item of entries.slice(limit)) {
      try {
        unlinkSync(item.fullPath);
      } catch {}
    }
  }
  repairCurrentMirror() {
    mkdirSync(this.currentDir, { recursive: true, mode: 0o700 });
    const remaining = new Map(
      readdirSync(this.currentDir, { withFileTypes: true }).map(entry => [entry.name, entry])
    );
    const { commitId, records } = this.snapshot;
    const byName = new Map(records.map(record => [record.id + '.md', record]));
    const tree = commitId ? this.git(['ls-tree', commitId]) : '';
    for (const line of tree.split('\n').filter(Boolean)) {
      const [, , blob, name] = line.split(/\s+/);
      const target = join(this.currentDir, name);
      const entry = remaining.get(name);
      remaining.delete(name);
      if (entry?.isFile() && matchesGitBlob(readFileSync(target), blob)) continue;
      // Most records can be restored from the loaded index without a Git process per file.
      // For older Markdown formats, the published blob supplies the original bytes.
      const record = byName.get(name);
      const indexed = record && Buffer.from(markdown(record));
      const content =
        indexed && matchesGitBlob(indexed, blob)
          ? indexed
          : this.git(['show', commitId + ':' + name]);
      atomic(target, content, 0o400);
    }
    for (const [name, entry] of remaining) {
      const obsolete = name.endsWith('.md') && validId(name.slice(0, -3));
      const interrupted = /^[\w-]+\.md\.[\da-f-]{36}\.tmp$/.test(name);
      if (!entry.isDirectory() && (obsolete || interrupted))
        unlinkSync(join(this.currentDir, name));
    }
    this.mirrorNeedsRepair = false;
  }
  validate(record, records) {
    if (!validId(record.id) || !kinds.has(record.kind)) throw new AppError('记录类型或编号无效');
    if (typeof record.name !== 'string' || !record.name.trim() || record.name.length > 200)
      throw new AppError('名称需要 1–200 个字');
    if (typeof record.body !== 'string' || record.body.length > 30000)
      throw new AppError('正文过长');
    const find = (id, kind) => records.find(r => r.id === id && r.kind === kind);
    if (record.kind === 'ontology') {
      if (
        records.some(
          r => r.id !== record.id && r.kind === 'ontology' && r.name.trim() === record.name.trim()
        )
      )
        throw new AppError('已有同名本体');
    } else if (record.kind === 'person') {
      if (record.openId && !/^ou_[a-zA-Z0-9]+$/.test(record.openId))
        throw new AppError('飞书身份应为 ou_ 开头的用户 ID');
      if (
        record.openId &&
        records.some(r => r.id !== record.id && r.kind === 'person' && r.openId === record.openId)
      )
        throw new AppError('该飞书身份已存在，请维护已有人员');
      if (
        !Array.isArray(record.ontologyIds) ||
        !record.ontologyIds.length ||
        record.ontologyIds.some(id => !find(id, 'ontology'))
      )
        throw new AppError('人员需要关联有效本体');
      if (
        records.some(
          r =>
            r.kind === 'assignment' &&
            r.personId === record.id &&
            !record.ontologyIds.includes(r.ontologyId)
        )
      )
        throw new AppError('该人员仍有任职记录，不能移除对应本体');
      if (!Array.isArray(record.aliases)) throw new AppError('别名格式无效');
    } else {
      if (!find(record.ontologyId, 'ontology')) throw new AppError('本体不存在');
      if (record.kind === 'assignment') {
        const role = find(record.roleId, 'role'),
          person = find(record.personId, 'person');
        if (
          !role ||
          role.ontologyId !== record.ontologyId ||
          !person ||
          !person.ontologyIds.includes(record.ontologyId)
        )
          throw new AppError('人员和角色必须关联当前本体');
        if (!record.scope?.trim()) throw new AppError('请填写职责适用的业务范围');
        for (const field of ['validFrom', 'validTo'])
          if (record[field] && !/^\d{4}-\d{2}-\d{2}$/.test(record[field]))
            throw new AppError('日期格式无效');
        if (record.validFrom && record.validTo && record.validTo < record.validFrom)
          throw new AppError('结束日期不能早于开始日期');
      }
      if (
        record.kind === 'relation' &&
        (!records.some(r => r.id === record.fromId && r.ontologyId === record.ontologyId) ||
          !records.some(r => r.id === record.toId && r.ontologyId === record.ontologyId))
      )
        throw new AppError('关系两端的对象必须属于同一本体');
    }
    if (!Array.isArray(record.evidence || [])) throw new AppError('来源格式无效');
    if (
      record.statements &&
      (!Array.isArray(record.statements) ||
        record.statements.some(
          s =>
            typeof s.text !== 'string' ||
            !s.text.trim() ||
            !['adopted', 'contested', 'superseded', 'withdrawn'].includes(s.state)
        ))
    )
      throw new AppError('知识陈述格式无效');
    for (const evidence of [
      ...(record.evidence || []),
      ...(record.statements || []).flatMap(s => s.evidence || []),
    ]) {
      const source = this.getSource(evidence.sourceId);
      if (!source) throw new AppError('来源不存在');
      const oid =
        record.ontologyId || record.ontologyIds?.find(id => this.hasSource(id, source.id));
      if (!oid || !this.hasSource(oid, source.id)) throw new AppError('来源与本体不一致');
      if (!/^[a-f0-9]{64}$/.test(evidence.snapshotId || '')) throw new AppError('来源缺少快照');
      const captured = this.readSnapshot(evidence.snapshotId);
      if (
        !this.snapshotBelongsTo(captured, source) ||
        !captured.blocks.some(b => b.id === evidence.blockId)
      )
        throw new AppError('原文位置不存在');
    }
  }
  publish(
    records,
    {
      action = 'save',
      recordId = '',
      proposalId = null,
      proposalState = null,
      op = null,
      failure = null,
      actor = 'user',
      runId = null,
      changedIds = [],
      effects = null,
      resultData = {},
    } = {}
  ) {
    if (
      this.sourceRemovalBusy &&
      !['delete-material-sources', 'restore-material-sources'].includes(action)
    )
      throw new AppError('正在同步来源删除，请稍后重试', 409);
    if (this.mirrorNeedsRepair) this.repairCurrentMirror();
    records = [...records].sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const previous = this.publication();
    const indexFile = join(this.root, 'runtime', `git-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      this.git(
        previous.commitId ? ['read-tree', previous.commitId] : ['read-tree', '--empty'],
        undefined,
        env
      );
      const oldRecords = new Map(this.snapshot.records.map(r => [r.id, markdown(r)]));
      const changedFiles = [];
      const removedIds = [];
      const indexEntries = [];
      for (const record of records) {
        const content = markdown(record);
        if (oldRecords.get(record.id) === content) continue;
        const blob = this.git(['hash-object', '-w', '--stdin'], content);
        indexEntries.push(`100644 blob ${blob}\t${record.id}.md`);
        changedFiles.push([record.id, content]);
      }
      const nextIds = new Set(records.map(r => r.id));
      for (const id of oldRecords.keys()) {
        if (!nextIds.has(id)) {
          indexEntries.push(`0 0000000000000000000000000000000000000000\t${id}.md`);
          removedIds.push(id);
        }
      }
      if (indexEntries.length) {
        this.git(['update-index', '--index-info'], indexEntries.join('\n') + '\n', env);
      }
      const tree = this.git(['write-tree'], undefined, env);
      const commit = this.git([
        'commit-tree',
        tree,
        ...(previous.commitId ? ['-p', previous.commitId] : []),
        '-m',
        `${action}: ${recordId || 'ontology'}`,
      ]);
      this.git(['update-ref', `refs/versions/${commit}`, commit]);
      const snapshot = { commitId: commit, records };
      const indexId = sha(canonical(snapshot));
      atomic(join(this.root, 'derived', `${indexId}.json`), JSON.stringify(snapshot));
      if (failure === 'before-pointer') throw Error('injected publication failure');
      const result = {
        generation: previous.generation + 1,
        commitId: commit,
        indexId,
        recordId,
        ...resultData,
      };
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (this.publication().generation !== previous.generation)
          throw new AppError('内容已更新，请刷新后重试', 409);
        this.db
          .prepare('INSERT OR REPLACE INTO publication VALUES(1,?,?,?,?)')
          .run(result.generation, commit, indexId, iso());
        for (const id of changedIds.length ? changedIds : [recordId])
          this.db
            .prepare('INSERT INTO audit(generation,action,record_id,created_at) VALUES(?,?,?,?)')
            .run(result.generation, action, id, iso());
        if (proposalId)
          this.db
            .prepare('UPDATE proposals SET state=?, updated_at=? WHERE id=?')
            .run(proposalState, iso(), proposalId);
        if (this.publicationPolicy) {
          const changedClaims = (changedIds.length ? changedIds : [recordId])
            .map(
              id => records.find(r => r.id === id) || this.snapshot.records.find(r => r.id === id)
            )
            .filter(r => r?.kind === 'claim');
          for (const ontologyId of new Set(changedClaims.map(r => r.ontologyId)))
            this.db
              .prepare(
                'UPDATE reviewed_publication SET dirty=? WHERE ontology=? AND coalesce(overview_enabled,enabled)=1 AND epoch=?'
              )
              .run(
                result.generation,
                ontologyId,
                records.find(r => r.id === ontologyId)?.epoch || 0
              );
        }
        if (effects) effects(result);
        if (op)
          this.db
            .prepare('INSERT INTO operations VALUES(?,?,?,?)')
            .run(op.id, op.hash, JSON.stringify(result), iso());
        const ids = changedIds.length ? changedIds : [recordId];
        const ontologyIds = new Set(
          ids.flatMap(id => {
            const r = records.find(r => r.id === id);
            return r?.kind === 'ontology'
              ? [r.id]
              : r?.ontologyId
                ? [r.ontologyId]
                : r?.ontologyIds || [];
          })
        );
        for (const ontologyId of action === 'link-material-record' ? [] : ontologyIds)
          this.db
            .prepare(
              'INSERT OR IGNORE INTO agent_events(id,ontology,type,payload,created_at) VALUES(?,?,?,?,?)'
            )
            .run(
              `knowledge-${result.generation}-${ontologyId}`,
              ontologyId,
              'knowledge',
              JSON.stringify({ actor, runId, recordIds: ids, generation: result.generation }),
              iso()
            );
        // A successful receipt must include the readable mirror. On a crash the next
        // writer reconciles any partial file changes with the committed publication.
        this.mirrorNeedsRepair = true;
        for (const [id, content] of changedFiles) {
          atomic(join(this.currentDir, id + '.md'), content, 0o400);
        }
        for (const id of removedIds) {
          const target = join(this.currentDir, id + '.md');
          if (existsSync(target)) unlinkSync(target);
        }
        this.db.exec('COMMIT');
      } catch (e) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        if (this.mirrorNeedsRepair) this.repairCurrentMirror();
        throw e;
      }
      this.snapshot = snapshot;
      this.mirrorNeedsRepair = false;
      this.pruneDerivedSnapshots(5, [indexId]);
      return result;
    } finally {
      if (existsSync(indexFile)) unlinkSync(indexFile);
    }
  }
  mutate(input) {
    if (!validId(input.operationId)) throw new AppError('请求缺少操作编号');
    const requestHash = sha(JSON.stringify(input));
    const prior = this.db.prepare('SELECT * FROM operations WHERE id=?').get(input.operationId);
    if (prior) {
      if (prior.request_hash !== requestHash) throw new AppError('操作编号已用于不同内容', 409);
      return JSON.parse(prior.result);
    }
    if (input.expectedGeneration !== this.publication().generation)
      throw new AppError('内容已更新，请刷新后重试', 409);
    const records = structuredClone(this.snapshot.records);
    let action = input.action,
      recordId = '';
    let opts = {};
    if (action === 'upsert') {
      let r = structuredClone(input.record);
      if (!r || typeof r !== 'object') throw new AppError('缺少记录');
      const existing = records.find(x => x.id === r.id);
      if (existing && existing.kind !== r.kind) throw new AppError('不能更改记录类型');
      if (existing && existing.ontologyId !== r.ontologyId)
        throw new AppError('不能更改记录所属本体');
      r = retainStatements(
        existing,
        {
          ...existing,
          ...r,
          name: r.name?.trim(),
          updatedAt: iso(),
          adoptedBy: input.actor === 'agent' ? 'agent' : 'user',
        },
        { actor: input.actor, runId: input.runId, reason: input.reason }
      );
      // Updates retain original evidence unless an explicit replacement is supplied.
      r.body ??= '';
      r.evidence ??= [];
      this.validate(r, records);
      const index = records.findIndex(x => x.id === r.id);
      if (index < 0) records.push(r);
      else records[index] = r;
      recordId = r.id;
    } else if (action === 'batch') {
      if (!Array.isArray(input.records) || !input.records.length || input.records.length > 100)
        throw new AppError('一次知识更新应包含 1–100 个对象');
      if (new Set(input.records.map(r => r.id)).size !== input.records.length)
        throw new AppError('同一批次不能重复修改对象');
      for (const value of input.records) {
        const existing = records.find(r => r.id === value.id);
        if (existing && (existing.kind !== value.kind || existing.ontologyId !== value.ontologyId))
          throw new AppError('不能更改对象类型或所属本体');
        if (
          input.baseHashes &&
          Object.hasOwn(input.baseHashes, value.id) &&
          (existing ? sha(canonical(existing)) : null) !== input.baseHashes[value.id]
        )
          throw new AppError('对象在分析后已更新，请重新核对', 409);
        const r = retainStatements(
          existing,
          {
            ...existing,
            ...value,
            body: value.body ?? existing?.body ?? '',
            evidence: value.evidence ?? existing?.evidence ?? [],
            updatedAt: iso(),
            adoptedBy: input.actor === 'agent' ? 'agent' : 'user',
          },
          { actor: input.actor, runId: input.runId, reason: input.reason }
        );
        const index = records.findIndex(x => x.id === r.id);
        if (index < 0) records.push(r);
        else records[index] = r;
      }
      for (const value of input.records)
        this.validate(
          records.find(r => r.id === value.id),
          records
        );
      recordId = input.records[0].id;
      opts.changedIds = input.records.map(r => r.id);
    } else if (action === 'review') {
      const proposal = this.db
        .prepare("SELECT * FROM proposals WHERE id=? AND state='pending'")
        .get(input.proposalId);
      if (!proposal) throw new AppError('这项内容已处理', 409);
      const payload = JSON.parse(proposal.payload);
      recordId = payload.targetId || payload.record?.id || proposal.id;
      if (!['accepted', 'dismissed'].includes(input.decision)) throw new AppError('处理方式无效');
      if (input.decision === 'accepted') {
        if (payload.records) {
          for (const value of payload.records) {
            const current = records.find(r => r.id === value.id);
            if (current && (current.kind !== value.kind || current.ontologyId !== value.ontologyId))
              throw new AppError('不能更改对象类型或所属本体');
            if ((current ? sha(canonical(current)) : null) !== payload.baseHashes[value.id])
              throw new AppError('相关对象已修改，请重新分析后再采纳', 409);
            if (
              value.kind === 'person'
                ? !value.ontologyIds?.includes(proposal.ontology)
                : value.ontologyId !== proposal.ontology
            )
              throw new AppError('本体不一致');
            const next = retainStatements(
              current,
              { ...value, updatedAt: iso(), adoptedBy: 'user' },
              { reason: payload.reason }
            );
            const ix = records.findIndex(r => r.id === next.id);
            if (ix < 0) records.push(next);
            else records[ix] = next;
          }
          for (const value of payload.records)
            this.validate(
              records.find(r => r.id === value.id),
              records
            );
          opts.changedIds = payload.records.map(r => r.id);
          recordId = payload.records[0].id;
        } else {
          let r = input.record || payload.record;
          if (!r) throw new AppError('请先填写修改内容');
          if (
            r.kind === 'person'
              ? !r.ontologyIds?.includes(proposal.ontology)
              : r.ontologyId !== proposal.ontology
          )
            throw new AppError('本体不一致');
          if (payload.record && r.id !== payload.record.id)
            throw new AppError('不能替换建议对应的对象');
          const current = records.find(x => x.id === r.id),
            currentHash = current ? sha(canonical(current)) : null;
          if (current && (current.kind !== r.kind || current.ontologyId !== r.ontologyId))
            throw new AppError('不能更改对象类型或所属本体');
          if (
            currentHash !== payload.baseRecordHash &&
            (!input.record || input.baseRecordHash !== currentHash)
          )
            throw new AppError('内容已在建议形成后修改，请对照最新内容后再收录', 409);
          r = retainStatements(
            current,
            { ...r, updatedAt: iso(), adoptedBy: input.actor === 'agent' ? 'agent' : 'user' },
            { actor: input.actor, runId: input.runId, reason: payload.reason }
          );
          this.validate(r, records);
          const ix = records.findIndex(x => x.id === r.id);
          if (ix < 0) records.push(r);
          else records[ix] = r;
        }
      }
      opts = { ...opts, proposalId: proposal.id, proposalState: input.decision };
    } else if (action === 'withdrawStatement') {
      const current = records.find(r => r.id === input.recordId);
      if (!current?.statements?.some(s => s.id === input.statementId))
        throw new AppError('知识陈述不存在', 404);
      const statements = current.statements.map(s =>
        s.id === input.statementId
          ? {
              ...s,
              state: 'withdrawn',
              withdrawnAt: iso(),
              adoptedBy: 'user',
              reason: input.reason || '人工撤回',
            }
          : s
      );
      const active = statements.filter(s => ['adopted', 'contested'].includes(s.state));
      const r = {
        ...current,
        statements,
        body: active.map(s => s.text).join('\n\n'),
        status: active.length ? 'adopted' : 'withdrawn',
        updatedAt: iso(),
        adoptedBy: 'user',
      };
      this.validate(r, records);
      records[records.findIndex(v => v.id === r.id)] = r;
      recordId = r.id;
    } else if (action === 'restore') {
      const current = records.find(r => r.id === input.recordId);
      if (!current) throw new AppError('对象不存在', 404);
      const old = this.version(input.recordId, input.commitId);
      if (!old) throw new AppError('该版本中不存在这个对象');
      if (current.kind !== old.kind || current.ontologyId !== old.ontologyId)
        throw new AppError('对象归属已改变，无法直接恢复');
      const restored = retainStatements(
        current,
        { ...old, updatedAt: iso(), adoptedBy: 'user' },
        { reason: '恢复历史版本' }
      );
      this.validate(restored, records);
      records[records.findIndex(r => r.id === current.id)] = restored;
      recordId = current.id;
    } else throw new AppError('未知操作');
    return this.publish(records, {
      action,
      recordId,
      ...opts,
      actor: input.actor || 'user',
      runId: input.runId || null,
      op: { id: input.operationId, hash: requestHash },
    });
  }
  addProposal(payload) {
    if (
      !validId(payload.id) ||
      !this.snapshot.records.some(r => r.id === payload.ontologyId && r.kind === 'ontology')
    )
      throw new AppError('待确认内容缺少本体');
    if (!payload.title || !payload.reason) throw new AppError('请填写建议和理由');
    if (payload.records) {
      if (!payload.records.length || payload.records.length > 100)
        throw new AppError('待确认对象数量无效');
      const combined = this.snapshot.records
        .filter(r => !payload.records.some(v => v.id === r.id))
        .concat(payload.records);
      for (const r of payload.records) this.validate(r, combined);
      payload = {
        ...payload,
        baseHashes: Object.fromEntries(
          payload.records.map(r => {
            const current = this.snapshot.records.find(v => v.id === r.id);
            return [r.id, current ? sha(canonical(current)) : null];
          })
        ),
      };
    } else if (payload.record) this.validate(payload.record, this.snapshot.records);
    const current = this.snapshot.records.find(
      r => r.id === (payload.targetId || payload.record?.id)
    );
    payload = { ...payload, baseRecordHash: current ? sha(canonical(current)) : null };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT INTO proposals VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
        .run(payload.id, payload.ontologyId, JSON.stringify(payload), 'pending', iso());
      for (const id of payload.replaces || [])
        this.db
          .prepare(
            "UPDATE proposals SET state='superseded',updated_at=? WHERE id=? AND ontology=? AND state='pending'"
          )
          .run(iso(), id, payload.ontologyId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { id: payload.id };
  }
  saveSource(source, normalized = null, { originRunId = null, archiveReceipt = null } = {}) {
    const saved = this.data.saveSource(source, normalized, { archiveReceipt });
    if (source.ontologyId)
      this.linkSource(source.ontologyId, saved.id, {
        archiveOnly: source.archiveOnly,
        originRunId,
      });
    this.observeSources({ originRunId });
    return this.getSource(saved.id, source.ontologyId);
  }
  linkSource(ontology, id, { archiveOnly = false, originRunId = null } = {}) {
    if (!this.snapshot.records.some(r => r.kind === 'ontology' && r.id === ontology))
      throw new AppError('本体不存在');
    const source = this.data.getSource(id);
    if (!source) throw new AppError('来源不存在', 404);
    this.db
      .prepare(
        'INSERT INTO source_links VALUES(?,?,?,NULL) ON CONFLICT(ontology,source_id) DO NOTHING'
      )
      .run(ontology, source.id, archiveOnly ? 1 : 0);
    this.observeSources({ originRunId });
    return this.getSource(source.id, ontology);
  }
  hasSource(ontology, id) {
    return !!this.db
      .prepare('SELECT 1 FROM source_links WHERE ontology=? AND source_id=?')
      .get(ontology, this.data.resolveId(id));
  }
  getSource(id, ontology = null) {
    const source = this.data.getSource(id);
    if (!source) return null;
    const links = this.db
        .prepare('SELECT ontology,archive_only FROM source_links WHERE source_id=?')
        .all(source.id),
      ontologyIds = links.map(link => link.ontology);
    const link =
      links.find(link => link.ontology === ontology) || (links.length === 1 ? links[0] : null);
    return {
      ...source,
      ontologyIds,
      ...(link ? { ontologyId: link.ontology, archiveOnly: !!link.archive_only } : {}),
    };
  }
  readSnapshot(id) {
    return this.data.readSnapshot(id);
  }
  snapshotBelongsTo(snapshot, source) {
    return this.data.sameSource(snapshot.source?.id, source.id);
  }
  sources(ontology) {
    return this.db
      .prepare('SELECT source_id FROM source_links WHERE ontology=?')
      .all(ontology)
      .map(row => this.getSource(row.source_id, ontology))
      .filter(Boolean);
  }
  sourceJobs(ontology) {
    const ids = new Set(this.sources(ontology).map(source => source.id));
    return this.data
      .jobs()
      .filter(job => ids.has(job.source_id))
      .slice(0, 20);
  }
  observeSources({ originRunId = null } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const link of this.db.prepare('SELECT * FROM source_links').all()) {
        const source = this.data.getSource(link.source_id);
        if (!source?.snapshotId || source.snapshotId === link.seen_snapshot) continue;
        if (!link.archive_only)
          this.db
            .prepare(
              'INSERT OR IGNORE INTO agent_events(id,ontology,type,payload,created_at) VALUES(?,?,?,?,?)'
            )
            .run(
              `source-${sha(link.ontology + ':' + source.id + ':' + source.snapshotId)}`,
              link.ontology,
              'source',
              JSON.stringify({ sourceId: source.id, snapshotId: source.snapshotId, originRunId }),
              iso()
            );
        this.db
          .prepare('UPDATE source_links SET seen_snapshot=? WHERE ontology=? AND source_id=?')
          .run(source.snapshotId, link.ontology, source.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  bootstrap(ontology = 'ops') {
    const records = this.snapshot.records.filter(
      r =>
        r.kind === 'ontology' ||
        r.ontologyId === ontology ||
        (r.kind === 'person' && r.ontologyIds?.includes(ontology))
    );
    return {
      publication: this.publication(),
      records,
      sources: this.sources(ontology),
      proposals: this.db
        .prepare('SELECT payload,state FROM proposals WHERE ontology=?')
        .all(ontology)
        .map(row => {
          const p = JSON.parse(row.payload);
          const current = this.snapshot.records.find(r => r.id === (p.targetId || p.record?.id));
          const hash = current ? sha(canonical(current)) : null;
          return {
            ...p,
            state: row.state,
            currentRecordHash: hash,
            targetChanged: p.records
              ? p.records.some(r => {
                  const now = this.snapshot.records.find(v => v.id === r.id);
                  return (now ? sha(canonical(now)) : null) !== p.baseHashes?.[r.id];
                })
              : hash !== p.baseRecordHash,
          };
        }),
      jobs: this.sourceJobs(ontology),
    };
  }
  search(ontology, query) {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return { records: [], passages: [] };
    const names = this.bootstrap(ontology)
      .records.flatMap(r => [r.name, ...(r.aliases || [])])
      .filter(n => n && n.length > 1 && normalized.includes(n.toLowerCase()));
    const terms = [
      ...new Set([
        normalized,
        ...normalized.split(/[\s，,？?、]+/).filter(x => x.length > 1),
        ...names.map(n => n.toLowerCase()),
      ]),
    ];
    const score = text =>
      terms.reduce(
        (n, t) => n + (text.toLocaleLowerCase().includes(t) ? (t === normalized ? 10 : 2) : 0),
        0
      );
    const records = this.bootstrap(ontology)
      .records.filter(r => r.kind !== 'ontology')
      .map(r => ({
        record: r,
        score: score([r.name, r.body, r.scope, ...(r.aliases || [])].join(' ')),
      }))
      .filter(x => x.score)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map(x => x.record);
    const references = new Set(
      records.flatMap(r => (r.evidence || []).map(e => `${e.sourceId}#${e.blockId}`))
    );
    const passages = [];
    for (const source of this.sources(ontology)) {
      if (!source.snapshotId) continue;
      for (const block of this.readSnapshot(source.snapshotId).blocks) {
        let rank = score(block.text) + score(block.heading || '') / 10;
        if (rank < 1) continue;
        if (references.has(`${source.id}#${block.id}`)) rank += 25;
        passages.push({
          sourceId: source.id,
          sourceTitle: source.title,
          snapshotId: source.snapshotId,
          blockId: block.id,
          heading: block.heading,
          text: block.text,
          score: rank,
          url: this.blockUrl(source, block),
        });
      }
    }
    passages.sort((a, b) => b.score - a.score || a.text.length - b.text.length);
    const seen = new Set();
    return {
      records,
      passages: passages
        .filter(p => {
          const key = p.text;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 25),
    };
  }
  blockUrl(source, block) {
    if (!source.url) return '';
    if (block.sheet && block.token && URL.canParse(source.url)) {
      const base = new URL(source.url);
      if (base.protocol === 'https:' && isLarkHost(base.hostname)) {
        const cell = new URL('/sheets/' + encodeURIComponent(block.token), base.origin);
        cell.search = new URLSearchParams({ sheet: block.sheet, range: 'A' + block.row });
        return cell.href;
      }
    }
    return `${source.url.split('#')[0]}#${block.originBlock || block.id}`;
  }
  history(id) {
    if (!validId(id)) throw new AppError('对象编号无效');
    const commits = this.publication().commitId
      ? this.git([
          'log',
          this.publication().commitId,
          '--format=%H|%aI|%s',
          '-30',
          '--',
          `${id}.md`,
        ])
          .split('\n')
          .filter(Boolean)
      : [];
    const entries = commits.map(line => {
      const [commitId, createdAt, ...subject] = line.split('|');
      return { commitId, createdAt, action: subject.join('|') };
    });
    if (!entries.length) return [];
    // Only use ancestors returned by the log above. Arbitrary version requests
    // still go through version() and its ancestry check.
    try {
      const paths = entries.map(({ commitId }) => commitId + ':' + id + '.md\n');
      const bytes = this.git(['cat-file', '--batch'], paths.join(''));
      let offset = 0;
      return entries.map(entry => {
        const line = bytes.indexOf(10, offset);
        const header = bytes.toString('ascii', offset, line).match(/^[a-f0-9]{40,64} blob (\d+)$/);
        if (!header) throw Error('历史记录读取失败');
        const end = line + 1 + Number(header[1]);
        if (bytes[end] !== 10) throw Error('历史记录不完整');
        const record = parseMarkdown(bytes.toString('utf8', line + 1, end));
        offset = end + 1;
        return { ...entry, record };
      });
    } catch {
      // A combined response may exceed the process buffer even if each file fits.
      return entries.map(entry => ({ ...entry, record: this.version(id, entry.commitId) }));
    }
  }
  version(id, commitId) {
    if (!validId(id) || !/^[a-f0-9]{40,64}$/.test(commitId || ''))
      throw new AppError('历史版本无效');
    const head = this.publication().commitId;
    try {
      this.git(['merge-base', '--is-ancestor', commitId, head]);
      return parseMarkdown(this.git(['show', `${commitId}:${id}.md`]));
    } catch {
      throw new AppError('历史版本不存在', 404);
    }
  }
  exportVersion(commitId, destination) {
    if (!/^[a-f0-9]{40,64}$/.test(commitId || '')) throw new AppError('历史版本无效');
    const head = this.publication().commitId;
    if (!head) throw new AppError('尚无已发布版本', 404);
    try {
      this.git(['merge-base', '--is-ancestor', commitId, head]);
    } catch {
      throw new AppError('历史版本不存在', 404);
    }
    const target = resolve(destination);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const names = this.git(['ls-tree', '--name-only', commitId]).split('\n').filter(Boolean);
    for (const name of names) {
      writeFileSync(join(target, name), this.git(['show', `${commitId}:${name}`]), { mode: 0o400 });
    }
    return { commitId, destination: target, files: names.length };
  }
  close() {
    this.data?.close();
    this.db.close();
    if (this.lockFd !== null) {
      closeSync(this.lockFd);
      unlinkSync(this.lock);
      this.lockFd = null;
    }
  }
}
