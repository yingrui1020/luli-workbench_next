import { Accounts } from './accounts.mjs';
import { candidates, captureShared, documentProof, since15 } from './feishu-materials.mjs';
import { requireValue, digest, randomId } from './feishu.mjs';
import { identifySource } from '../store/source-registry.mjs';
import { AppError } from '../../shared/storage-utils.mjs';

const parts = { document: ['body'], chat: ['messages'], meeting: ['transcript'] };
const active =
  ' FROM wb_grants g JOIN wb_accounts a ON a.id=g.account WHERE g.closed IS NULL AND a.paused=0 AND a.auth IS NOT NULL ';
export class TeamSharing {
  constructor({ store, registry, people, config, provider }) {
    this.store = store;
    this.registry = registry;
    this.people = people;
    this.db = store.db;
    this.accounts = new Accounts(store.db, config, provider);
    this.choices = new Map();
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS wb_grants(id INTEGER PRIMARY KEY,account TEXT,source TEXT,kind TEXT,title TEXT,since INTEGER,created INTEGER,closed INTEGER);' +
        'CREATE UNIQUE INDEX IF NOT EXISTS wb_active_grant ON wb_grants(account,source) WHERE closed IS NULL;' +
        'CREATE TABLE IF NOT EXISTS wb_managed(source TEXT PRIMARY KEY);' +
        'CREATE TABLE IF NOT EXISTS wb_inbox(request TEXT PRIMARY KEY,account TEXT,ids TEXT,queued INTEGER);'
    );
  }
  managed(id) {
    return Boolean(this.db.prepare('SELECT 1 FROM wb_managed WHERE source=?').get(id));
  }
  current(id) {
    return this.db
      .prepare('SELECT g.*' + active + 'AND source=? ORDER BY g.since,g.id LIMIT 1')
      .get(id);
  }
  revision() {
    return this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM wb_share_log').get().seq;
  }
  state(user) {
    if (user.guest)
      return {
        guest: true,
        id: user.id,
        name: user.name,
        role: '访客',
        owner: false,
        paused: false,
        access: true,
        revision: 0,
        expiresAt: user.expiresAt,
      };
    const owner = user.id === this.accounts.owner;
    const access =
      !user.paused &&
      !!user.auth &&
      (owner ||
        !!this.db
          .prepare('SELECT 1 FROM wb_grants WHERE account=? AND closed IS NULL')
          .get(user.id));
    return {
      id: user.id,
      name: user.name,
      role: owner ? '负责人' : '团队成员',
      owner,
      person: user.person,
      linked: !!user.auth,
      paused: !!user.paused,
      access,
      revision: this.revision(),
    };
  }
  detail(user) {
    const state = this.state(user),
      owner = state.owner && state.access;
    const entries = this.db
      .prepare(
        'SELECT g.*,a.name,a.auth IS NOT NULL AND a.paused=0 AS available FROM wb_grants g JOIN wb_accounts a ON a.id=g.account WHERE (? OR g.account=?) ORDER BY g.id DESC'
      )
      .all(Number(owner), user.id);
    const accounts = owner
      ? this.db
          .prepare(
            'SELECT id,name,person,created,paused,auth IS NOT NULL AS linked,(SELECT COUNT(*) FROM wb_grants WHERE account=a.id AND closed IS NULL) AS count FROM wb_accounts a ORDER BY created'
          )
          .all()
      : [];
    const audit = this.db
      .prepare(
        'SELECT l.action,l.at,l.title,a.name FROM wb_share_log l JOIN wb_accounts a ON l.account=a.id WHERE (? OR l.account=?) ORDER BY seq DESC LIMIT 300'
      )
      .all(Number(owner), user.id);
    const list = entries.map(g => {
      const source = this.store.getSource(g.source);
      return {
        ...g,
        mine: g.account === user.id,
        saved: !!source?.snapshotId,
        managed: this.managed(g.source),
      };
    });
    const settings = this.registry.syncSettings();
    return {
      state,
      accounts,
      list,
      audit,
      policy: { schedule: settings.global, follow: settings.ontologyFollowUp.enabled },
    };
  }
  async choicesPage(user, { cursor, kind }) {
    const now = Date.now();
    requireValue(Object.hasOwn(parts, kind), '请选择正确的资料类型', 400);
    for (const [k, v] of this.choices) if (v.expires < now) this.choices.delete(k);
    const key = user.id + '/' + kind;
    let window = this.choices.get(key);
    if (!cursor) {
      window = { rows: new Map(), expires: now + 15 * 60000, asOf: now };
      this.choices.set(key, window);
    } else requireValue(window && window.cursor === cursor, '列表已更新，请重新打开', 409);
    const result = await candidates(
      (p, o) => this.accounts.api(user.id, p, o),
      kind,
      window.asOf,
      window.next
    );
    requireValue(
      this.choices.get(key) === window && Date.now() < window.expires,
      '列表已过期，请重试',
      409
    );
    const rows = [];
    for (const item of result.items) {
      if (window.rows.has(item.id)) continue;
      const existing = this.store.findOriginal(identifySource(item.url));
      const grant = this.db
        .prepare(
          'SELECT id,closed FROM wb_grants WHERE account=? AND source=? ORDER BY id DESC LIMIT 1'
        )
        .get(user.id, existing?.id || item.id);
      window.rows.set(item.id, item);
      rows.push({
        id: item.id,
        type: item.type,
        title: item.title,
        updated: item.updated,
        shared: !!grant && !grant.closed,
        previous: !!grant?.closed,
      });
    }
    window.next = result.more;
    window.cursor = result.more ? randomId() : null;
    return { rows, cursor: window.cursor, since: since15(window.asOf) };
  }
  share(user, selection, requestId) {
    requireValue(
      Array.isArray(selection) &&
        selection.length &&
        selection.length <= 1000 &&
        new Set(selection).size === selection.length &&
        typeof requestId === 'string' &&
        /^[\w-]{8,90}$/.test(requestId),
      '请选择 1 至 1000 项资料',
      400
    );
    const request = digest(user.id + '/' + requestId);
    const prior = this.db.prepare('SELECT * FROM wb_inbox WHERE request=?').get(request);
    if (prior) {
      requireValue(prior.ids === JSON.stringify(selection), '本次选择已变化，请重新确认', 409);
      return this.submit(prior);
    }
    const time = Date.now();
    const rows = selection.map(id => {
      const item = ['document', 'chat', 'meeting']
        .map(type => this.choices.get(user.id + '/' + type))
        .find(v => v?.expires > time && v.rows.has(id))
        ?.rows.get(id);
      requireValue(
        item && (!item.updated || Date.parse(item.updated) >= since15(time)),
        '资料已过期或不在本人清单中，请重新选择',
        409
      );
      return item;
    });
    const additions = [];
    for (const item of rows) {
      const { type, title, url } = item;
      const overrides = {
        executor: 'manual',
        parts: parts[type],
        ...(type === 'chat' && {
          range: { from: new Date(since15(time)).toISOString(), to: null },
        }),
      };
      const existing = this.store.findOriginal(identifySource(url));
      const entry =
        existing ||
        this.registry.register({ url, title, overrides, updatePlan: { inherit: true } }).source;
      if (!existing) this.db.prepare('INSERT OR IGNORE INTO wb_managed VALUES(?)').run(entry.id);
      requireValue(
        this.registry.inScope(entry.id) && this.store.entryState(entry.id).enabled,
        '该资料已停用或不在当前范围',
        409
      );
      additions.push({ ...item, source: entry.id });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const targets = [];
      for (const { source, type, title } of additions) {
        const live = this.current(source);
        const added = this.db
          .prepare(
            'INSERT OR IGNORE INTO wb_grants(account,source,kind,title,since,created) VALUES(?,?,?,?,?,?)'
          )
          .run(user.id, source, type, title, since15(time), time);
        if (!added.changes) continue;
        this.accounts.log(user.id, '确认共享', source, title);
        if (!live && this.managed(source)) targets.push(source);
      }
      const ids = JSON.stringify(selection);
      this.db
        .prepare('INSERT INTO wb_inbox VALUES(?,?,?,?)')
        .run(request, user.id, ids, targets.length ? 0 : 1);
      this.db
        .prepare('INSERT INTO wb_share_queue VALUES(?,?)')
        .run(request, JSON.stringify(targets));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.submit(this.db.prepare('SELECT * FROM wb_inbox WHERE request=?').get(request));
  }
  submit(job) {
    if (job.queued) return { queued: true };
    const rows = JSON.parse(
      this.db.prepare('SELECT targets FROM wb_share_queue WHERE request=?').get(job.request).targets
    );
    const follow = this.registry.syncSettings().ontologyFollowUp;
    for (let i = 0; i < rows.length; i += 100) {
      const ids = rows.slice(i, i + 100).filter(id => this.current(id));
      if (ids.length)
        this.pipeline.create({
          requestId: 'share-' + job.request + '-' + i,
          sourceIds: ids,
          mode: 'incremental',
          reason: '飞书共享资料',
          ontologyFollowUp: follow,
        });
    }
    this.db.prepare('UPDATE wb_inbox SET queued=1 WHERE request=?').run(job.request);
    return { queued: true };
  }
  attach(pipeline) {
    this.pipeline = pipeline;
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS wb_share_queue(request TEXT PRIMARY KEY, targets TEXT)'
    );
    for (const job of this.db.prepare('SELECT * FROM wb_inbox WHERE queued=0').all()) {
      try {
        this.submit(job);
      } catch {
        /* Remains pending for a retry. */
      }
    }
  }
  revoke(user, id) {
    const grant = this.db
      .prepare('SELECT * FROM wb_grants WHERE id=? AND account=? AND closed IS NULL')
      .get(id, user.id);
    requireValue(grant, '该授权已变更', 409);
    this.db.prepare('UPDATE wb_grants SET closed=? WHERE id=?').run(Date.now(), id);
    this.accounts.log(user.id, '取消共享', grant.source, grant.title);
  }
  async handle({ command, session, input = {} }) {
    const accounts = this.accounts;
    if (!session) {
      if (command === 'begin') return accounts.begin(input);
      if (command === 'finish') return accounts.finish(input, this.people);
      if (command === 'revision') return { revision: this.revision() };
    }
    const user = accounts.user(session);
    if (command === 'state') return this.state(user);
    if (command === 'logout') {
      accounts.logout(session);
      if (!user.guest) accounts.log(user.id, '退出工作台');
      return { ok: true };
    }
    requireValue(!user.guest, '访客只能查看已开放的内容');
    if (command === 'detail') return this.detail(user);
    if (command === 'revoke') {
      this.revoke(user, input.id);
      return { ok: true };
    }
    if (command === 'disconnect') {
      for (const row of this.db
        .prepare('SELECT id FROM wb_grants WHERE account=? AND closed IS NULL')
        .all(user.id))
        this.revoke(user, row.id);
      this.db.prepare('UPDATE wb_accounts SET auth=NULL WHERE id=?').run(user.id);
      this.db.prepare('DELETE FROM wb_logins WHERE account=?').run(user.id);
      this.db.prepare('DELETE FROM wb_guest_logins WHERE account=?').run(user.id);
      accounts.log(user.id, '断开飞书');
      return { ok: true };
    }
    requireValue(user.auth && !user.paused, '账号已暂停或需重新连接飞书');
    if (command === 'choices') return this.choicesPage(user, input);
    if (command === 'share') return this.share(user, input.selection, input.requestId);
    if (command === 'pause' || command === 'resume') {
      requireValue(user.id === accounts.owner && user.id !== input.id);
      const changed = this.db
        .prepare('UPDATE wb_accounts SET paused=? WHERE id=?')
        .run(Number(command === 'pause'), input.id);
      requireValue(changed.changes);
      if (command === 'pause')
        this.db.prepare('DELETE FROM wb_guest_logins WHERE account=?').run(input.id);
      accounts.log(input.id, command === 'pause' ? '负责人暂停访问' : '负责人恢复访问');
      return { ok: true };
    }
    throw new AppError('不支持此操作', 400);
  }
  async read(source, run) {
    const selected = this.current(source);
    requireValue(selected, '共享已停止，不再获取新版本');
    const check = () =>
      requireValue(this.current(source)?.id === selected.id, '共享范围已变更，本次结果未保存', 409);
    const result = await run(selected, async (path, options) => {
      check();
      const value = await this.accounts.api(selected.account, path, options);
      check();
      return value;
    });
    check();
    return result;
  }
  verify(source, signal) {
    return this.read(source.id, (_, api) => documentProof(source, api, signal));
  }
  capture(job) {
    return this.read(job.item.sourceId, (grant, api) => captureShared(job, grant, api));
  }
}
