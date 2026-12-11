import { savedBlocks } from '../shared/material-record.mjs';
import { organizationBooksFor, inDutyPeriod, dutyStart } from './organization-scope.mjs';
import { randomUUID } from 'node:crypto';
import { AppError, canonical, sha, plain } from '../shared/storage-utils.mjs';
import {
  boundedPage,
  dateInZone,
  validDate,
  validId,
} from '../workbench/knowledge/knowledge-model.mjs';
import { recordChange } from '../materials/store/catalog-state.mjs';
import {
  rectangle,
  rosterReading,
  rosterChanges,
  linksOriginalCell,
  rosterNames,
  verifyRosterDraft,
} from './organization-reading.mjs';
import {
  composeDocument,
  documentBasis,
  parseProjectDocument,
  projectMarkdown,
} from '../workbench/projects/project-document-model.mjs';

const now = () => new Date().toISOString();
const fail = (message, status = 400) => {
  throw new AppError(message, status);
};
const label = (v, what) => {
  const s = plain(v);
  if (!s || s.length > 220) fail('请填写有效的' + what);
  return s;
};
const parse = row => row && JSON.parse(row.payload);
const roleKinds = ['duty', 'membership', 'appointment'];
const sourceScope = b => canonical([b.sourceId, b.sheet, b.range]);
const finished = ['review', 'saved', 'empty', 'unchanged'];
const designations = { membership: ['primary'], appointment: ['main', 'secondary', 'acting'] };
const periodsOverlap = (a, b) =>
  (!a.to || !dutyStart(b) || dutyStart(b) <= a.to) &&
  (!b.to || !dutyStart(a) || dutyStart(a) <= b.to);
export class OrganizationDirectory {
  constructor(store, { people, registry }) {
    Object.assign(this, { store, db: store.db, people, registry });
    this.db.exec(
      [
        'CREATE TABLE IF NOT EXISTS org_books(id TEXT PRIMARY KEY,payload TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS org_entries(book TEXT NOT NULL,id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL)',
        'CREATE INDEX IF NOT EXISTS org_entries_book ON org_entries(book)',
        'CREATE TABLE IF NOT EXISTS org_editions(id TEXT NOT NULL,version INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(id,version))',
        'CREATE TABLE IF NOT EXISTS org_jobs(id TEXT PRIMARY KEY,book TEXT NOT NULL,revision TEXT NOT NULL,payload TEXT NOT NULL,UNIQUE(book,revision))',
        'CREATE TABLE IF NOT EXISTS org_leads(id TEXT PRIMARY KEY,book TEXT NOT NULL,payload TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS org_operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,payload TEXT NOT NULL)',
      ].join(';')
    );
  }
  books() {
    return this.db.prepare('SELECT payload FROM org_books ORDER BY rowid').all().map(parse);
  }
  book(id) {
    return (
      parse(this.db.prepare('SELECT payload FROM org_books WHERE id=?').get(id || '')) ||
      fail('这份组织名册不存在', 404)
    );
  }
  entries(book) {
    return this.db.prepare('SELECT payload FROM org_entries WHERE book=?').all(book).map(parse);
  }
  job(id) {
    return (
      parse(this.db.prepare('SELECT payload FROM org_jobs WHERE id=?').get(id || '')) ||
      fail('分工任务不存在', 404)
    );
  }
  jobs(book) {
    return this.db
      .prepare('SELECT payload FROM org_jobs WHERE book=? ORDER BY rowid DESC')
      .all(book)
      .map(parse);
  }
  saveJob(j) {
    this.db
      .prepare(
        'INSERT INTO org_jobs VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload'
      )
      .run(j.id, j.bookId, j.revision, JSON.stringify(j));
    return j;
  }
  saveBook(b) {
    this.db
      .prepare(
        'INSERT INTO org_books VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload'
      )
      .run(b.id, JSON.stringify(b));
  }
  touch(b) {
    b.historyFromVersion ??= b.version;
    b.version++;
    this.saveBook(b);
    recordChange(this.db, 'organization.updated', b.id, { version: b.version });
  }
  saveEntry(b, item) {
    const previous = parse(
      this.db.prepare('SELECT payload FROM org_entries WHERE id=?').get(item.id)
    );
    if (previous?.bookId && previous.bookId !== b.id) fail('分工不在所选组织中', 403);
    const parent =
      item.parentId &&
      parse(
        this.db
          .prepare('SELECT payload FROM org_entries WHERE book=? AND id=?')
          .get(b.id, item.parentId)
      );
    const value = {
      ...item,
      teamRef: parent ? { id: parent.id, version: parent.version } : null,
      peopleAtSave: this.personLabels(item),
      bookId: b.id,
      sinceBookVersion: b.version + 1,
      version: (previous?.version || 0) + 1,
      updatedAt: now(),
    };
    this.db
      .prepare(
        'INSERT INTO org_entries VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload'
      )
      .run(b.id, value.id, value.kind, JSON.stringify(value));
    this.db
      .prepare('INSERT INTO org_editions VALUES(?,?,?)')
      .run(value.id, value.version, JSON.stringify(value));
    if (!previous && b.type === 'company' && value.kind === 'node')
      this.position(b, value.id, '负责人', undefined, { defaultDepartmentLead: true });
    return value;
  }
  transaction(fn) {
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
  active(sourceId, snapshotId) {
    return (
      !!sourceId &&
      !!snapshotId &&
      !!this.store.getSource(sourceId) &&
      !!this.db
        .prepare('SELECT 1 FROM source_versions WHERE source_id=? AND snapshot_id=?')
        .get(sourceId, snapshotId) &&
      this.registry.inScope(sourceId) &&
      this.registry.state(sourceId, snapshotId).effective === 'active'
    );
  }
  permitted(b, item) {
    if (!item.evidence?.length) return true;
    const excluded = this.registry.referenceScope().excluded || [],
      area = rectangle(b.range);
    return item.evidence.every(e => {
      if (!this.active(e.sourceId, e.snapshotId)) return false;
      if (e.lead) return this.leadBlock(b, e) != null;
      if (e.sourceId !== b.sourceId || (b.sheet && e.sheet !== b.sheet)) return false;
      if (
        excluded.some(
          x => x.sourceId === e.sourceId && e.blockId.startsWith('sync-' + x.componentId + '-')
        )
      )
        return false;
      if (!area) return true;
      const box = rectangle(e.cell);
      return (
        box &&
        box.start.row >= area.start.row &&
        box.end.row <= area.end.row &&
        box.start.column >= area.start.column &&
        box.end.column <= area.end.column
      );
    });
  }
  peopleIds(ids) {
    if (!Array.isArray(ids) || ids.length > 300) fail('人员清单格式无效');
    return [...new Set(ids.map(id => this.people.resolve(id).id))];
  }
  personLabels(item, avatars = false) {
    return (item.people || []).map(id => {
      const p = this.people.resolve(id);
      return {
        id: p.id,
        name: p.name,
        ...(avatars ? { hasAvatar: this.people.hasAvatar(p) } : {}),
      };
    });
  }
  withAvatars(people) {
    return people.map(p => ({
      ...p,
      hasAvatar: this.people.hasAvatar(this.people.resolve(p.id)),
    }));
  }
  publicJob(b, j, details = false) {
    const { id, status, createdAt, finishedAt, error, model, snapshotId } = j;
    const view = {
      id,
      status,
      createdAt,
      finishedAt,
      error,
      model,
      snapshotId,
      total: j.items?.length || 0,
    };
    if (
      details &&
      j.sourceId === b.sourceId &&
      this.active(j.sourceId, j.snapshotId) &&
      j.sheet === b.sheet &&
      j.range === b.range
    ) {
      view.items = (j.items || [])
        .filter(item => this.permitted(b, item))
        .map(item => {
          const matches = this.matches(b, item).filter(v => !v.archived && this.permitted(b, v)),
            old = matches.length === 1 ? matches[0] : null;
          const exact = matches.some(
            v => v.key === item.key || (v.name === item.role && (v.scope || '') === item.scope)
          );
          return {
            ...item,
            persons: this.personLabels(item),
            previous: old
              ? {
                  id: old.id,
                  version: old.version,
                  name: old.name,
                  persons: this.personLabels(old),
                }
              : null,
            chooseTarget: b.type === 'project' && (!old || !exact) && !!j.previousSnapshotId,
            allowNew: !exact,
            matchingIds: matches.map(v => v.id),
          };
        });
      view.notes = j.notes;
    }
    return view;
  }
  edition(book, id, version) {
    const item = parse(
      this.db
        .prepare('SELECT payload FROM org_editions WHERE id=? AND version=?')
        .get(id, Number(version))
    );
    if (!item || item.bookId !== book.id || !this.permitted(book, item)) return null;
    if (item.teamRef && !this.edition(book, item.teamRef.id, item.teamRef.version)) return null;
    return item;
  }
  currentItems(book, bookVersion) {
    let entries = this.entries(book.id);
    if (bookVersion != null && Number(bookVersion) !== book.version) {
      const version = Number(bookVersion);
      if (
        !Number.isSafeInteger(version) ||
        version <= 0 ||
        version < (book.historyFromVersion ?? book.version) ||
        version > book.version
      )
        fail('这版名册未保存完整板块，可按具体分工编号和版本查阅', 409);
      const at = new Map();
      for (const row of this.db
        .prepare(
          'SELECT e.payload FROM org_editions e JOIN org_entries i ON i.id=e.id WHERE i.book=? ORDER BY i.rowid,e.version'
        )
        .iterate(book.id)) {
        const item = parse(row);
        if ((item.sinceBookVersion || 0) <= version) at.set(item.id, item);
      }
      entries = [...at.values()];
    }
    const records = entries.filter(item => !item.archived && this.permitted(book, item));
    const visible = new Map(records.map(item => [item.id, item]));
    function hasParents(item) {
      for (let parent = item.parentId; parent; parent = visible.get(parent).parentId)
        if (!visible.has(parent)) return false;
      return true;
    }
    return records.filter(hasParents);
  }
  pendingLeads(book) {
    return this.db
      .prepare(
        "SELECT payload FROM org_leads WHERE book=? AND json_extract(payload,'$.state')='pending'"
      )
      .all(book.id)
      .map(parse)
      .filter(v => this.permitted(book, v));
  }
  pending(books, includeDetails) {
    let count = 0;
    const reviews = [];
    for (const b of books) {
      const book = { id: b.id, name: b.name, type: b.type };
      for (const job of this.jobs(b.id).filter(j => j.status === 'review')) {
        for (const item of this.publicJob(b, job, true).items || []) {
          if (item.status !== 'pending') continue;
          count++;
          if (includeDetails) reviews.push({ book, jobId: job.id, item });
        }
      }
      for (const lead of this.pendingLeads(b)) {
        count++;
        if (includeDetails) reviews.push({ book, lead });
      }
    }
    return { pendingCount: count, ...(includeDetails ? { reviews } : {}) };
  }
  teamLeaders(items, day) {
    const leadPositions = new Map(
      items
        .filter(v => v.kind === 'position' && v.name === '负责人' && inDutyPeriod(v, day))
        .map(v => [v.id, v.parentId])
    );
    const leaders = new Map();
    for (const item of items) {
      const teamId = leadPositions.get(item.positionId);
      if (
        item.kind !== 'appointment' ||
        !teamId ||
        teamId !== item.parentId ||
        !inDutyPeriod(item, day)
      )
        continue;
      if (!leaders.has(teamId)) leaders.set(teamId, new Map());
      for (const p of this.personLabels(item, true)) leaders.get(teamId).set(p.id, p);
    }
    return Object.fromEntries([...leaders].map(([id, people]) => [id, [...people.values()]]));
  }
  view({
    bookId,
    id,
    version,
    bookVersion,
    type,
    personId,
    teamId,
    teamVersion,
    activeOn,
    pending,
    reviewJob,
    leadersOn,
    documents,
    includeDefault,
  } = {}) {
    if ([activeOn, leadersOn].some(day => day && !validDate(day))) fail('分工日期无效');
    const inPeriod = v => !activeOn || !roleKinds.includes(v.kind) || inDutyPeriod(v, activeOn);
    const books = this.books().filter(b => !type || b.type === type);
    if (personId) {
      const canonicalId = this.people.resolve(personId).id;
      return {
        items: books.flatMap(b => {
          const items = this.currentItems(b),
            byId = new Map(items.map(v => [v.id, v]));
          return items
            .filter(v => inPeriod(v) && this.personLabels(v).some(p => p.id === canonicalId))
            .map(v => ({
              bookId: b.id,
              bookName: b.name,
              type: b.type,
              id: v.id,
              version: v.version,
              kind: v.kind,
              name: byId.get(v.positionId)?.name || v.name,
              organizationName: byId.get(v.parentId)?.name,
              scope: v.scope,
              from: v.from,
              to: v.to,
              confirmedOn: v.confirmedOn,
              designation: v.designation,
            }));
        }),
      };
    }
    const summary = ['count', 'details'].includes(pending)
      ? this.pending(books, pending === 'details')
      : {};
    const leaderDay = leadersOn || activeOn || dateInZone();
    const companyOrganizations = () =>
      books
        .filter(b => b.type === 'company')
        .flatMap(b => {
          const items = this.currentItems(b),
            leaders = this.teamLeaders(items, leaderDay);
          return items
            .filter(n => n.kind === 'node' && !n.parentId)
            .map(n => ({
              bookId: b.id,
              id: n.id,
              name: n.name,
              leaders: leaders[n.id] || [],
            }));
        });
    if (!bookId && (type === 'company' || includeDefault === '1' || includeDefault === true)) {
      const firstCompany = books.find(b => b.type === 'company');
      if (firstCompany) bookId = firstCompany.id;
    }
    if (!bookId)
      return {
        books,
        ...summary,
        ...(pending ? { organizations: companyOrganizations() } : {}),
      };
    const book = this.book(bookId);
    const current = this.currentItems(book, bookVersion),
      all = current.filter(inPeriod);
    const history = this.jobs(bookId),
      jobs = history.filter((j, index) => index < 20 || j.id === reviewJob);
    const leads = this.pendingLeads(book);
    const byParent = Map.groupBy(
      all.filter(v => v.kind === 'duty'),
      v => v.parentId
    );
    const presented = (v, frozen = false, includeDocument = false) => {
      const company = book.type === 'company';
      const persons =
        frozen && v.peopleAtSave
          ? company
            ? this.withAvatars(v.peopleAtSave)
            : v.peopleAtSave
          : this.personLabels(v, company);
      const { documentLayout, ...record } = v;
      if (!documentLayout && (!includeDocument || company || v.kind !== 'node'))
        return { ...record, persons };
      if (frozen && !documentLayout && !bookVersion)
        return {
          ...record,
          persons,
          documentStatus: 'unavailable',
          documentNote:
            '此版本只保存了板块说明。完整正文需指定名册版本，可按分工编号回查当时人员。',
        };
      const rows =
        frozen && !bookVersion
          ? documentLayout
              .filter(slot => slot?.id)
              .map(slot => this.edition(book, slot.id, slot.version))
              .filter(row => row?.kind === 'duty' && row.parentId === v.id)
          : byParent.get(v.id) || [];
      const withPeople = rows.map(row => ({
        ...row,
        persons: frozen ? row.peopleAtSave || [] : this.personLabels(row),
      }));
      return {
        ...record,
        persons,
        documentMarkdown: composeDocument(v, withPeople),
        documentBookVersion: bookVersion ? Number(bookVersion) : frozen ? null : book.version,
      };
    };
    const source = this.store.getSource(book.sourceId || ''),
      snapshotId = source?.snapshotId;
    const out = {
      books,
      book,
      leads,
      ...summary,
      items: all.map(v => presented(v, Boolean(bookVersion), documents === '1')),
      jobs: jobs.map(j => this.publicJob(book, j, true)),
      ...(book.type === 'company'
        ? {
            teamLeaders: this.teamLeaders(current, leaderDay),
            organizations: companyOrganizations(),
          }
        : {}),
      followSource:
        book.type === 'project' && this.active(book.sourceId, snapshotId)
          ? { snapshotId, confirmed: book.acceptedSource === sourceScope(book) }
          : null,
    };
    if (id) {
      const item = bookVersion
        ? all.find(v => v.id === id && (!version || v.version === Number(version)))
        : version
          ? this.edition(book, id, version)
          : all.find(v => v.id === id);
      if (!item || item.bookId !== bookId || !this.permitted(book, item))
        fail('这版分工当前不可读取', 404);
      out.item = presented(item, Boolean(version || bookVersion), true);
      if (book.type === 'project' && item.kind === 'duty')
        out.item.persons = rosterNames(this, book)(item, out.item.persons);
      if (version && teamId && teamVersion) {
        const parent = teamId === item.parentId && this.edition(book, teamId, teamVersion);
        if (!parent || parent.kind !== 'node' || parent.archived)
          fail('引用时的团队版本当前不可读取', 404);
        out.citedTeam = { id: parent.id, version: parent.version, name: parent.name };
      }
    }
    return out;
  }
  configure(input, previous) {
    const type = previous?.type || input.type;
    if (!['company', 'project'].includes(type)) fail('请选择公司组织或项目分工');
    const sourceId = plain(input.sourceId) || null,
      sheet = plain(input.sheet),
      range = plain(input.range).toUpperCase();
    if (
      sourceId &&
      (!this.registry.inScope(sourceId) ||
        !['document', 'manual'].includes(this.store.getSource(sourceId)?.kind))
    )
      fail('请选择已登记的文档或人工材料');
    if ((range && !sheet) || (sheet && !sourceId)) fail('请先选择名册来源和工作表');
    rectangle(range);
    const knowledgeSourceIds = input.knowledgeSourceIds || [];
    if (
      !Array.isArray(knowledgeSourceIds) ||
      knowledgeSourceIds.some(id => !this.store.getSource(id) || !this.registry.inScope(id))
    )
      fail('业务资料须从资料目录选择');
    const ontologyObjectId =
      input.ontologyObjectId === undefined ? previous?.ontologyObjectId : input.ontologyObjectId;
    if (ontologyObjectId && (type !== 'project' || !input.ontologyId || !validId(ontologyObjectId)))
      fail('请选择所关联本体中的活动对象');
    if (
      ontologyObjectId &&
      this.books().some(
        b =>
          b.id !== previous?.id &&
          b.ontologyId === input.ontologyId &&
          b.ontologyObjectId === ontologyObjectId
      )
    )
      fail('本届活动已关联项目名册', 409);
    if (
      (input.ontologyId && !validId(input.ontologyId)) ||
      (input.projectId && !validId(input.projectId))
    )
      fail('关联范围编号无效');
    const book = {
      ...previous,
      id: previous?.id || 'org-' + randomUUID(),
      name: label(input.name, '名册名称'),
      type,
      ontologyId: input.ontologyId || null,
      ontologyObjectId: ontologyObjectId || null,
      projectId: input.projectId || null,
      knowledgeSourceIds: [...new Set(knowledgeSourceIds)],
      sourceId,
      sheet,
      range,
      follow: type === 'project' && !!sourceId && !!input.follow,
      version: previous?.version || 0,
    };
    if (previous && sourceScope(previous) !== sourceScope(book)) {
      delete book.acceptedSource;
      delete book.followSnapshotId;
    }
    if (input.followFromSnapshot) {
      if (
        !previous ||
        !book.follow ||
        sourceScope(previous) !== sourceScope(book) ||
        !this.currentItems(previous).some(v => v.kind === 'duty')
      )
        fail('请先核对这份来源对应的项目分工', 409);
      const current = this.store.getSource(sourceId)?.snapshotId;
      if (current !== input.followFromSnapshot) fail('原表已有新版，请刷新后重新核对', 409);
      rosterReading(this, book);
      book.acceptedSource = sourceScope(book);
      book.followSnapshotId = current;
    }
    return book;
  }
  command(input, { actor = 'human' } = {}) {
    if (actor !== 'human') fail('修改名册、分工和采纳建议须由维护者操作', 403);
    if (!validId(input.operationId)) fail('操作缺少有效编号');
    const hash = sha(canonical(input));
    return this.transaction(() => {
      const prior = this.db
        .prepare('SELECT * FROM org_operations WHERE id=?')
        .get(input.operationId);
      if (prior) {
        if (prior.fingerprint !== hash) fail('同一操作编号已用于其他修改', 409);
        return parse(prior);
      }
      let b = input.action === 'create' ? this.configure(input) : this.book(input.bookId);
      if (input.action !== 'create' && input.version !== b.version)
        fail('名册已更新，请刷新后核对再保存', 409);
      let item = null,
        grouping = null,
        changed = true;
      if (input.action === 'configure') b = this.configure(input, b);
      else if (input.action === 'create' && input.createRoot === true)
        item = this.edit(b, { kind: 'node', name: b.name });
      else if (input.action === 'entry') item = this.edit(b, { ...input, leadEvidence: undefined });
      else if (input.action === 'saveProjectDocument') {
        ({ item, changed } = this.saveProjectDocument(b, input));
      } else if (input.action === 'groupMembers') grouping = this.groupMembers(b, input);
      else if (input.action === 'resolveLead') {
        const lead = parse(
          this.db
            .prepare('SELECT payload FROM org_leads WHERE id=? AND book=?')
            .get(input.leadId || '', b.id)
        );
        if (!lead || lead.state !== 'pending' || !this.permitted(b, lead))
          fail('这条线索已处理或原文权限发生变化', 409);
        if (input.decision === 'accept') {
          if (
            !plain(input.reason) ||
            !input.people?.length ||
            input.kind === 'node' ||
            input.kind === 'position'
          )
            fail('请核对人员、分工及人工依据');
          item = this.edit(b, { ...input, id: undefined, leadEvidence: lead.evidence });
          lead.target = { id: item.id, version: item.version };
        } else if (input.decision !== 'keep') fail('请选择采纳或保留线索');
        lead.state = input.decision;
        lead.decisionReason = plain(input.reason);
        lead.updatedAt = now();
        this.db
          .prepare('UPDATE org_leads SET payload=? WHERE id=?')
          .run(JSON.stringify(lead), lead.id);
      } else if (input.action === 'archive') {
        const old = this.entries(b.id).find(v => v.id === input.id && !v.archived);
        if (!old) fail('目录或分工不存在', 404);
        const dependents = this.entries(b.id).filter(
          v => !v.archived && (v.parentId === old.id || v.positionId === old.id)
        );
        const defaultLead =
          old.kind === 'node' &&
          dependents.length === 1 &&
          dependents[0].defaultDepartmentLead &&
          dependents[0].version === 1
            ? dependents[0]
            : null;
        if (dependents.length && !defaultLead) fail('请先移动目录中的下级和分工', 409);
        if (defaultLead) this.saveEntry(b, { ...defaultLead, archived: true, human: true });
        item = this.saveEntry(b, { ...old, archived: true, human: true });
      } else if (input.action === 'decide') this.decide(b, input);
      else if (input.action === 'acceptReviewed') {
        const j = this.job(input.jobId);
        if (
          b.type !== 'project' ||
          j.bookId !== b.id ||
          j.status !== 'review' ||
          rosterReading(this, b).revision !== j.revision
        )
          fail('名册或原文已变化，请按当前版本核对', 409);
        let accepted = 0;
        for (const i of j.items) {
          if (i.status === 'pending' && this.canAuto(b, j, i)) {
            this.accept(b, j, i, { reason: '维护者确认已核对分工' });
            accepted++;
          }
        }
        if (!accepted) fail('剩余建议需要逐项核对', 409);
        b.acceptedSource = sourceScope(b);
        b.followSnapshotId = j.snapshotId;
        this.jobState(j);
        this.saveJob(j);
      } else if (input.action !== 'create') fail('未知的人员组织操作');
      if (changed && (!grouping || grouping.added || grouping.ended || grouping.grouped))
        this.touch(b);
      const result = {
        bookId: b.id,
        version: b.version,
        itemId: item?.id || null,
        ...(grouping ? { grouping } : {}),
      };
      this.db
        .prepare('INSERT INTO org_operations VALUES(?,?,?)')
        .run(input.operationId, hash, JSON.stringify(result));
      return result;
    });
  }
  saveProjectDocument(b, { id, markdown, basis }) {
    if (b.type !== 'project' || typeof markdown !== 'string' || markdown.length > 150000)
      fail('请提交有效的项目分工正文');
    const visible = this.currentItems(b),
      node = visible.find(v => v.id === id && v.kind === 'node');
    if (!node) fail('这个项目板块当前不可编辑', 404);
    const rows = visible
      .filter(v => v.kind === 'duty' && v.parentId === id)
      .map(row => ({ ...row, persons: this.personLabels(row) }));
    if (basis !== documentBasis(node, rows)) fail('板块或分工已有更新，请刷新后再保存', 409);
    if (markdown === composeDocument(node, rows)) return { item: node, changed: false };

    const parts = parseProjectDocument(markdown, rows);
    const assignments = parts.filter(part => typeof part !== 'string');
    const unused = new Map(rows.map(row => [row.id, row]));
    const match = (part, row) => {
      part.old = row;
      unused.delete(row.id);
    };
    for (const part of assignments) {
      label(part.name, '角色名称');
      if (part.scope.length > 220 || part.unresolved.some(v => v.length > 220))
        fail('分工范围或人员名称过长');
      part.people = this.peopleIds(part.people);
      const exact = [...unused.values()].filter(
        row => row.name === part.name && (row.scope || '') === part.scope
      );
      const samePeople = exact.find(
        row => canonical(row.persons.map(p => p.id)) === canonical(part.people)
      );
      if (exact.length) match(part, samePeople || exact[0]);
    }
    const unmatched = assignments.filter(part => !part.old);
    const sameRole = (part, row) =>
      row.name === part.name ||
      (part.people.length &&
        (row.scope || '') === part.scope &&
        canonical(row.persons.map(p => p.id)) === canonical(part.people));
    for (const part of unmatched) {
      // Retain a stable reference on an unambiguous move or rename, including source-cell and knowledge links.
      const eligible = [...unused.values()].filter(row => sameRole(part, row));
      if (
        eligible.length === 1 &&
        unmatched.filter(other => sameRole(other, eligible[0])).length === 1
      )
        match(part, eligible[0]);
    }
    for (const [scope, group] of Map.groupBy(assignments, part => part.scope)) {
      if (
        !scope ||
        group.length < 2 ||
        group.some(part => !part.old) ||
        group.slice(0, -1).some(part => part.body)
      )
        continue;
      const oldNote = projectMarkdown(group[0].old.markdown).body;
      if (!oldNote || !group.every(part => projectMarkdown(part.old.markdown).body === oldNote))
        continue;
      for (const part of group.slice(0, -1)) {
        part.body = group.at(-1).body;
        part.hideNote = true;
      }
    }
    const intro = [],
      layout = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        (layout.length ? layout : intro).push(part);
        continue;
      }
      const old = part.old;
      const previous = projectMarkdown(old?.markdown);
      const rosterChanged =
        !old ||
        part.name !== old.name ||
        part.scope !== (old.scope || '') ||
        canonical(part.people) !== canonical(old.persons.map(p => p.id)) ||
        canonical(part.unresolved) !== canonical(old.unresolved || []);
      let row = old;
      if (rosterChanged || part.body !== previous.body) {
        const { persons, ...stored } = old || {};
        row = this.saveEntry(b, {
          ...stored,
          id: old?.id || 'org-item-' + randomUUID(),
          parentId: id,
          kind: 'duty',
          name: part.name,
          scope: part.scope,
          people: part.people,
          unresolved: part.unresolved,
          markdown:
            part.body === previous.body
              ? old?.markdown || ''
              : [part.body, previous.appendix].filter(Boolean).join('\n\n'),
          human: true,
          manualRoster: rosterChanged || !!old?.manualRoster,
          updatedBy: 'human',
        });
      }
      layout.push({
        id: row.id,
        version: row.version,
        ...(part.hideNote ? { hideNote: true } : {}),
        ...(part.marker ? { marker: part.marker } : {}),
        ...(part.separator ? { separator: part.separator } : {}),
      });
    }
    for (const { persons, ...row } of unused.values())
      this.saveEntry(b, {
        ...row,
        archived: true,
        human: true,
        manualRoster: true,
        updatedBy: 'human',
      });
    const note = projectMarkdown(node.markdown),
      introText = intro.join('\n\n');
    const item = this.saveEntry(b, {
      ...node,
      markdown:
        introText === note.body
          ? node.markdown
          : [introText, note.appendix].filter(Boolean).join('\n\n'),
      documentLayout: layout,
      human: true,
      updatedBy: 'human',
    });
    return { item, changed: true };
  }
  edit(b, input) {
    const entries = this.entries(b.id),
      old = entries.find(v => v.id === input.id),
      kind = old?.kind || input.kind;
    if (input.id && (!old || old.archived || !this.permitted(b, old)))
      fail('请在当前名册中编辑可用记录', 404);
    if (
      ![
        'node',
        ...(b.type === 'project' ? ['duty'] : ['membership', 'position', 'appointment']),
      ].includes(kind)
    )
      fail('记录类型与名册不符');
    const parentId = input.parentId || null,
      parent = entries.find(v => v.id === parentId && !v.archived && this.permitted(b, v));
    if ((parentId && parent?.kind !== 'node') || (kind !== 'node' && !parentId))
      fail('请选择本名册中的上级目录');
    let ancestor = parent;
    while (ancestor) {
      if (ancestor.id === old?.id) fail('上级不能是自己或自己的下级');
      ancestor = entries.find(v => v.id === ancestor.parentId);
    }
    if (
      b.type === 'project' &&
      kind === 'node' &&
      parent &&
      (parent.parentId ||
        (old && entries.some(v => v.parentId === old.id && !v.archived && v.kind === 'node')))
    )
      fail('项目目录最多两级');
    const name = label(input.name, '名称'),
      scope = plain(input.scope);
    if (
      entries.some(
        v =>
          v.id !== old?.id &&
          !v.archived &&
          v.parentId === parentId &&
          v.kind === kind &&
          v.name === name &&
          (v.scope || '') === scope &&
          ['node', 'position'].includes(kind)
      )
    )
      fail('同一上级下已有这个目录', 409);
    const term = designations[kind],
      from = input.from || null,
      to = input.to || null;
    const confirmedOn = term && !from ? (input.confirmedOn ?? old?.confirmedOn) || null : null;
    const start = from || confirmedOn;
    if ((start && !validDate(start)) || (to && !validDate(to)) || (start && to && start > to))
      fail('请填写有效日期，最后有效日应在生效日或确认日当天或之后');
    const designation = term ? (input.designation ?? old?.designation) || '' : '';
    const decisionReason = term ? plain(input.reason ?? old?.decisionReason) : '';
    if (designation && !term.includes(designation)) fail('请选择有效的组织归属或任职方式');
    if (designation && !decisionReason && !old?.evidence?.length && !input.leadEvidence?.length)
      fail('请填写主部门或任职方式的核对依据');
    const markdown = String(input.markdown || '');
    if (markdown.length > 150000) fail('说明过长');
    const people = ['node', 'position'].includes(kind) ? [] : this.peopleIds(input.people || []);
    let positionId = null;
    if (term) {
      if (!start || !people.length) fail('请选择人员并登记生效日或确认日');
      if (kind === 'appointment' && input.withinDepartment) {
        const allowed = new Set(
          this.currentItems(b)
            .filter(v => {
              if (v.kind !== 'membership' || !inDutyPeriod(v, input.memberDay || start))
                return false;
              for (
                let node = entries.find(n => n.id === v.parentId);
                node;
                node = entries.find(n => n.id === node.parentId)
              )
                if (node.id === parentId) return true;
              return false;
            })
            .flatMap(v => this.peopleIds(v.people || []))
        );
        if (
          people.some(
            id => !allowed.has(id) && !old?.people?.some(p => this.people.resolve(p).id === id)
          )
        )
          fail('请先把人员添加到当前部门', 409);
      }
      if (kind === 'appointment')
        positionId = this.position(b, parentId, name, input.positionId || old?.positionId);
      this.checkTerms(b, {
        id: old?.id,
        kind,
        parentId,
        positionId,
        people,
        from,
        confirmedOn,
        to,
        designation,
      });
    }
    const ontologyObjectId =
      input.ontologyObjectId === undefined ? old?.ontologyObjectId : input.ontologyObjectId;
    if (
      ontologyObjectId &&
      (kind !== 'node' ||
        !b.ontologyId ||
        (b.type === 'project' && !b.ontologyObjectId) ||
        !validId(ontologyObjectId))
    )
      fail('请选择所关联本体中的业务团队');
    const manualRoster =
      old?.manualRoster ||
      !old ||
      canonical([name, scope, people, from, confirmedOn, to, designation]) !==
        canonical([
          old.name,
          old.scope || '',
          old.people || [],
          old.from || null,
          old.confirmedOn || null,
          old.to || null,
          old.designation || '',
        ]);
    return this.saveEntry(b, {
      ...old,
      id: old?.id || 'org-item-' + randomUUID(),
      kind,
      parentId,
      positionId,
      name,
      scope,
      markdown,
      people,
      from,
      to,
      human: true,
      manualRoster,
      ontologyObjectId: ontologyObjectId || null,
      ...(term ? { confirmedOn, designation, decisionReason } : {}),
      ...(kind === 'membership' && input.pendingTeam !== undefined
        ? { pendingTeam: input.pendingTeam === true }
        : {}),
      ...(manualRoster ? { unresolved: [] } : {}),
      ...(input.leadEvidence ? { evidence: input.leadEvidence } : {}),
      updatedBy: 'human',
    });
  }
  groupMembers(
    b,
    { sourceNodeId, selectedOn, effectiveOn, mode, assignments, reason, withinDepartment = false }
  ) {
    if (
      b.type !== 'company' ||
      !['add', 'move'].includes(mode) ||
      !validDate(selectedOn) ||
      !validDate(effectiveOn) ||
      !Array.isArray(assignments) ||
      !assignments.length ||
      assignments.length > 300
    )
      fail('请选择公司组织、人员和有效的生效日');
    if (withinDepartment && mode !== 'move') fail('部门内分组请使用调组');
    const entries = this.currentItems(b),
      nodes = new Map(entries.filter(v => v.kind === 'node').map(v => [v.id, v]));
    const memberships = entries.filter(v => v.kind === 'membership');
    function within(nodeId) {
      for (let node = nodes.get(nodeId); node; node = nodes.get(node.parentId))
        if (node.id === sourceNodeId) return true;
      return false;
    }
    const sources = new Map(
      memberships
        .filter(
          v =>
            (withinDepartment ? within(v.parentId) : v.parentId === sourceNodeId) &&
            inDutyPeriod(v, selectedOn)
        )
        .map(v => [v.id, v])
    );
    if (!nodes.has(sourceNodeId)) fail('来源组织已变化，请刷新名册', 409);
    const existing = new Map();
    for (const v of memberships.filter(v => inDutyPeriod(v, effectiveOn))) {
      for (const p of this.personLabels(v)) existing.set(p.id + '\0' + v.parentId, v);
    }
    const previousDay = new Date(Date.parse(effectiveOn + 'T00:00:00Z') - 86400000)
      .toISOString()
      .slice(0, 10);
    const seen = new Set(),
      ending = new Map(),
      statusChanges = new Map(),
      joining = [];
    let kept = 0;
    for (const assignment of assignments) {
      if (!validId(assignment?.personId) || !validId(assignment.membershipId))
        fail('请选择当前组织中有效的成员归属');
      const { personId, membershipId, targetId } = assignment,
        member = sources.get(membershipId),
        target = nodes.get(targetId);
      if (
        !target ||
        !inDutyPeriod(target, effectiveOn) ||
        (withinDepartment ? !within(targetId) : targetId === sourceNodeId)
      )
        fail('请选择可用的目标组织');
      const pendingTeam = assignment.pendingTeam === true;
      if (pendingTeam && (!withinDepartment || targetId !== sourceNodeId))
        fail('未分配成员须留在当前部门');
      const person = this.people.resolve(personId);
      if (
        seen.has(person.id) ||
        !member ||
        !this.personLabels(member).some(p => p.id === person.id)
      )
        fail('成员归属已变化，或同一个人被分配到多个目标，请重新核对', 409);
      seen.add(person.id);
      if (mode === 'move' && targetId !== member.parentId) {
        if (
          !validDate(previousDay) ||
          !inDutyPeriod(member, effectiveOn) ||
          (!inDutyPeriod(member, previousDay) &&
            !(withinDepartment && dutyStart(member) === effectiveOn))
        )
          fail(person.name + ' 的原归属在调组生效日前后不连续，请核对日期', 409);
        if (!ending.has(member)) ending.set(member, new Set());
        ending.get(member).add(person.id);
      }
      const current = existing.get(person.id + '\0' + targetId);
      if (current) {
        if (
          withinDepartment &&
          targetId === sourceNodeId &&
          (current.pendingTeam !== false) !== pendingTeam
        ) {
          if (!statusChanges.has(current)) statusChanges.set(current, new Set());
          statusChanges.get(current).add(person.id);
        } else kept++;
      } else
        joining.push({ person, targetId, pendingTeam: withinDepartment ? pendingTeam : undefined });
    }
    const note = plain(reason).slice(0, 1500);
    for (const member of new Set([...ending.keys(), ...statusChanges.keys()])) {
      const moved = ending.get(member) || new Set(),
        changed = statusChanges.get(member) || new Set();
      const retained = this.peopleIds(member.people).filter(
        id => !moved.has(id) && !changed.has(id)
      );
      if (retained.length)
        this.saveEntry(b, {
          ...member,
          people: retained,
          human: true,
          manualRoster: true,
          updatedBy: 'human',
        });
      if (moved.size)
        this.saveEntry(b, {
          ...member,
          id: retained.length ? 'org-item-' + randomUUID() : member.id,
          people: [...moved],
          ...(retained.length ? { key: undefined } : {}),
          ...(withinDepartment && dutyStart(member) === effectiveOn
            ? { archived: true }
            : { to: previousDay }),
          ...(note ? { endReason: note } : {}),
          human: true,
          manualRoster: true,
          updatedBy: 'human',
        });
      if (changed.size)
        this.saveEntry(b, {
          ...member,
          id: moved.size || retained.length ? 'org-item-' + randomUUID() : member.id,
          ...(moved.size || retained.length ? { key: undefined } : {}),
          people: [...changed],
          pendingTeam: member.pendingTeam === false,
          human: true,
          manualRoster: true,
          updatedBy: 'human',
        });
    }
    for (const { person, targetId, pendingTeam } of joining) {
      try {
        this.edit(b, {
          kind: 'membership',
          parentId: targetId,
          name: '成员归属',
          people: [person.id],
          from: effectiveOn,
          reason: note,
          pendingTeam,
        });
      } catch (error) {
        if (error.status === 409)
          fail(
            person.name + ' 在「' + nodes.get(targetId).name + '」已有重叠的归属，请核对生效日',
            409
          );
        throw error;
      }
    }
    const grouped = [...statusChanges.values()].reduce((total, v) => total + v.size, 0);
    return {
      added: joining.length,
      ended: mode === 'move' ? [...ending.values()].reduce((total, v) => total + v.size, 0) : 0,
      kept,
      ...(grouped ? { grouped } : {}),
    };
  }
  position(b, parentId, name, id, { defaultDepartmentLead = false } = {}) {
    const entries = this.entries(b.id),
      existing = id
        ? entries.find(v => v.id === id)
        : entries.find(
            v => v.kind === 'position' && v.parentId === parentId && v.name === name && !v.archived
          );
    if (
      id &&
      (!existing ||
        existing.archived ||
        existing.parentId !== parentId ||
        existing.kind !== 'position')
    )
      fail('岗位与所选组织不符');
    return (
      existing?.id ||
      this.saveEntry(b, {
        id: 'org-item-' + randomUUID(),
        kind: 'position',
        parentId,
        name,
        people: [],
        markdown: '',
        human: true,
        ...(defaultDepartmentLead ? { defaultDepartmentLead: true } : {}),
      }).id
    );
  }
  checkTerms(b, item) {
    const people = new Set(item.people);
    const primary = item.kind === 'membership' && item.designation === 'primary';
    const overlapping = this.entries(b.id).filter(
      v =>
        !v.archived &&
        v.id !== item.id &&
        v.kind === item.kind &&
        (v.parentId === item.parentId || (primary && v.designation === 'primary')) &&
        v.people.some(id => people.has(this.people.resolve(id).id)) &&
        periodsOverlap(item, v)
    );
    if (
      overlapping.some(
        v =>
          v.parentId === item.parentId &&
          (item.kind === 'membership' || v.positionId === item.positionId)
      )
    )
      fail('同一人员在这个组织的相同任职或归属期间重叠', 409);
    if (primary && overlapping.some(v => v.designation === 'primary'))
      fail('同一家公司的同一时段只能标一个主部门', 409);
  }
  prepare({ bookId, retry = false }) {
    const b = this.book(bookId);
    const following = b.type === 'project' && b.follow && b.acceptedSource === sourceScope(b);
    const reading = rosterReading(this, b, { resolve: true, allowEmpty: following });
    const id = 'roster-' + sha(canonical([bookId, reading.revision])).slice(0, 42);
    const existing = parse(this.db.prepare('SELECT payload FROM org_jobs WHERE id=?').get(id));
    if (existing && finished.includes(existing.status)) return { job: this.publicJob(b, existing) };
    if (following && b.followSnapshotId === reading.snapshotId)
      return { job: { id, bookId, status: 'unchanged', snapshotId: reading.snapshotId, total: 0 } };
    if (existing && !retry && existing.status === 'failed')
      return { job: this.publicJob(b, existing) };
    const entries = this.entries(bookId).filter(v => !v.archived && this.permitted(b, v));
    const prior =
      following &&
      (b.followSnapshotId ||
        this.jobs(bookId).find(
          j =>
            j.sourceId === b.sourceId &&
            j.sheet === b.sheet &&
            j.range === b.range &&
            j.items?.some(i => i.status === 'accepted')
        )?.snapshotId);
    const changes =
      prior && prior !== reading.snapshotId && this.active(b.sourceId, prior)
        ? rosterChanges(rosterReading(this, b, { snapshotId: prior, allowEmpty: true }), reading)
        : null;
    const job = {
      id,
      bookId,
      sourceId: b.sourceId,
      sheet: b.sheet,
      range: b.range,
      snapshotId: reading.snapshotId,
      revision: reading.revision,
      createdAt: existing?.createdAt || now(),
      basis: Object.fromEntries(entries.map(v => [v.id, v.version])),
      attempt: randomUUID(),
      status: 'running',
    };
    if (prior && prior !== reading.snapshotId) {
      job.previousSnapshotId = prior;
      job.changes = changes;
    }
    if (following && ((changes && !changes.refs.length) || !reading.rows.length)) {
      job.status = reading.rows.length ? 'unchanged' : 'empty';
      job.finishedAt = now();
      job.notes = reading.rows.length
        ? '所选范围的分工原文与人员均未变化。'
        : '所选范围本版没有可读分工，已有记录保留。';
      this.transaction(() => {
        this.saveJob(job);
        b.followSnapshotId = reading.snapshotId;
        this.touch(b);
      });
      return { job: this.publicJob(b, job) };
    }
    this.saveJob(job);
    return {
      job: { ...this.publicJob(b, job), attempt: job.attempt },
      book: b,
      reading,
      changes,
      existing: entries
        .filter(v => roleKinds.includes(v.kind))
        .map(({ id, key, name, scope, parentId, people, markdown, evidence }) => ({
          id,
          key,
          name,
          scope,
          parent: entries.find(n => n.id === parentId)?.name,
          people,
          markdown,
          anchor: evidence?.[0]?.ref,
        })),
    };
  }
  finish(input) {
    return this.transaction(() => {
      const j = this.job(input.id),
        b = this.book(j.bookId);
      if (j.status !== 'running' || j.attempt !== input.attempt)
        fail('这次执行已结束或已有更新的重试', 409);
      if (input.error) {
        j.status = 'failed';
        j.error = plain(input.error).slice(0, 450);
        return this.publicJob(b, this.saveJob(j));
      }
      const reading = rosterReading(this, b);
      if (reading.revision !== j.revision) fail('原文、人员或授权范围已变化，请重新生成', 409);
      const draft = verifyRosterDraft(reading, input.items);
      if (
        !Array.isArray(input.verdicts) ||
        input.verdicts.length !== draft.length ||
        input.verdicts.some(v => !v || typeof v.pass !== 'boolean' || !plain(v.reason))
      )
        fail('每项建议都需要独立审查', 422);
      const changed = j.changes && new Set(j.changes.refs);
      j.items = draft
        .map((v, i) => ({ ...v, verdict: input.verdicts[i], status: 'pending' }))
        .filter(item => !changed || item.evidence.some(e => changed.has(e.ref)));
      j.notes = [
        plain(input.notes),
        j.changes?.removed.length
          ? '新版移除原格 ' + j.changes.removed.join('、') + '，已有分工保留。'
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      j.model = input.model;
      j.models = input.models;
      j.finishedAt = now();
      j.status = j.items.length ? 'review' : 'empty';
      if (b.type === 'project' && b.follow && b.acceptedSource === sourceScope(b)) {
        if (j.previousSnapshotId)
          for (const item of j.items) {
            if (this.canAuto(b, j, item)) this.accept(b, j, item);
          }
        b.followSnapshotId = j.snapshotId;
        this.touch(b);
      }
      this.jobState(j);
      this.saveJob(j);
      return this.publicJob(b, j);
    });
  }
  jobState(j) {
    if (j.items?.length) j.status = j.items.some(i => i.status === 'pending') ? 'review' : 'saved';
  }
  matches(b, item) {
    const entries = this.entries(b.id),
      roles = entries.filter(v => roleKinds.includes(v.kind));
    const exact = roles.find(v => v.key === item.key);
    if (exact) return [exact];
    const pathMatches = v => {
      const parent = entries.find(n => n.id === v.parentId),
        section = parent && entries.find(n => n.id === parent.parentId);
      return item.unit
        ? parent?.name === item.unit && section?.name === item.section
        : parent?.name === item.section;
    };
    const semantic = roles.filter(
      v => v.name === item.role && (v.scope || '') === item.scope && pathMatches(v)
    );
    if (semantic.length) return semantic;
    const anchor = item.evidence[0];
    return roles.filter(
      v =>
        (v.evidence?.[0]?.sourceId === anchor.sourceId && v.evidence[0].ref === anchor.ref) ||
        (v.manualRoster && linksOriginalCell(v.markdown, anchor))
    );
  }
  target(b, item) {
    return this.matches(b, item)[0];
  }
  canAuto(b, j, item) {
    const matches = this.matches(b, item),
      old = matches[0];
    if (matches.length > 1 || (j.previousSnapshotId && (!j.changes || j.changes.structureChanged)))
      return false;
    if (!old && j.changes?.occupied.includes(item.evidence[0].ref)) return false;
    if (
      !old &&
      this.entries(b.id).some(
        v =>
          roleKinds.includes(v.kind) &&
          v.evidence?.[0]?.ref === item.evidence[0].ref &&
          v.evidence[0].sourceId === item.evidence[0].sourceId
      )
    )
      return false;
    return (
      item.verdict.pass &&
      !item.unresolved.length &&
      item.people.length > 0 &&
      (!old ||
        (old.key === item.key &&
          !old.manualRoster &&
          !old.archived &&
          old.version === j.basis[old.id]))
    );
  }
  ensureNode(b, name, parentId, evidence) {
    if (!name) return parentId;
    const key = sha(canonical(['roster-node', b.id, parentId, name]));
    const entries = this.entries(b.id);
    const old = entries.find(
      v =>
        v.kind === 'node' &&
        (v.key === key || (!v.archived && v.name === name && v.parentId === parentId))
    );
    if (old?.archived) fail('原目录已由维护者移除，请先核对位置', 409);
    if (old) return old.id;
    return this.saveEntry(b, {
      id: 'org-item-' + randomUUID(),
      kind: 'node',
      key,
      name,
      parentId,
      markdown: '',
      human: false,
      evidence,
    }).id;
  }
  accept(
    b,
    j,
    item,
    {
      personIds,
      parentId,
      kind,
      from,
      to,
      reason,
      expectedEntryVersion,
      targetId,
      separate = false,
    } = {}
  ) {
    const matches = this.matches(b, item),
      entries = this.entries(b.id);
    let old = matches[0];
    if (separate) {
      if (
        b.type !== 'project' ||
        !j.previousSnapshotId ||
        targetId ||
        matches.some(
          v => v.key === item.key || (v.name === item.role && (v.scope || '') === item.scope)
        )
      )
        fail('请先核对同一项分工的现有记录', 409);
      old = null;
    } else if (targetId) {
      const target = entries.find(
        v => v.id === targetId && v.kind === 'duty' && !v.archived && this.permitted(b, v)
      );
      if (
        b.type !== 'project' ||
        !target ||
        !j.basis[targetId] ||
        (matches.length && !matches.some(v => v.id === targetId)) ||
        j.items.some(i => i !== item && i.acceptedId === targetId)
      )
        fail('请重新核对这项建议对应的已有分工', 409);
      old = target;
    } else if (matches.length > 1) fail('同一范围有多项分工，请先选择对应记录', 409);
    if (
      old &&
      (old.archived || (old.version !== j.basis[old.id] && old.version !== expectedEntryVersion))
    )
      fail('这项分工在生成后已修改，请保留原值或重新核对', 409);
    let parent = parentId || old?.parentId;
    if (
      parent &&
      !entries.some(
        v => v.id === parent && v.kind === 'node' && !v.archived && this.permitted(b, v)
      )
    )
      fail('上级目录已变化', 409);
    if (!parent) {
      parent = this.ensureNode(b, item.section, null, item.evidence);
      parent = this.ensureNode(b, item.unit, parent, item.evidence);
    }
    const people = personIds ? this.peopleIds(personIds) : this.peopleIds(item.people);
    if (!people.length || (item.unresolved.length && !personIds))
      fail('请先核实姓名并选择共享人员', 409);
    const formal = b.type === 'company';
    if (formal && (!['appointment', 'membership'].includes(kind) || !validDate(from)))
      fail('正式归属或任职须确认类型与生效日');
    if (to && (!validDate(to) || (from && from > to))) fail('结束日期有误');
    const positionId =
      formal && kind === 'appointment'
        ? this.position(b, parent, item.role, old?.positionId)
        : null;
    if (formal)
      this.checkTerms(b, {
        id: old?.id,
        kind,
        parentId: parent,
        positionId,
        people,
        from,
        to,
        designation: old?.designation,
      });
    const keepName = old && (targetId || old.manualRoster);
    const saved = this.saveEntry(b, {
      ...old,
      positionId,
      id: old?.id || 'org-item-' + randomUUID(),
      key: item.key,
      kind: formal ? kind : 'duty',
      name: keepName ? old.name : item.role,
      scope: keepName ? old.scope : item.scope,
      parentId: parent,
      people,
      markdown: old?.markdown || '',
      from: from || old?.from || null,
      to: to || old?.to || null,
      ...(from ? { confirmedOn: null } : {}),
      manualRoster: !!personIds || !!old?.manualRoster,
      human: !!old?.human,
      evidence: item.evidence,
      updatedBy: reason ? 'human' : 'agent',
      decisionReason: reason || '',
      jobId: j.id,
    });
    item.status = 'accepted';
    item.acceptedId = saved.id;
  }
  decide(b, input) {
    const j = this.job(input.jobId);
    if (j.bookId !== b.id || j.status !== 'review') fail('此任务没有可处理的分工', 409);
    const item = j.items.find(v => v.key === input.key && v.status === 'pending');
    if (!item) fail('建议已经处理或不存在', 409);
    if (input.decision === 'keep') {
      item.status = 'kept';
      item.reason = plain(input.reason) || '维护者保留原值';
    } else if (input.decision === 'accept') {
      if (rosterReading(this, b).revision !== j.revision || !this.permitted(b, item))
        fail('原文或权限已变化，请重新生成', 409);
      if (
        (!item.verdict.pass ||
          item.unresolved.length ||
          !item.people.length ||
          b.type === 'company') &&
        !plain(input.reason)
      )
        fail('请填写这次人工核对的依据');
      this.accept(b, j, item, { ...input, reason: plain(input.reason) || '维护者确认' });
      b.acceptedSource = sourceScope(b);
      b.followSnapshotId = j.snapshotId;
    } else fail('请选择采纳或保留原值');
    this.jobState(j);
    this.saveJob(j);
  }
  leadBlock(b, e) {
    const inBook = e.directoryBookId
      ? e.directoryBookId === b.id
      : [b.sourceId, ...b.knowledgeSourceIds].includes(e.sourceId);
    if (!inBook || !this.active(e.sourceId, e.snapshotId)) return null;
    if (!this.store.versions(e.sourceId).some(v => v.snapshotId === e.snapshotId)) return null;
    const source = this.store.getSource(e.sourceId),
      snapshot = this.store.readSnapshot(e.snapshotId);
    if (b.sourceId === source.id && (b.sheet || b.range)) return null;
    const range = source.kind === 'chat' ? this.registry.effective(source.id).range : null;
    return savedBlocks(source, snapshot, range, this.registry.referenceScope()).find(
      row => row.id === e.blockId && row.text?.includes(e.quote)
    );
  }
  submitLead({
    bookId,
    ontologyId,
    projectId,
    sourceId,
    snapshotId,
    blockId,
    quote,
    note,
    runId,
    activityObjectId,
    companyBookId,
    projectLinks,
  }) {
    const b = this.book(bookId);
    if (
      !organizationBooksFor(this.books(), {
        ontologyId,
        projectId,
        activityObjectId,
        companyBookId,
        projectLinks,
        sourceIds: [sourceId],
      }).some(v => v.id === b.id)
    )
      fail('分工线索超出名册范围', 403);
    if (
      typeof quote !== 'string' ||
      !quote.trim() ||
      quote.length > 4000 ||
      !plain(note) ||
      plain(note).length > 1500
    )
      fail('请说明具体分工线索并附逐字原文');
    const e = {
      sourceId,
      snapshotId,
      blockId,
      quote,
      lead: true,
      ...(![b.sourceId, ...b.knowledgeSourceIds].includes(sourceId)
        ? { directoryBookId: b.id }
        : {}),
    };
    if (!this.leadBlock(b, e)) fail('请引用已授权业务资料中的原句；名册工作表从指定原格核对', 403);
    const id = 'lead-' + sha(canonical([b.id, e])).slice(0, 40),
      prior = parse(this.db.prepare('SELECT payload FROM org_leads WHERE id=?').get(id));
    if (prior) return { id, state: prior.state };
    const value = {
      id,
      bookId: b.id,
      evidence: [e],
      note: plain(note),
      runId,
      state: 'pending',
      createdAt: now(),
    };
    this.db.prepare('INSERT INTO org_leads VALUES(?,?,?)').run(id, b.id, JSON.stringify(value));
    return { id, state: 'pending' };
  }
  referenceIndex() {
    const byBook = new Map(
      this.books().map(book => {
        const current = new Map(this.currentItems(book).map(v => [v.id, v.version]));
        const teams = this.entries(book.id).filter(v => v.kind === 'node' && current.has(v.id));
        return [
          book.id,
          {
            book,
            current,
            refs: [],
            groups: [],
            parents: new Map(teams.map(v => [v.id, v.version])),
            teamObjectIds: teams.map(v => v.ontologyObjectId).filter(Boolean),
          },
        ];
      })
    );
    const newer = new Map();
    if (byBook.size)
      for (const row of this.db
        .prepare('SELECT payload FROM org_editions ORDER BY id,version DESC')
        .iterate()) {
        const item = parse(row),
          index = byBook.get(item.bookId);
        if (!index) continue;
        const bookFrom =
          item.sinceBookVersion ?? index.book.historyFromVersion ?? index.book.version;
        const bookThrough = (newer.get(item.id) ?? index.book.version + 1) - 1;
        newer.set(item.id, bookFrom);
        if (
          item.archived ||
          !this.permitted(index.book, item) ||
          (item.teamRef && !this.edition(index.book, item.teamRef.id, item.teamRef.version))
        )
          continue;
        const edition = {
          id: item.id,
          version: item.version,
          current: index.current.get(item.id) === item.version,
          bookFrom,
          bookThrough,
        };
        if (item.kind === 'node') {
          index.groups.push(edition);
          continue;
        }
        if (!roleKinds.includes(item.kind)) continue;
        const version = index.parents.get(item.parentId);
        index.refs.push({
          ...edition,
          parentId: item.parentId,
          from: item.from,
          to: item.to,
          confirmedOn: item.confirmedOn,
          ...(version ? { teamRef: { id: item.parentId, version } } : {}),
        });
      }
    return [...byBook.values()].map(
      ({
        book: {
          id,
          name,
          version,
          type,
          ontologyId,
          sourceId,
          projectId,
          ontologyObjectId,
          knowledgeSourceIds,
        },
        refs,
        groups,
        teamObjectIds,
      }) => ({
        id,
        name,
        version,
        type,
        ontologyId,
        sourceId,
        projectId,
        ontologyObjectId,
        knowledgeSourceIds,
        refs,
        groups,
        teamObjectIds,
      })
    );
  }
  due({ ontologyId, sourceIds = [], projectId } = {}) {
    const books = this.books();
    return (ontologyId ? organizationBooksFor(books, { ontologyId, projectId, sourceIds }) : books)
      .filter(b => {
        if (!b.sourceId) return false;
        const snapshotId = this.store.getSource(b.sourceId)?.snapshotId;
        if (!this.active(b.sourceId, snapshotId)) return false;
        if (b.acceptedSource === sourceScope(b) && b.followSnapshotId === snapshotId) return false;
        const j = this.jobs(b.id).find(
          j =>
            j.snapshotId === snapshotId &&
            j.sourceId === b.sourceId &&
            j.sheet === b.sheet &&
            j.range === b.range
        );
        if (j) return j.status === 'running';
        return b.follow && b.acceptedSource === canonical([b.sourceId, b.sheet, b.range]);
      })
      .map(b => b.id);
  }
  dutyOptions({ selected, offset, query = '', ...scope }) {
    const rows = books =>
      books.flatMap(b =>
        b.items.map(v => ({
          bookId: b.bookId,
          bookName: b.name,
          id: v.id,
          version: v.version,
          teamRef: v.teamRef,
          bookVersion: v.bookVersion,
          activeOn: v.activeOn,
          teamPath: v.teamPath,
          name: v.name,
          scope: v.scope,
          people: v.people
            .slice(0, 8)
            .map(p =>
              p.sourceName && p.sourceName !== p.name
                ? p.name + '（原表 ' + p.sourceName + '）'
                : p.name
            ),
          peopleCount: v.people.length,
        }))
      );
    const page = boundedPage(rows(this.context({ ...scope, query })), { offset, maxItems: 15 });
    if (selected?.length)
      page.selected = rows(this.context({ ...scope, activeOn: undefined, refs: selected }));
    return page;
  }
  context({
    ontologyId,
    sourceIds = [],
    projectId,
    refs,
    bookId,
    query = '',
    activeOn,
    freeze = false,
    bookVersions = {},
    ...binding
  }) {
    if (!validId(ontologyId) || !Array.isArray(sourceIds)) fail('请指定本体和本次资料范围');
    const normalized = s => s.normalize('NFKC').toLocaleLowerCase();
    if (typeof query !== 'string' || query.length > 250)
      fail('请用团队、角色、业务范围或姓名查找分工');
    const terms = normalized(query).trim().split(/\s+/).filter(Boolean);
    if (activeOn && !validDate(activeOn)) fail('分工日期无效');
    const day = activeOn || (!freeze && !refs ? dateInZone() : null);
    return organizationBooksFor(this.books(), { ontologyId, projectId, sourceIds, ...binding })
      .filter(b => !bookId || b.id === bookId)
      .map(b => {
        const jobs = this.jobs(b.id),
          source = b.sourceId && this.store.getSource(b.sourceId);
        const job = jobs.find(
          j => j.snapshotId === source?.snapshotId && j.sheet === b.sheet && j.range === b.range
        );
        const bookVersion = bookVersions[b.id] ?? b.version;
        const active = this.currentItems(b, bookVersion),
          parents = new Map(active.filter(v => v.kind === 'node').map(v => [v.id, v]));
        const positions = new Map(active.filter(v => v.kind === 'position').map(v => [v.id, v]));
        const names = rosterNames(this, b);
        const candidates = refs
          ? refs
              .filter(ref => !ref.bookId || ref.bookId === b.id)
              .map(ref => ({ item: this.edition(b, ref.id, ref.version), ref }))
          : active.map(item => ({ item }));
        const items = [];
        for (const { item: v, ref } of candidates) {
          if (!v || v.archived || !roleKinds.includes(v.kind) || (day && !inDutyPeriod(v, day)))
            continue;
          const parent = refs
            ? ref.teamRef && v.parentId === ref.teamRef.id
              ? this.edition(b, ref.teamRef.id, ref.teamRef.version)
              : null
            : parents.get(v.parentId);
          if (ref?.teamRef && !parent) continue;
          const teamPath = [];
          for (let n = parent; n;) {
            teamPath.unshift(n.name);
            n = refs
              ? n.teamRef && this.edition(b, n.teamRef.id, n.teamRef.version)
              : parents.get(n.parentId);
          }
          const people = names(v, refs && v.peopleAtSave ? v.peopleAtSave : this.personLabels(v));
          const name = positions.get(v.positionId)?.name || v.name;
          const searchable = normalized(
            [b.name, ...teamPath, name, v.scope, ...people.flatMap(p => [p.name, p.sourceName])]
              .filter(Boolean)
              .join(' ')
          );
          if (!terms.every(term => searchable.includes(term))) continue;
          items.push({
            bookId: b.id,
            id: v.id,
            version: v.version,
            ...(parent ? { teamRef: { id: parent.id, version: parent.version } } : {}),
            kind: v.kind,
            name,
            scope: v.scope,
            teamPath,
            people,
            markdown: v.markdown || '',
            unresolved: v.unresolved || [],
            pendingTeam: v.pendingTeam,
            positionId: v.positionId,
            bookVersion: ref ? ref.bookVersion : bookVersion,
            ...(ref?.activeOn || day ? { activeOn: ref?.activeOn || day } : {}),
            from: v.from,
            to: v.to,
            confirmedOn: v.confirmedOn,
            designation: v.designation,
            decisionReason: v.decisionReason,
            endReason: v.endReason,
            evidence: v.evidence || [],
          });
        }
        return {
          bookId: b.id,
          name: b.name,
          version: bookVersion,
          type: b.type,
          activityObjectId: b.ontologyObjectId || null,
          status: b.sourceId ? job?.status || 'unprocessed' : 'manual',
          ...(freeze
            ? {
                sections: [...parents.values()].map(v => ({
                  id: v.id,
                  version: v.version,
                  name: v.name,
                  parentId: v.parentId,
                })),
              }
            : {}),
          items,
        };
      });
  }
}
