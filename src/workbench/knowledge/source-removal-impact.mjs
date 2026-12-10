import { canonical, sha } from '../../shared/storage-utils.mjs';
import { currentKnowledgeRecord } from './knowledge-model.mjs';
import { readingReferences } from './reading-context.mjs';
import { formatGuideReference } from './guide-markdown.mjs';

const clean = text =>
  String(text || '')
    .replace(/\s+/g, '')
    .trim();
const openRuns = new Set(['queued', 'reading', 'running', 'waiting', 'interrupted']);

// Rebuild an affected paragraph from its own surviving citations. Untouched
// paragraphs retain their exact wording. Never generate a new factual claim.
function reviseOverview(body, affected, records, isRemoved) {
  const changes = [],
    parts = String(body || '').split(/(\r?\n[ \t]*\r?\n)/);
  let heading = '';
  for (let i = 0; i < parts.length; i += 2) {
    const paragraph = parts[i],
      refs = readingReferences(paragraph);
    const headings = paragraph.split(/\r?\n/).filter(line => /^#{1,6}\s/.test(line));
    if (headings.length) heading = headings.at(-1).replace(/^#+\s*/, '');
    if (!refs.sources.some(isRemoved) && !refs.records.some(id => affected.has(id))) continue;
    const surviving = refs.records
      .map(id => records.get(id))
      .filter(r => r?.kind === 'claim' && r.state === 'adopted' && r.evidence?.length);
    const lines = surviving.map(r => formatGuideReference(r.id, r.text));
    // Keep separately cited independent sentences within a mixed paragraph.
    const independent = paragraph.split(/(?<=[。！？])(?=[^\s)\]])|\r?\n/).filter(line => {
      const cite = readingReferences(line);
      return (
        cite.sources.length &&
        !cite.sources.some(isRemoved) &&
        !cite.records.some(id => affected.has(id))
      );
    });
    parts[i] = [...headings, ...lines, ...independent].join('\n');
    changes.push({
      title: heading || '综述正文',
      outcome: lines.length || independent.length ? '已更新' : '已移除',
    });
  }
  if (!changes.length) return { body, changes };
  let result = parts
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const lines = result.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const level = lines[i].match(/^(#{1,6})\s/)?.[1].length;
    if (!level) continue;
    const next = lines.slice(i + 1).find(line => line.trim());
    if (!next || (next.match(/^(#{1,6})\s/)?.[1].length || Infinity) <= level) lines.splice(i, 1);
  }
  return { body: lines.join('\n').trim(), changes };
}

export function sourceRemovalImpact(store, sources, at) {
  const ids = new Set(sources.flatMap(s => [s.id, ...(s.aliases || [])]));
  const isRemoved = id => ids.has(id) || ids.has(store.data.resolveId(id));
  const matches = e => isRemoved(e.sourceId);
  const claims = [],
    sections = [],
    reviews = [],
    before = new Map(),
    changed = new Map();
  const affected = new Set(),
    scopes = new Set();
  const change = (old, next) => {
    before.set(old.id, old);
    changed.set(old.id, next);
  };
  for (const r of store.snapshot.records) {
    let next = r;
    if (r.evidence?.some(matches)) {
      const remaining = r.evidence.filter(e => !matches(e));
      next = { ...currentKnowledgeRecord(r), evidence: remaining };
      if (r.kind === 'claim') {
        const sufficient = remaining.some(e => {
          if (
            (store.data.permitsCitation && !store.data.permitsCitation(e)) ||
            store.materialRelations?.edge(r.ontologyId, e.sourceId, e.snapshotId)?.active === 0
          )
            return false;
          if (e.independentSupport === true || e.support === 'full') return true;
          if (e.support === 'partial') return false;
          try {
            const block = store.readSnapshot(e.snapshotId).blocks.find(b => b.id === e.blockId);
            return !!block && clean(block.text) === clean(r.text);
          } catch {
            return false;
          }
        });
        const outcome = !remaining.length ? '失效' : sufficient ? '仍有充分依据' : '停用待核对';
        claims.push({ id: r.id, title: r.name, ontologyId: r.ontologyId, outcome });
        if (!sufficient) {
          affected.add(r.id);
          next.state = 'withdrawn';
          if (remaining.length && r.state === 'adopted') reviews.push(next);
        }
        scopes.add(r.ontologyId);
      }
    }
    if (r.sourceIds?.some(isRemoved))
      next = { ...next, sourceIds: r.sourceIds.filter(id => !isRemoved(id)) };
    if (r.statements?.some(s => s.evidence?.some(matches)))
      next = {
        ...next,
        statements: r.statements.map(s => {
          if (!s.evidence?.some(matches)) return s;
          const evidence = s.evidence.filter(e => !matches(e));
          return {
            ...s,
            evidence,
            state: evidence.some(e => e.independentSupport || e.support === 'full')
              ? s.state
              : 'withdrawn',
          };
        }),
      };
    if (next !== r) change(r, { ...next, updatedAt: at, version: (r.version || 0) + 1 });
  }
  const links = store.db
    .prepare('SELECT * FROM source_links ORDER BY ontology,source_id')
    .all()
    .filter(link => isRemoved(link.source_id));
  links.forEach(l => scopes.add(l.ontology));
  const lookup = new Map(store.snapshot.records.map(r => [r.id, changed.get(r.id) || r]));
  for (const r of store.snapshot.records.filter(r => r.kind === 'ontology')) {
    const overview = reviseOverview(r.overview, affected, lookup, isRemoved);
    const refChanges = readingReferences(r.overview).records.some(id => changed.has(id));
    if (!overview.changes.length && !scopes.has(r.id) && !refChanges) continue;
    const old = changed.get(r.id) || r,
      next = {
        ...old,
        sourceScopeVersion: (r.sourceScopeVersion || 0) + 1,
        version: (r.version || 0) + 1,
        updatedAt: at,
      };
    if (overview.changes.length || refChanges) {
      next.overview = overview.body;
      const meta = r.overviewMeta || {};
      next.overviewMeta = {
        ...meta,
        revision: (meta.revision || 0) + 1,
        updatedAt: at,
        basis: store.overviewBasis(next.overview, [...lookup.values()]),
      };
      sections.push(
        ...overview.changes.map(item => ({ ...item, ontologyId: r.id, ontology: r.name }))
      );
    }
    change(r, next);
    scopes.add(r.id);
  }
  const validTable = name =>
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const recordLinks = validTable('material_record_links')
    ? store.db
        .prepare('SELECT * FROM material_record_links ORDER BY ontology,source_id,snapshot_id')
        .all()
        .filter(l => isRemoved(l.source_id))
    : [];
  const hasSnapshots = validTable('agent_run_snapshots');
  const runs = validTable('agent_runs')
    ? store.db
        .prepare(
          hasSnapshots
            ? 'SELECT a.id,a.ontology,a.status,a.payload,s.payload AS snapshot FROM agent_runs a LEFT JOIN agent_run_snapshots s ON s.run_id=a.id'
            : 'SELECT id,ontology,status,payload FROM agent_runs'
        )
        .all()
        .filter(row => {
          const p = row.snapshot
            ? { ...JSON.parse(row.snapshot), ...JSON.parse(row.payload) }
            : JSON.parse(row.payload);
          return (
            p.sourceIds?.some(isRemoved) ||
            [
              ...(p.materialManifest?.versions || []),
              ...(p.sourceVersions || []),
              ...(p.materialSelection || []),
            ].some(e => isRemoved(e.sourceId || e.id)) ||
            (openRuns.has(row.status) && p.taskType === 'overview' && scopes.has(row.ontology))
          );
        })
    : [];
  const runIds = new Set(runs.map(r => r.id));
  const proposals = store.db
    .prepare("SELECT id,payload FROM proposals WHERE state='pending'")
    .all()
    .filter(row => {
      const p = JSON.parse(row.payload);
      return (
        runIds.has(p.runId) ||
        [...(p.records || []), p.record]
          .filter(Boolean)
          .some(
            r =>
              r.evidence?.some(matches) ||
              r.sourceIds?.some(isRemoved) ||
              (r.kind === 'ontology' &&
                (readingReferences(r.overview).sources.some(isRemoved) ||
                  readingReferences(r.overview).records.some(id => affected.has(id))))
          )
      );
    });
  const stamp = sha(
    canonical([
      [...before.values()],
      links,
      recordLinks,
      runs.map(r => [r.id, r.status]),
      proposals.map(p => p.id),
      claims,
      sections,
    ])
  );
  return {
    stamp,
    before,
    changed,
    links,
    recordLinks,
    reviews,
    runs,
    proposals,
    claims,
    sections,
    openRuns,
  };
}
