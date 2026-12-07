import { KNOWLEDGE_TYPES, isTermConcept, isTermDefinition } from './knowledge-schema.mjs';
import { TERM_CONCEPT_FILTER, TERM_DEFINITION_FILTER } from '../core/workbench-route.mjs';
// These views project published objects, knowledge and their recorded relationships.
export const typeName = type =>
  type?.builtin
    ? { concept: '主题与概念', orgUnit: '组织', role: '角色', person: '人员' }[type.typeKey] ||
      type.name
    : type?.name || '对象';
export const knowledgeRefs = (claim, includeScope = false) => [
  ...new Set(
    [
      claim.objectId,
      claim.personId,
      claim.roleId,
      claim.orgUnitId,
      includeScope && claim.scope?.orgUnitId,
      includeScope && claim.scope?.activityObjectId,
      claim.fromId,
      claim.toId,
    ].filter(Boolean)
  ),
];
export const knowledgeNames = Object.fromEntries(
  KNOWLEDGE_TYPES.map(type => [type.key, type.name])
);
export function knowledgeTypeName(claim, subject) {
  if (claim.organizationHistory)
    return claim.organizationHistory.endsWith('parent') ? '历史组织隶属' : '历史任职';
  const parent = knowledgeNames[claim.claimType];
  return isTermDefinition(claim, subject) ? parent + ' / 术语释义' : parent;
}
export const distinct = values => [...new Set(values)];
export function objectsOf(records, types) {
  const kinds = new Set(types.map(t => t.typeKey));
  return records.filter(r => kinds.has(r.kind) && !r.mergedInto);
}
export function relatedKnowledge(claims, id, { usable = false } = {}) {
  return claims.filter(c => (!usable || c.usable) && knowledgeRefs(c).includes(id));
}
export function usableKnowledgeCounts(claims) {
  const counts = new Map();
  for (const claim of claims) {
    if (!claim.usable) continue;
    for (const id of knowledgeRefs(claim)) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}
export function relationRules(types) {
  return types.flatMap(t =>
    (t.relations || []).flatMap(r =>
      r.targetTypes.map(target => ({
        id: [t.typeKey, r.key, target].join(':'),
        from: t.typeKey,
        to: target,
        key: r.key,
        label: r.label,
      }))
    )
  );
}
export function ruleClaims(rule, claims, records) {
  const byId = new Map(records.map(r => [r.id, r]));
  return claims.filter(
    c =>
      !c.organizationHistory &&
      c.claimType === 'relation' &&
      c.relationType === rule.key &&
      byId.get(c.fromId)?.kind === rule.from &&
      byId.get(c.toId)?.kind === rule.to
  );
}
const normalizeSearch = value =>
  String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase();
const objectNames = object => (object ? [object.name, ...(object.aliases || [])] : []);
const exactName = (object, keyword) =>
  objectNames(object).some(name => normalizeSearch(name) === keyword);

const chineseNames = new Intl.Collator('zh-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' });
export function knowledgeSearchPattern(value) {
  const words = String(value ?? '')
    .trim()
    .split(/\s+/u);
  if (!words[0]) return null;
  return new RegExp(
    words.map(word => word.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('\\s+'),
    'iu'
  );
}
export function knowledgeExcerpt(value, pattern) {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
  const match = pattern?.exec(text);
  const before = match ? Array.from(text.slice(0, match.index)) : [];
  const start = before.slice(-12).join('');
  const rest = Array.from(text.slice(match ? match.index + match[0].length : 0));
  const remaining = Math.max(32, 96 - start.length - (match?.[0].length || 0));
  return (
    (before.length > 12 ? '…' : '') +
    start +
    (match?.[0] || '') +
    rest.slice(0, remaining).join('') +
    (rest.length > remaining ? '…' : '')
  );
}
function sortResults(matches, order, matchRank, countOf) {
  const rows = [];
  for (const item of matches) {
    const rank = matchRank(item);
    if (rank < 0) continue;
    const timestamp = Date.parse(item.updatedAt);
    rows.push({
      item,
      rank,
      count: order === 'count' ? countOf(item) : 0,
      updated: Number.isFinite(timestamp) ? timestamp : Number.MIN_SAFE_INTEGER,
    });
  }
  rows.sort((a, b) => {
    if (order === 'name')
      return chineseNames.compare(a.item.name || '', b.item.name || '') || b.updated - a.updated;
    if (order === 'count') return b.count - a.count || b.updated - a.updated;
    if (order === 'updated') return b.updated - a.updated;
    return a.rank - b.rank || b.updated - a.updated;
  });
  return rows.map(row => row.item);
}
export function filterKnowledge(claims, records, query = {}) {
  if (query.claimType?.startsWith('history:')) {
    claims = claims.filter(c => c.organizationHistory === query.claimType);
    query = { ...query, claimType: 'all' };
  } else
    claims = claims.filter(
      c => !['history:assignment', 'history:parent'].includes(c.organizationHistory)
    );
  const byId = new Map(records.map(record => [record.id, record]));
  const pattern = knowledgeSearchPattern(query.filter),
    keyword = normalizeSearch(query.filter);
  const matches = claims.filter(
    c =>
      (query.claimType === TERM_DEFINITION_FILTER
        ? isTermDefinition(c, byId.get(c.objectId))
        : !query.claimType || query.claimType === 'all' || c.claimType === query.claimType) &&
      (!query.claimStatus ||
        query.claimStatus === 'all' ||
        (query.claimStatus === 'usable'
          ? c.usable
          : query.claimStatus === 'unavailable'
            ? !c.usable
            : c.effectiveState === query.claimStatus)) &&
      (!query.objectFilter || knowledgeRefs(c, true).includes(query.objectFilter))
  );
  function matchRank(claim) {
    if (!pattern) return 0;
    const subject = byId.get(claim.objectId),
      subjectMatch = exactName(subject, keyword);
    if (subjectMatch && isTermDefinition(claim, subject)) return 0;
    if (subjectMatch || normalizeSearch(claim.name) === keyword) return 1;
    if (pattern.test(claim.name || '')) return 2;
    if (pattern.test(claim.text || '')) return 3;
    if (
      knowledgeRefs(claim, true).some(id =>
        objectNames(byId.get(id)).some(name => pattern.test(name))
      )
    )
      return 4;
    return -1;
  }
  return sortResults(matches, query.knowledgeSort, matchRank, claim => claim.evidence?.length || 0);
}
export function filterObjects(objects, claims, query = {}, counts) {
  if (query.objectSort === 'count') counts ??= usableKnowledgeCounts(claims);
  const keyword = normalizeSearch(query.filter);
  const relatedTexts = new Map(),
    withRelations = new Set(),
    definitionSubjects = new Set();
  if (keyword || query.onlyRelated) {
    for (const claim of claims) {
      if (claim.claimType === 'fact' && claim.termDefinition === true)
        definitionSubjects.add(claim.objectId);
      if (!claim.usable || (query.namesOnly && !query.onlyRelated)) continue;
      for (const id of knowledgeRefs(claim)) {
        if (query.onlyRelated && ['assignment', 'relation'].includes(claim.claimType))
          withRelations.add(id);
        if (keyword && !query.namesOnly && claim.text) {
          if (!relatedTexts.has(id)) relatedTexts.set(id, []);
          relatedTexts.get(id).push(claim.text);
        }
      }
    }
  }
  const matches = objects.filter(
    o =>
      (query.kind === TERM_CONCEPT_FILTER
        ? isTermConcept(o)
        : !query.kind || query.kind === 'all' || o.kind === query.kind) &&
      (!query.onlyRelated || withRelations.has(o.id))
  );
  return sortResults(
    matches,
    query.objectSort,
    object => {
      if (!keyword) return 0;
      if (exactName(object, keyword))
        return isTermConcept(object) || definitionSubjects.has(object.id) ? 0 : 1;
      if (objectNames(object).some(name => normalizeSearch(name).includes(keyword))) return 2;
      if (
        !query.namesOnly &&
        [
          object.body,
          ...Object.values(object.fields || {}),
          ...(relatedTexts.get(object.id) || []),
        ].some(text => normalizeSearch(text).includes(keyword))
      )
        return 3;
      return -1;
    },
    object => counts.get(object.id) || 0
  );
}
