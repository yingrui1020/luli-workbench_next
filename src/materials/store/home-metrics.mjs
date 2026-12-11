// Read-only Beijing-time (Asia/Shanghai) material update & health metrics for the workbench home page.

const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SUMMARY_DAYS = 90;

export function beijingToday(now = new Date()) {
  return new Date(now.getTime() + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

export function enumerateDays(start, end) {
  const days = [];
  let cur = start;
  while (cur <= end && days.length < MAX_SUMMARY_DAYS) {
    days.push(cur);
    cur = addDays(cur, 1);
  }
  return days;
}

export function beijingDayRangeUtc(startDay, endDay) {
  const [sy, sm, sd] = startDay.split('-').map(Number);
  const [ey, em, ed] = endDay.split('-').map(Number);
  const fromUtc = new Date(Date.UTC(sy, sm - 1, sd, 0, 0, 0) - BJ_OFFSET_MS).toISOString();
  const toUtc = new Date(Date.UTC(ey, em - 1, ed + 1, 0, 0, 0) - BJ_OFFSET_MS).toISOString();
  return { fromUtc, toUtc };
}

export function toBeijingDayAndHour(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const bj = new Date(ms + BJ_OFFSET_MS).toISOString();
  return { day: bj.slice(0, 10), hour: Number(bj.slice(11, 13)) };
}

export function normalizeHomeRange(params = {}, now = new Date()) {
  const today = beijingToday(now);
  const mode = params.mode === 'summary' ? 'summary' : 'day';
  if (mode === 'day') {
    const raw = String(params.date || '').trim();
    const date = DAY_RE.test(raw) ? raw : today;
    return { mode, date, start: date, end: date, today };
  }
  let end = DAY_RE.test(String(params.end || '').trim()) ? String(params.end).trim() : today;
  let start = DAY_RE.test(String(params.start || '').trim())
    ? String(params.start).trim()
    : addDays(end, -6);
  if (start > end) [start, end] = [end, start];
  const minStart = addDays(end, -(MAX_SUMMARY_DAYS - 1));
  if (start < minStart) start = minStart;
  return { mode, date: end, start, end, today };
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

const homeMetricsCache = new WeakMap();

export function readHomeMetrics(params, { store, registry }, now = new Date()) {
  const range = normalizeHomeRange(params, now);
  const { fromUtc, toUtc } = beijingDayRangeUtc(range.start, range.end);
  const db = store.db;
  let dbVersionKey = null;
  if (db && !db.isTransaction) {
    try {
      const state = db
        .prepare(
          'SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version'
        )
        .get();
      dbVersionKey = `${state.writes}:${state.external}`;
      const cacheKey = `${range.mode}:${range.date}:${range.start}:${range.end}:${range.today}`;
      const entry = homeMetricsCache.get(db);
      if (entry && entry.version === dbVersionKey && entry.results.has(cacheKey)) {
        return entry.results.get(cacheKey);
      }
    } catch {
      dbVersionKey = null;
    }
  }

  // 1. Registered sources within scope
  const sourceRows = db.prepare('SELECT id, payload FROM sources').all();
  const sourceMap = new Map();
  const kindTotals = { document: 0, chat: 0, meeting: 0, manual: 0 };
  for (const row of sourceRows) {
    if (registry?.inScope && !registry.inScope(row.id)) continue;
    const item = JSON.parse(row.payload);
    sourceMap.set(row.id, item);
    if (Object.hasOwn(kindTotals, item.kind)) kindTotals[item.kind] += 1;
  }

  // 2. Open pending items (new versions & gaps)
  const pendingBySource = new Map();
  const gapBreakdown = {
    readability: 0,
    document_comments: 0,
    document_attachments: 0,
    other: 0,
  };
  let newVersionCount = 0;
  let gapCount = 0;
  const newVersionTitles = [];

  if (tableExists(db, 'source_pending_items')) {
    const openRows = db
      .prepare("SELECT source_id, item_type, label FROM source_pending_items WHERE status='open'")
      .all();
    for (const row of openRows) {
      const src = sourceMap.get(row.source_id);
      if (!src) continue;
      const entry = pendingBySource.get(row.source_id) || { hasNewVer: false, hasGap: false };
      if (row.item_type === 'new_version') {
        newVersionCount += 1;
        entry.hasNewVer = true;
        if (src.title && !newVersionTitles.includes(src.title) && newVersionTitles.length < 5) {
          newVersionTitles.push(src.title);
        }
      } else {
        gapCount += 1;
        entry.hasGap = true;
        if (Object.hasOwn(gapBreakdown, row.item_type)) gapBreakdown[row.item_type] += 1;
        else gapBreakdown.other += 1;
      }
      pendingBySource.set(row.source_id, entry);
    }
  }

  const kindHealth = ['document', 'chat', 'meeting', 'manual']
    .filter(k => k !== 'manual' || kindTotals.manual > 0)
    .map(kind => {
      let ok = 0;
      let newVer = 0;
      let gap = 0;
      for (const [id, src] of sourceMap) {
        if (src.kind !== kind) continue;
        const p = pendingBySource.get(id);
        if (!p) ok += 1;
        else if (p.hasGap) gap += 1;
        else if (p.hasNewVer) newVer += 1;
        else ok += 1;
      }
      return { kind, total: kindTotals[kind], ok, newVer, gap };
    });

  // 3. Bucketed material updates (distinct sources per hour or per day)
  const versionRows = db
    .prepare(
      'SELECT source_id, captured_at, version_bump FROM source_versions WHERE captured_at >= ? AND captured_at < ?'
    )
    .all(fromUtc, toUtc);

  const distinctOverall = new Set();
  const distinctByKind = {
    document: new Set(),
    chat: new Set(),
    meeting: new Set(),
    manual: new Set(),
  };

  const makeBucket = key => ({
    key,
    docIds: new Set(),
    chatIds: new Set(),
    meetIds: new Set(),
    manualIds: new Set(),
    majorCount: 0,
    minorCount: 0,
  });

  const bucketList =
    range.mode === 'day'
      ? Array.from({ length: 24 }, (_, h) => makeBucket(String(h).padStart(2, '0')))
      : enumerateDays(range.start, range.end).map(day => makeBucket(day));
  const bucketMap = new Map(bucketList.map(b => [b.key, b]));

  for (const row of versionRows) {
    const src = sourceMap.get(row.source_id);
    if (!src) continue;
    const bj = toBeijingDayAndHour(row.captured_at);
    if (!bj) continue;
    const key = range.mode === 'day' ? String(bj.hour).padStart(2, '0') : bj.day;
    const bucket = bucketMap.get(key);
    if (!bucket) continue;

    distinctOverall.add(row.source_id);
    if (distinctByKind[src.kind]) distinctByKind[src.kind].add(row.source_id);

    if (src.kind === 'document') bucket.docIds.add(row.source_id);
    else if (src.kind === 'chat') bucket.chatIds.add(row.source_id);
    else if (src.kind === 'meeting') bucket.meetIds.add(row.source_id);
    else bucket.manualIds.add(row.source_id);

    if (row.version_bump === 'major') bucket.majorCount += 1;
    else if (row.version_bump === 'minor') bucket.minorCount += 1;
  }

  const buckets = bucketList.map(b => {
    const syncDoc = b.docIds.size;
    const syncChat = b.chatIds.size;
    const syncMeet = b.meetIds.size;
    const syncManual = b.manualIds.size;
    return {
      key: b.key,
      syncDoc,
      syncChat,
      syncMeet,
      syncManual,
      syncTotal: syncDoc + syncChat + syncMeet + syncManual,
      majorCount: b.majorCount,
      minorCount: b.minorCount,
    };
  });

  // 4. Organization books & pending leads
  const orgBooks = { total: 0, autoFollowCount: 0, pendingLeadsCount: 0, books: [] };
  if (tableExists(db, 'org_books')) {
    for (const row of db.prepare('SELECT id, payload FROM org_books').all()) {
      const book = JSON.parse(row.payload);
      const follow = Boolean(book.follow);
      orgBooks.total += 1;
      if (follow) orgBooks.autoFollowCount += 1;
      orgBooks.books.push({
        id: book.id || row.id,
        name: book.name || '未命名名册',
        type: book.type || 'project',
        follow,
      });
    }
  }
  if (tableExists(db, 'org_leads')) {
    for (const row of db.prepare('SELECT payload FROM org_leads').all()) {
      const lead = JSON.parse(row.payload);
      const st = lead.state ?? lead.status;
      if (!st || st === 'pending' || st === 'open') {
        orgBooks.pendingLeadsCount += 1;
      }
    }
  }

  // 5. Sync settings
  const syncSettings = registry?.syncSettings ? registry.syncSettings() : null;

  const result = {
    range,
    syncSettings,
    sourceHealth: {
      total: sourceMap.size,
      newVersionCount,
      gapCount,
      gapBreakdown,
      newVersionTitles,
      kinds: kindHealth,
    },
    updatedSummary: {
      distinctTotal: distinctOverall.size,
      distinctByKind: {
        document: distinctByKind.document.size,
        chat: distinctByKind.chat.size,
        meeting: distinctByKind.meeting.size,
        manual: distinctByKind.manual.size,
      },
      bucketSumTotal: buckets.reduce((s, b) => s + b.syncTotal, 0),
    },
    buckets,
    orgBooks,
  };
  if (db && dbVersionKey) {
    const cacheKey = `${range.mode}:${range.date}:${range.start}:${range.end}:${range.today}`;
    let entry = homeMetricsCache.get(db);
    if (!entry || entry.version !== dbVersionKey) {
      entry = { version: dbVersionKey, results: new Map() };
      homeMetricsCache.set(db, entry);
    }
    if (entry.results.size >= 16) entry.results.delete(entry.results.keys().next().value);
    entry.results.set(cacheKey, result);
  }
  return result;
}
