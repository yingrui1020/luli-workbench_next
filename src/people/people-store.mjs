import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hashFile } from '../materials/sync/collection-assets.mjs';
import { AppError, plain, canonical, sha } from '../shared/storage-utils.mjs';
import { recordChange } from '../materials/store/catalog-state.mjs';
import { ambiguousSpeakerGroup, meetingReview, recordingList } from './meeting-speech.mjs';

const now = () => new Date().toISOString();
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const unique = values => [...new Set(values.map(plain).filter(Boolean))];
const requireHuman = actor => {
  if (actor !== 'human') throw new AppError('人员身份核实与合并需要用户确认', 403);
};
function account(input) {
  const result = {
    provider: plain(input?.provider || 'feishu'),
    tenant: plain(input?.tenant),
    scope: plain(input?.scope),
    openId: plain(input?.openId),
  };
  if (
    !['feishu', 'lark'].includes(result.provider) ||
    !result.tenant ||
    !result.scope ||
    !/^ou_[a-zA-Z0-9_-]+$/.test(result.openId)
  )
    throw new AppError('请提供飞书身份及其租户和账号标识范围');
  result.provider = 'feishu';
  if (input.displayName) result.displayName = plain(input.displayName).slice(0, 200);
  if (Object.values(result).some(value => value.length > 200)) throw new AppError('账号标识过长');
  return result;
}
const accountKey = input => {
  const { provider, tenant, scope, openId } = account(input);
  return canonical({ provider, tenant, scope, openId });
};
export const transcriptIdentity = snapshot =>
  sha(
    canonical(
      (snapshot.blocks || [])
        .filter(
          block =>
            (block.type === 'transcript' && Number.isFinite(block.startMs)) ||
            block.speakerId != null ||
            block.speaker_id != null ||
            block.speaker != null
        )
        .map(block => ({
          id: block.id,
          text: block.text || '',
          speaker: String(
            block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? ''
          ),
          startMs: block.startMs ?? null,
          endMs: block.endMs ?? null,
        }))
    )
  );

/** One shared identity writer, hosted by the data service, independent of ontologies. */
export class PeopleStore {
  constructor(store) {
    if (store.readOnly) throw new AppError('人员维护须通过资料服务', 503);
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shared_people(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people_accounts(account_key TEXT PRIMARY KEY,person_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people_operations(id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,person_ids TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people_event_index(person_id TEXT NOT NULL,sequence INTEGER NOT NULL,PRIMARY KEY(person_id,sequence));
      CREATE TABLE IF NOT EXISTS people_appearances(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,payload TEXT NOT NULL,account_key TEXT);
      CREATE TABLE IF NOT EXISTS speaker_bindings(id TEXT PRIMARY KEY,person_id TEXT NOT NULL,source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS voice_samples(id TEXT PRIMARY KEY,person_id TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS voice_samples_person_id ON voice_samples(person_id);
      CREATE INDEX IF NOT EXISTS speaker_bindings_person_id ON speaker_bindings(person_id);
      CREATE INDEX IF NOT EXISTS people_appearances_source_id ON people_appearances(source_id);
    `);
    this.#ensureAppearanceAndEventIndexes();
  }
  #safeAccountKey(value) {
    if (!value) return '';
    try {
      return accountKey(value);
    } catch {
      return '';
    }
  }
  #ensureAppearanceAndEventIndexes() {
    const cols = this.db.prepare('PRAGMA table_info(people_appearances)').all();
    if (!cols.some(c => c.name === 'account_key')) {
      this.db.exec('ALTER TABLE people_appearances ADD COLUMN account_key TEXT');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS people_appearances_account_key ON people_appearances(account_key)'
    );
    const unindexed = this.db
      .prepare('SELECT id, payload FROM people_appearances WHERE account_key IS NULL')
      .all();
    if (unindexed.length) {
      const update = this.db.prepare('UPDATE people_appearances SET account_key=? WHERE id=?');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of unindexed) {
          let key = '';
          try {
            const parsed = JSON.parse(row.payload);
            key = this.#safeAccountKey(parsed.account);
          } catch {
            key = '';
          }
          update.run(key, row.id);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    const maxEventSeq =
      this.db.prepare('SELECT MAX(sequence) AS seq FROM people_events').get()?.seq || 0;
    const maxIndexedSeq =
      this.db.prepare('SELECT MAX(sequence) AS seq FROM people_event_index').get()?.seq || 0;
    if (maxEventSeq > maxIndexedSeq) {
      const rows = this.db
        .prepare('SELECT sequence, person_ids FROM people_events WHERE sequence > ?')
        .all(maxIndexedSeq);
      if (rows.length) {
        const insert = this.db.prepare(
          'INSERT OR IGNORE INTO people_event_index(person_id,sequence) VALUES(?,?)'
        );
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const row of rows) {
            let ids = [];
            try {
              ids = JSON.parse(row.person_ids);
            } catch {
              ids = [];
            }
            if (Array.isArray(ids)) {
              for (const pid of ids)
                if (typeof pid === 'string' && pid) insert.run(pid, row.sequence);
            }
          }
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
      }
    }
  }
  raw(id) {
    const row = this.db.prepare('SELECT payload FROM shared_people WHERE id=?').get(id);
    if (!row) throw new AppError('人员不存在', 404);
    return JSON.parse(row.payload);
  }
  resolve(id) {
    const seen = new Set();
    let person = this.raw(id);
    while (person.mergedInto) {
      if (seen.has(person.id)) throw new AppError('人员合并引用异常', 500);
      seen.add(person.id);
      person = this.raw(person.mergedInto);
    }
    return person;
  }
  hasAvatar(personOrAccounts) {
    const accounts = Array.isArray(personOrAccounts)
      ? personOrAccounts
      : personOrAccounts?.accounts;
    if (!Array.isArray(accounts) || !accounts.length) return false;
    if (typeof this.hasAvatarFor === 'function') return Boolean(this.hasAvatarFor(accounts));
    return true;
  }
  lookup(input) {
    const row = this.db
      .prepare('SELECT person_id FROM people_accounts WHERE account_key=?')
      .get(accountKey(input));
    return row ? this.resolve(row.person_id) : null;
  }
  lookupByOpenId(openId) {
    if (typeof openId !== 'string' || !/^ou_[a-zA-Z0-9_-]+$/.test(openId)) return null;
    const row = this.db
      .prepare("SELECT person_id FROM people_accounts WHERE json_extract(account_key,'$.openId')=?")
      .get(openId);
    return row ? this.resolve(row.person_id) : null;
  }
  resolveAppearance({ sourceId, snapshotId, appearanceId }, { readOnly = false } = {}) {
    const snapshot = this.snapshot({ sourceId, snapshotId }),
      appearance = (snapshot.people || []).find(person => person.openId === appearanceId);
    if (!appearance) throw new AppError('人员不在指定原文的出现记录中', 404);
    const context = snapshot.source?.identityContext,
      value = appearance.account || (context ? { ...context, openId: appearance.openId } : null);
    if (!value) throw new AppError('此出现记录尚无可核对的账号标识范围', 409);
    const normalized = account(value),
      existing = this.lookup(normalized);
    if (existing) return existing;
    if (readOnly) throw new AppError('此账号在共享人员目录中尚无对应人员', 409);
    const aliases = unique(appearance.aliases || []);
    if (!aliases.length) throw new AppError('此出现记录缺少姓名，保留为未解析', 409);
    return this.command(
      {
        operationId: 'appearance-' + sha(canonical([sourceId, snapshotId, appearanceId])),
        action: 'create',
        name: aliases[0],
        aliases: aliases.slice(1),
        accounts: [normalized],
        reason: '从原文中带账号范围的出现记录建立参考名册；身份与任职尚未核实',
      },
      { actor: 'agent' }
    );
  }
  list({ q = '', offset = 0, limit = 50, includeMerged = false } = {}) {
    q = plain(q).toLocaleLowerCase();
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 50));
    const matched = this.db
      .prepare('SELECT payload FROM shared_people ORDER BY rowid')
      .all()
      .map(row => JSON.parse(row.payload))
      .filter(
        person =>
          (includeMerged || !person.mergedInto) &&
          (!q ||
            [person.name, ...person.aliases, ...person.accounts.map(a => a.openId)]
              .join(' ')
              .toLocaleLowerCase()
              .includes(q))
      );
    const engineReady = this.voiceStatus?.().ready === true;
    const page = matched.slice(offset, offset + limit).map(person => ({
      ...person,
      hasAvatar: this.hasAvatar(person),
      sampleCount: this.samples(person.id).filter(sample => sample.status === 'active').length,
      engineReady,
    }));
    return {
      items: page,
      total: matched.length,
      offset,
      nextOffset: offset + limit < matched.length ? offset + limit : null,
    };
  }
  history(id) {
    this.raw(id);
    return this.db
      .prepare(
        'SELECT e.payload FROM people_event_index i JOIN people_events e ON e.sequence=i.sequence WHERE i.person_id=? ORDER BY i.sequence DESC'
      )
      .all(id)
      .map(row => JSON.parse(row.payload));
  }
  samples(id) {
    return this.db
      .prepare('SELECT payload FROM voice_samples WHERE person_id=? ORDER BY rowid DESC')
      .all(this.resolve(id).id)
      .map(row => JSON.parse(row.payload));
  }
  sampleList(params = {}) {
    if (['person', 'clips'].includes(params.group)) return recordingList(this, params);
    let { q = '', status = '', offset = 0, limit = 50 } = params;
    q = plain(q).toLocaleLowerCase();
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 50));
    const items = this.db
      .prepare('SELECT payload FROM voice_samples ORDER BY rowid DESC')
      .all()
      .map(row => JSON.parse(row.payload))
      .map(sample => ({
        ...sample,
        personName: this.resolve(sample.personId).name,
        sourceTitle: this.store.getSource(sample.sourceId)?.title || '原始会议',
      }))
      .filter(
        sample =>
          (!status || sample.status === status) &&
          (!q ||
            [sample.personName, sample.sourceTitle, sample.label]
              .join(' ')
              .toLocaleLowerCase()
              .includes(q))
      );
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      offset,
      nextOffset: offset + limit < items.length ? offset + limit : null,
    };
  }
  references(id) {
    const person = this.resolve(id);
    return this.db
      .prepare('SELECT payload FROM speaker_bindings WHERE person_id=? ORDER BY rowid DESC')
      .all(person.id)
      .map(row => JSON.parse(row.payload));
  }
  bindings(sourceId, snapshotId) {
    const fingerprint = transcriptIdentity(this.snapshot({ sourceId, snapshotId }));
    const rows = this.db
      .prepare('SELECT payload FROM speaker_bindings WHERE source_id=? ORDER BY rowid DESC')
      .all(this.store.resolveId(sourceId))
      .map(row => JSON.parse(row.payload));
    const selected = new Map();
    for (const binding of rows.sort(
      (a, b) =>
        Number(b.method === 'human') - Number(a.method === 'human') ||
        Date.parse(b.confirmedAt || 0) - Date.parse(a.confirmedAt || 0)
    )) {
      let matches = binding.transcriptHash === fingerprint;
      if (!binding.transcriptHash) {
        try {
          matches = transcriptIdentity(this.store.readSnapshot(binding.snapshotId)) === fingerprint;
        } catch {
          matches = false;
        }
      }
      const key = canonical([binding.label, binding.segmentId || null]);
      if (matches && !selected.has(key))
        selected.set(key, { ...binding, appliedSnapshotId: snapshotId });
    }
    const values = [...selected.values()].filter(
      binding => binding.method === 'human' || this.allowAutoBinding?.(binding)
    );
    return values.filter(
      binding =>
        binding.method === 'human' ||
        !values.some(
          human =>
            human.method === 'human' &&
            human.label === binding.label &&
            (!human.segmentId || human.segmentId === binding.segmentId)
        )
    );
  }
  detail(id) {
    const person = this.resolve(id);
    return {
      person: { ...person, hasAvatar: this.hasAvatar(person) },
      requestedId: id,
      samples: this.samples(person.id),
      references: this.references(person.id),
      appearances: this.appearanceReferences(person),
      history: this.history(person.id),
      engine: this.voiceStatus?.() || { ready: false, state: 'not_enabled' },
    };
  }
  appearanceReferences(person) {
    const keys = [
      ...new Set((person.accounts || []).map(a => this.#safeAccountKey(a)).filter(Boolean)),
    ];
    if (!keys.length) return [];
    const placeholders = keys.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT payload FROM people_appearances WHERE account_key IN (${placeholders}) ORDER BY rowid DESC`
      )
      .all(...keys);
    const latest = new Map();
    for (const row of rows) {
      const value = JSON.parse(row.payload);
      if (latest.has(value.sourceId) || !value.account) continue;
      latest.set(value.sourceId, {
        sourceId: value.sourceId,
        snapshotId: value.snapshotId,
        appearanceId: value.openId,
        aliases: value.aliases || [],
        title: this.store.getSource(value.sourceId)?.title || '原始资料',
      });
    }
    return [...latest.values()];
  }
  appearances({ sourceId, offset = 0, limit = 50 } = {}) {
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 50));
    const rows = sourceId
      ? this.db
          .prepare('SELECT payload FROM people_appearances WHERE source_id=? ORDER BY rowid')
          .all(this.store.resolveId(sourceId))
      : this.db.prepare('SELECT payload FROM people_appearances ORDER BY rowid').all();
    return {
      items: rows.slice(offset, offset + limit).map(row => JSON.parse(row.payload)),
      total: rows.length,
      offset,
      nextOffset: offset + limit < rows.length ? offset + limit : null,
    };
  }
  review(params = {}) {
    if (params.group === 'meeting' || (params.group === 'pending' && params.sourceId))
      return meetingReview(this, params);
    let { sourceId, offset = 0, limit = 50 } = params;
    const items = [];
    for (const source of this.store
      .sources()
      .filter(
        source =>
          source.kind === 'meeting' &&
          source.snapshotId &&
          (!sourceId || source.id === this.store.resolveId(sourceId))
      )) {
      const snapshot = this.store.readSnapshot(source.snapshotId),
        labels = new Map();
      for (const block of snapshot.blocks || []) {
        const label = String(
          block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? ''
        );
        if (label) {
          if (!labels.has(label)) labels.set(label, []);
          labels.get(label).push(block);
        }
      }
      const bindings = this.bindings(source.id, source.snapshotId);
      for (const [label, blocks] of labels) {
        const whole = bindings.find(binding => binding.label === label && !binding.segmentId);
        const segments = bindings.filter(binding => binding.label === label && binding.segmentId);
        const unresolved = whole
          ? []
          : blocks.filter(block => !segments.some(binding => binding.segmentId === block.id));
        if (unresolved.length)
          items.push({
            sourceId: source.id,
            snapshotId: source.snapshotId,
            title: source.title,
            label,
            blocks: unresolved,
            remaining: unresolved.length,
            total: blocks.length,
          });
      }
    }
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 50));
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      offset,
      nextOffset: offset + limit < items.length ? offset + limit : null,
    };
  }
  put(person) {
    this.db
      .prepare(
        'INSERT INTO shared_people VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload'
      )
      .run(person.id, JSON.stringify(person));
    this.db.prepare('DELETE FROM people_accounts WHERE person_id=?').run(person.id);
    for (const value of person.accounts) {
      const key = accountKey(value),
        owner = this.db
          .prepare('SELECT person_id FROM people_accounts WHERE account_key=?')
          .get(key);
      if (owner && owner.person_id !== person.id)
        throw new AppError('该飞书身份已绑定其他人员，请打开原人员', 409);
      this.db.prepare('INSERT INTO people_accounts VALUES(?,?)').run(key, person.id);
    }
  }
  expect(person, version) {
    if (person.mergedInto) throw new AppError('人员已合并，请打开合并后的人员', 409);
    if (person.version !== version) throw new AppError('人员资料已变化，请刷新后重试', 409);
  }
  command(input, { actor = 'agent' } = {}) {
    if (!validId(input?.operationId)) throw new AppError('请提供稳定的操作标识');
    const fingerprint = sha(canonical({ input, actor }));
    const prior = this.db
      .prepare('SELECT * FROM people_operations WHERE id=?')
      .get(input.operationId);
    if (prior) {
      if (prior.input_hash !== fingerprint) throw new AppError('同一操作标识不能用于不同内容', 409);
      return JSON.parse(prior.result);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const oldSample = ['sampleState', 'correctSample'].includes(input.action)
        ? this.db.prepare('SELECT payload FROM voice_samples WHERE id=?').get(input.id)
        : null;
      const before = oldSample ? JSON.parse(oldSample.payload) : null;
      const result = this.apply(input, actor),
        ids = unique(
          [result.id, result.personId, input.id, input.intoId, before?.personId].filter(Boolean)
        );
      const event = {
        operationId: input.operationId,
        action: input.action,
        actor,
        at: now(),
        reason: plain(input.reason),
        ...(before ? { before } : {}),
        result,
      };
      const eventInfo = this.db
        .prepare('INSERT INTO people_events(person_ids,payload) VALUES(?,?)')
        .run(JSON.stringify(ids), JSON.stringify(event));
      const eventSeq = Number(eventInfo.lastInsertRowid);
      if (eventSeq) {
        const insertIdx = this.db.prepare(
          'INSERT OR IGNORE INTO people_event_index(person_id,sequence) VALUES(?,?)'
        );
        for (const pid of ids) insertIdx.run(pid, eventSeq);
      }
      recordChange(this.db, 'people.' + input.action, result.personId || result.id, {
        version: result.version || null,
      });
      this.db
        .prepare('INSERT INTO people_operations VALUES(?,?,?)')
        .run(input.operationId, fingerprint, JSON.stringify(result));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  autoBind(input) {
    if (!this.voiceStatus?.().ready || !this.allowAutoBinding?.(input))
      throw new AppError('声纹自动识别尚未通过当前版本验收', 409);
    const snapshot = this.snapshot(input),
      block = snapshot.blocks.find(
        block => block.id === input.segmentId && block.type === 'transcript'
      );
    if (!block || !Number.isFinite(input.score) || input.score > 1 || input.score < 0)
      throw new AppError('自动识别片段或得分无效');
    const label = String(block.speakerId ?? block.speaker ?? ''),
      existing = this.bindings(input.sourceId, input.snapshotId);
    if (
      existing.some(
        binding =>
          binding.method === 'human' &&
          binding.label === label &&
          (!binding.segmentId || binding.segmentId === block.id)
      )
    )
      return null;
    const person = this.resolve(input.personId),
      transcriptHash = transcriptIdentity(snapshot),
      id =
        'speaker-auto-' +
        sha(
          canonical([
            input.sourceId,
            transcriptHash,
            block.id,
            input.profileHash,
            input.modelSha256,
          ])
        );
    const previous = this.db.prepare('SELECT payload FROM speaker_bindings WHERE id=?').get(id);
    if (previous) return JSON.parse(previous.payload);
    const binding = {
      id,
      personId: person.id,
      sourceId: input.sourceId,
      snapshotId: input.snapshotId,
      segmentId: block.id,
      label,
      transcriptHash,
      version: 1,
      blocks: [block.id],
      method: 'voice',
      reason: '已确认录音的跨会议声纹匹配',
      confirmedAt: now(),
      profileHash: input.profileHash,
      modelSha256: input.modelSha256,
      processingId: input.processingId,
      score: input.score,
      sampleId: input.sampleId,
    };
    this.db
      .prepare('INSERT INTO speaker_bindings VALUES(?,?,?,?,?)')
      .run(id, person.id, input.sourceId, input.snapshotId, JSON.stringify(binding));
    recordChange(this.db, 'people.voiceBinding', person.id, {
      sourceId: input.sourceId,
      segmentId: block.id,
    });
    return binding;
  }
  apply(input, actor) {
    const date = now();
    if (input.action === 'create' || input.action === 'update') {
      const existing = input.action === 'update' ? this.raw(input.id) : null;
      if (existing) this.expect(existing, input.version);
      if (input.action === 'update' && actor !== 'human')
        throw new AppError('已有人员资料需要用户维护', 403);
      const name = plain(input.name ?? existing?.name);
      if (!name || name.length > 120) throw new AppError('请填写有效的名称');
      const aliases = input.aliases ?? existing?.aliases ?? [];
      if (
        !Array.isArray(aliases) ||
        aliases.length > 100 ||
        aliases.some(value => typeof value !== 'string' || value.length > 200)
      )
        throw new AppError('别名格式无效');
      const accounts = input.accountSelections
        ? [
            ...(existing?.accounts || []),
            ...(this.resolveAccountSelections?.(input.accountSelections) ||
              (() => {
                throw new AppError('通讯录候选已过期，请重新搜索并选择', 409);
              })()),
          ]
        : (input.accounts ?? existing?.accounts ?? []);
      if (!Array.isArray(accounts) || accounts.length > 20) throw new AppError('飞书身份格式无效');
      const normalized = accounts.map(account);
      if (new Set(normalized.map(accountKey)).size !== normalized.length)
        throw new AppError('飞书身份重复');
      const person = {
        ...existing,
        id: existing?.id || 'person-' + randomUUID(),
        name,
        aliases: unique(aliases).filter(alias => alias !== name),
        body: String(input.body ?? existing?.body ?? '').slice(0, 20000),
        accounts: normalized,
        identityStatus: existing?.identityStatus || 'unverified',
        createdBy: existing?.createdBy || actor,
        createdAt: existing?.createdAt || date,
        updatedAt: date,
        version: (existing?.version || 0) + 1,
      };
      if (
        existing &&
        (name !== existing.name || canonical(normalized) !== canonical(existing.accounts))
      ) {
        person.identityStatus = 'unverified';
        delete person.identityVerification;
      }
      this.put(person);
      return person;
    }
    if (input.action === 'verify') {
      requireHuman(actor);
      const person = this.raw(input.id);
      this.expect(person, input.version);
      if (!plain(input.reason)) throw new AppError('请说明核实依据');
      const result = {
        ...person,
        identityStatus: 'confirmed',
        identityVerification: { at: date, by: actor, reason: plain(input.reason) },
        version: person.version + 1,
        updatedAt: date,
      };
      this.put(result);
      return result;
    }
    if (input.action === 'merge') {
      requireHuman(actor);
      if (input.id === input.intoId || !plain(input.reason))
        throw new AppError('请选择不同人员并说明身份依据');
      const from = this.raw(input.id),
        into = this.raw(input.intoId);
      this.expect(from, input.version);
      this.expect(into, input.intoVersion);
      if (
        from.accounts.some(a =>
          into.accounts.some(
            b =>
              a.provider === b.provider &&
              a.tenant === b.tenant &&
              a.scope === b.scope &&
              a.openId !== b.openId
          )
        )
      )
        throw new AppError('两人绑定了不同的飞书身份，不能直接合并', 409);
      const accounts = [
        ...new Map([...into.accounts, ...from.accounts].map(a => [accountKey(a), a])).values(),
      ];
      this.put({
        ...from,
        accounts: [],
        mergedInto: into.id,
        mergedAt: date,
        version: from.version + 1,
        updatedAt: date,
      });
      const result = {
        ...into,
        accounts,
        aliases: unique([...into.aliases, from.name, ...from.aliases]).filter(
          name => name !== into.name
        ),
        version: into.version + 1,
        updatedAt: date,
      };
      this.put(result);
      for (const table of ['voice_samples', 'speaker_bindings']) {
        for (const row of this.db
          .prepare(`SELECT id,payload FROM ${table} WHERE person_id=?`)
          .all(from.id)) {
          const payload = { ...JSON.parse(row.payload), personId: into.id };
          this.db
            .prepare(`UPDATE ${table} SET person_id=?,payload=? WHERE id=?`)
            .run(into.id, JSON.stringify(payload), row.id);
        }
      }
      return result;
    }
    if (input.action === 'bindSpeaker') {
      requireHuman(actor);
      const person = this.resolve(input.personId),
        snapshot = this.snapshot(input);
      input = { ...input, sourceId: this.store.resolveId(input.sourceId) };
      if ((!plain(input.label) && !plain(input.segmentId)) || !plain(input.reason))
        throw new AppError('请选择说话人或发言片段并说明核对依据');
      const blocks = snapshot.blocks || [];
      const matches = blocks.filter(
        block =>
          (input.label || block.type === 'transcript') &&
          String(
            block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? ''
          ) === input.label &&
          (!input.segmentId || block.id === input.segmentId)
      );
      if (!matches.length) throw new AppError('该版本中没有对应说话人或发言片段');
      if (!input.segmentId && ambiguousSpeakerGroup(matches))
        throw new AppError('这个标签无法区分设备，请选择本场的具体发言片段', 409);
      const transcriptHash = transcriptIdentity(snapshot),
        previous = this.bindings(input.sourceId, input.snapshotId).find(
          binding =>
            binding.label === input.label && binding.segmentId === (input.segmentId || null)
        );
      if (previous && input.bindingVersion !== previous.version)
        throw new AppError('发言人核对结果已变化，请刷新后重试', 409);
      const id =
        previous?.id ||
        'speaker-' +
          sha(
            canonical([input.sourceId, transcriptHash, input.label, input.segmentId || null])
          ).slice(0, 32);
      const binding = {
        id,
        personId: person.id,
        sourceId: input.sourceId,
        snapshotId: input.snapshotId,
        label: input.label,
        segmentId: input.segmentId || null,
        transcriptHash,
        version: (previous?.version || 0) + 1,
        blocks: matches.map(block => block.id),
        method: 'human',
        reason: plain(input.reason),
        confirmedAt: date,
      };
      this.db
        .prepare(
          'INSERT INTO speaker_bindings VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET person_id=excluded.person_id,payload=excluded.payload'
        )
        .run(id, person.id, input.sourceId, input.snapshotId, JSON.stringify(binding));
      return binding;
    }
    if (input.action === 'registerSample') {
      requireHuman(actor);
      const person = this.resolve(input.personId),
        snapshot = this.snapshot(input);
      input = { ...input, sourceId: this.store.resolveId(input.sourceId) };
      const { asset, startMs, endMs } = input;
      if (
        !/^[a-f0-9]{64}\.(wav|mp3|m4a|mp4|ogg|flac|webm)$/.test(asset || '') ||
        !Number.isInteger(startMs) ||
        !Number.isInteger(endMs) ||
        startMs < 0 ||
        endMs <= startMs
      )
        throw new AppError('请指定有效录音及起止位置');
      if (input.listened !== true || !plain(input.reason))
        throw new AppError('请回听并填写录音归属的确认依据');
      const media = [...(snapshot.media || []), ...(snapshot.attachments || [])].find(
        item => item.asset === asset
      );
      if (!media || (media.durationMs != null && endMs > media.durationMs))
        throw new AppError('录音或时间位置不属于该资料版本');
      if (hashFile(join(this.store.rawRoot, 'assets', asset)) !== asset.slice(0, 64))
        throw new AppError('录音文件校验失败', 500);
      const previous = this.db
        .prepare(
          "SELECT payload FROM voice_samples WHERE json_extract(payload,'$.sourceId')=? AND json_extract(payload,'$.snapshotId')=? AND json_extract(payload,'$.asset')=? AND json_extract(payload,'$.startMs')=? AND json_extract(payload,'$.endMs')=?"
        )
        .get(input.sourceId, input.snapshotId, asset, startMs, endMs);
      if (previous) {
        const sample = JSON.parse(previous.payload);
        if (sample.personId !== person.id)
          throw new AppError('此录音片段已登记到其他人员，请核对后更正归属', 409);
        return sample;
      }
      const sample = {
        id: 'sample-' + randomUUID(),
        personId: person.id,
        sourceId: input.sourceId,
        snapshotId: input.snapshotId,
        asset,
        startMs,
        endMs,
        label: plain(input.label),
        status: 'active',
        version: 1,
        reason: plain(input.reason),
        confirmedAt: date,
        confirmedBy: actor,
      };
      this.db
        .prepare('INSERT INTO voice_samples VALUES(?,?,?)')
        .run(sample.id, person.id, JSON.stringify(sample));
      return sample;
    }
    if (input.action === 'sampleState' || input.action === 'correctSample') {
      requireHuman(actor);
      const row = this.db.prepare('SELECT payload FROM voice_samples WHERE id=?').get(input.id);
      if (!row) throw new AppError('录音样本不存在', 404);
      const previous = JSON.parse(row.payload);
      if (input.version !== previous.version)
        throw new AppError('录音样本已变化，请刷新后重试', 409);
      if (!plain(input.reason)) throw new AppError('请填写修改依据');
      if (input.action === 'sampleState' && !['active', 'disabled'].includes(input.status))
        throw new AppError('样本状态无效');
      const value = {
        ...previous,
        personId:
          input.action === 'correctSample' ? this.resolve(input.personId).id : previous.personId,
        status: input.action === 'sampleState' ? input.status : previous.status,
        version: previous.version + 1,
        updatedAt: date,
        reason: plain(input.reason),
      };
      this.db
        .prepare('UPDATE voice_samples SET person_id=?,payload=? WHERE id=?')
        .run(value.personId, JSON.stringify(value), value.id);
      return value;
    }
    throw new AppError('人员操作不存在');
  }
  snapshot({ sourceId, snapshotId }) {
    if (
      !this.store.getSource(sourceId) ||
      !this.store.versions(sourceId).some(item => item.snapshotId === snapshotId)
    )
      throw new AppError('来源与资料版本不匹配', 404);
    return this.store.readSnapshot(snapshotId);
  }
  observe(sourceId, snapshotId) {
    const snapshot = this.snapshot({ sourceId, snapshotId });
    for (const [index, value] of (snapshot.people || []).entries()) {
      const id = sha(canonical([sourceId, snapshotId, index]));
      const context = snapshot.source?.identityContext,
        account =
          value.account ||
          (context && value.openId
            ? { ...context, openId: value.openId, displayName: value.aliases?.[0] || '' }
            : null);
      const key = this.#safeAccountKey(account);
      this.db
        .prepare(
          'INSERT OR IGNORE INTO people_appearances(id,source_id,snapshot_id,payload,account_key) VALUES(?,?,?,?,?)'
        )
        .run(
          id,
          sourceId,
          snapshotId,
          JSON.stringify({ ...value, ...(account ? { account } : {}), id, sourceId, snapshotId }),
          key
        );
    }
  }
}
