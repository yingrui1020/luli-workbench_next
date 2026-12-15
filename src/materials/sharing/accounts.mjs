import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createFeishu, randomId, digest, requireValue } from './feishu.mjs';
import { AppError } from '../../shared/storage-utils.mjs';

const day = 86400000;
const now = () => Date.now();
export class Accounts {
  constructor(db, config, feishu = createFeishu(config)) {
    this.db = db;
    this.config = config;
    this.feishu = feishu;
    this.key = Buffer.from(config.key, 'hex');
    this.scope = digest(config.tenantKey + '/' + config.appId);
    this.pending = new Map();
    this.refreshing = new Map();
    db.exec(
      'CREATE TABLE IF NOT EXISTS wb_accounts(id TEXT PRIMARY KEY, name TEXT NOT NULL, person TEXT, auth TEXT, paused INTEGER DEFAULT 0, created INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS wb_logins(hash TEXT PRIMARY KEY,account TEXT NOT NULL,expires INTEGER NOT NULL);' +
        'CREATE TEMP TABLE IF NOT EXISTS wb_guest_logins(hash TEXT PRIMARY KEY,account TEXT NOT NULL,name TEXT NOT NULL,expires INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS wb_share_log(seq INTEGER PRIMARY KEY,account TEXT NOT NULL,action TEXT NOT NULL,at INTEGER NOT NULL,source TEXT,title TEXT);' +
        'CREATE TABLE IF NOT EXISTS wb_access_config(id INTEGER PRIMARY KEY, scope TEXT, owner TEXT);'
    );
    this.owner = digest(this.scope + '/' + config.ownerOpenId);
    db.prepare('INSERT OR IGNORE INTO wb_access_config VALUES(1,?,?)').run(this.scope, this.owner);
    const saved = db.prepare('SELECT * FROM wb_access_config WHERE id=1').get();
    requireValue(
      saved.scope === this.scope && saved.owner === this.owner,
      '负责人或企业设置已改变，请先核对原有账号',
      409
    );
  }
  seal(id, data) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(id));
    return Buffer.concat([
      iv,
      cipher.update(JSON.stringify(data)),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64');
  }
  open(id, data) {
    try {
      const bytes = Buffer.from(data, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(id));
      cipher.setAuthTag(bytes.subarray(-16));
      return JSON.parse(
        Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString()
      );
    } catch {
      throw new AppError('无法读取飞书授权，请核对服务配置', 503);
    }
  }
  log(id, action, source = null, title = null) {
    this.db
      .prepare('INSERT INTO wb_share_log(account,action,at,source,title) VALUES(?,?,?,?,?)')
      .run(id, action, now(), source, title);
  }
  begin(input) {
    const guest = input?.guest === true;
    requireValue(!guest || this.config.guestAccess === true, '访客访问未开启');
    for (const [k, v] of this.pending) if (v.until < now()) this.pending.delete(k);
    requireValue(this.pending.size < 500, '登录请求过多，请稍后重试', 429);
    const state = randomId(),
      proof = randomId(),
      verifier = randomId();
    this.pending.set(state, { proof: digest(proof), verifier, guest, until: now() + 300000 });
    return { url: this.feishu.authorize(state, verifier, guest), proof };
  }
  async finish({ state, code, proof }, people) {
    const record = this.pending.get(state);
    requireValue(
      typeof proof === 'string' &&
        record?.until > now() &&
        record.proof === digest(proof) &&
        typeof code === 'string' &&
        code.length > 0,
      '登录请求已失效，请重试'
    );
    this.pending.delete(state);
    const { name, openId, token } = await this.feishu.login(code, record.verifier);
    const id = digest(this.scope + '/' + openId);
    const session = randomId();
    const existing = this.db.prepare('SELECT paused FROM wb_accounts WHERE id=?').get(id);
    // The login intent is bound to the server-side challenge, never to callback parameters.
    if (record.guest) {
      requireValue(
        this.config.guestAccess === true && !existing?.paused,
        '当前账号无法以访客身份登录'
      );
      const at = now();
      const maxAge = Math.min(8 * 3600, Math.floor((token.until - at) / 1000));
      requireValue(maxAge > 0, '登录已过期', 401);
      this.db.prepare('DELETE FROM wb_guest_logins WHERE expires<=?').run(at);
      this.db
        .prepare('INSERT INTO wb_guest_logins VALUES(?,?,?,?)')
        .run(digest(session), id, name, at + maxAge * 1000);
      return { session, guest: true, maxAge };
    }
    requireValue(
      (this.config.guestAccess === undefined && this.config.memberOpenIds === undefined) ||
        id === this.owner ||
        existing ||
        this.config.memberOpenIds?.includes(openId),
      this.config.guestAccess ? '请使用访客入口登录' : '此账号没有成员权限'
    );
    const person = people.lookup({
      provider: 'feishu',
      scope: 'lark-app:' + this.config.appId,
      tenant: this.config.tenant,
      openId,
    });
    this.db
      .prepare(
        'INSERT INTO wb_accounts(id,name,person,auth,created) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,person=excluded.person,auth=excluded.auth'
      )
      .run(id, name, person?.id || null, this.seal(id, token), now());
    this.db.prepare('DELETE FROM wb_logins WHERE expires<=?').run(now());
    this.db
      .prepare('INSERT INTO wb_logins VALUES(?,?,?)')
      .run(digest(session), id, now() + 7 * day);
    this.log(id, '飞书登录');
    return { session };
  }
  user(session) {
    requireValue(typeof session === 'string' && session.length > 0, '请先用飞书登录', 401);
    const hash = digest(session);
    if (this.config.guestAccess === true) {
      const guest = this.db
        .prepare(
          'SELECT g.account AS id,g.name,g.expires AS expiresAt FROM wb_guest_logins g LEFT JOIN wb_accounts a ON a.id=g.account WHERE g.hash=? AND g.expires>? AND COALESCE(a.paused,0)=0'
        )
        .get(hash, now());
      if (guest) return { ...guest, guest: true };
    }
    const user = this.db
      .prepare(
        'SELECT a.* FROM wb_logins l JOIN wb_accounts a ON a.id=l.account WHERE hash=? AND expires>?'
      )
      .get(hash, now());
    requireValue(user, '登录已过期', 401);
    return user;
  }
  logout(session) {
    const hash = digest(session);
    this.db.prepare('DELETE FROM wb_guest_logins WHERE hash=?').run(hash);
    this.db.prepare('DELETE FROM wb_logins WHERE hash=?').run(hash);
  }
  async credential(id) {
    const row = this.db.prepare('SELECT auth,paused FROM wb_accounts WHERE id=?').get(id);
    requireValue(row?.auth && !row.paused, '请重新连接飞书', 403);
    const t = this.open(id, row.auth);
    if (t.until > now() + 60000) return t.access;
    if (!this.refreshing.has(id)) {
      const renew = async () => {
        try {
          requireValue(t.renew && t.renewUntil > now(), '飞书授权已过期，请重新连接', 401);
          const fresh = await this.feishu.renew(t.renew);
          if (
            !this.db
              .prepare('UPDATE wb_accounts SET auth=? WHERE id=? AND auth=? AND paused=0')
              .run(this.seal(id, fresh), id, row.auth).changes
          )
            throw new AppError('授权已变更，请重试', 409);
          return fresh.access;
        } catch (e) {
          if (e.status === 401) this.expire(id, row.auth);
          throw e;
        }
      };
      this.refreshing.set(
        id,
        renew().finally(() => this.refreshing.delete(id))
      );
    }
    return this.refreshing.get(id);
  }
  expire(id, prev) {
    if (
      this.db.prepare('UPDATE wb_accounts SET auth=NULL WHERE id=? AND auth=?').run(id, prev)
        .changes
    )
      this.log(id, '飞书需要重新连接');
  }
  async api(id, path, options) {
    const access = await this.credential(id);
    const row = this.db.prepare('SELECT auth FROM wb_accounts WHERE id=? AND paused=0').get(id);
    requireValue(row?.auth && this.open(id, row.auth).access === access, '授权已变更，请重试');
    try {
      return await this.feishu.api(access, path, options);
    } catch (e) {
      if (e.status === 401) this.expire(id, row.auth);
      throw e;
    }
  }
}
