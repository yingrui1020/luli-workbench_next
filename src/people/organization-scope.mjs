import { KNOWLEDGE_TYPES } from '../workbench/knowledge/knowledge-schema.mjs';

export const directoryOwnsOrganization = ontologyId => ontologyId === 'ops';
export const dutyStart = item => item.from || item.confirmedOn;
export const inDutyPeriod = (item, day) =>
  (!dutyStart(item) || dutyStart(item) <= day) && (!item.to || item.to >= day);
export const directoryPolicyVersion = 'directory-2';
const previousGuidance =
  '人员管理维护公司岗位、组织隶属和各届活动分工。业务知识记录事实、规则和具体协作，引用当时已确认的名册版本。名册未建、负责人空缺或身份待核时，保留缺口，照常提炼有原文依据的业务规则。';
export const directoryGuidance =
  '人员管理维护公司岗位、组织隶属和各届活动分工。公司成员和任职按所问日期查，项目分工按原文明确的届次或已关联项目查。先读板块正文，再查具体职责。业务知识记录规则、交付和有据的协作，涉及具体职责时同时引用业务原文和当时的分工版本。负责人空缺、届次或身份待核时，保留缺口，其余有据的知识可继续发布。';

// Recognize the previous published instruction without rewriting other human-authored guide content.
export function updateDirectoryGuide(body) {
  const former =
    '人员身份由共享人员目录维护；组织、任职、职责和协作关系在本体知识中维护，注明依据和适用时间。参与相关工作的团队外组织或人员，按具体事项记录协作职责，归属待核实的部分保留待确认。';
  return body
    .replace(former, '共享人员目录维护人员身份。' + directoryGuidance)
    .replace(previousGuidance, directoryGuidance);
}

// Project selections live in the workbench and company selections in the ontology guide.
// These read-side bindings never rewrite the shared directory.
export function directoryBooks(
  books,
  { ontologyId, companyBookId, projectLinks = [], liveActivityIds }
) {
  return books.flatMap(book => {
    if (book.ontologyId && book.ontologyId !== ontologyId) return [];
    // The directory keeps its historical binding even when the ontology's activity is gone.
    if (
      book.type === 'project' &&
      book.ontologyObjectId &&
      liveActivityIds &&
      !liveActivityIds.includes(book.ontologyObjectId)
    ) {
      book = { ...book, ontologyObjectId: null };
    }
    const links =
      book.type === 'project' &&
      (book.ontologyId === ontologyId || directoryOwnsOrganization(ontologyId))
        ? projectLinks.filter(link => link.bookId === book.id)
        : [];
    const company = book.type === 'company' && book.id === companyBookId;
    if (book.ontologyId !== ontologyId && !company && !links.length) return [];
    if (!links.length && !company) return [book];
    return [
      {
        ...book,
        ontologyId,
        companySelected: company,
        linkedProjectIds: links.map(link => link.id),
        knowledgeSourceIds: [
          ...new Set([
            ...(book.knowledgeSourceIds || []),
            ...links.flatMap(link => link.sourceIds),
          ]),
        ],
      },
    ];
  });
}

export function claimDirectoryScope(claim) {
  return {
    ontologyId: claim.ontologyId,
    projectId: claim.projectId,
    activityObjectId: claim.scope?.activityObjectId,
    objectIds: [claim.objectId, claim.fromId, claim.toId].filter(Boolean),
    sourceIds: (claim.evidence || []).map(e => e.sourceId),
  };
}

export function directoryClaimKind(claim) {
  if (
    claim.claimType === 'assignment' ||
    (directoryOwnsOrganization(claim.ontologyId) &&
      claim.personId &&
      claim.roleId &&
      claim.orgUnitId)
  )
    return 'assignment';
  return claim.relationType === 'parent' &&
    (claim.claimType === 'relation' || directoryOwnsOrganization(claim.ontologyId))
    ? 'parent'
    : '';
}

// A shared document may describe several editions. Only an unambiguous project or source can select a roster.
export function organizationBooksFor(books, scope) {
  const {
    projectId,
    sourceIds = [],
    objectIds = [],
    activityObjectId,
    discoverActivities = false,
  } = scope;
  const scoped = directoryBooks(books, scope);
  const activityIds = activityObjectId
    ? [activityObjectId]
    : objectIds.filter(id => scoped.some(b => b.ontologyObjectId === id));
  const projectBooks = projectId
    ? scoped.filter(
        b =>
          b.type === 'project' &&
          (b.projectId === projectId || b.linkedProjectIds?.includes(projectId))
      )
    : [];
  const owns = (book, id) => book.sourceId === id || book.knowledgeSourceIds?.includes(id);
  return scoped.filter(book => {
    if (book.type === 'company' && book.companySelected) return true;
    if (book.type === 'project' && activityIds.length)
      return new Set(activityIds).size === 1 && activityIds.includes(book.ontologyObjectId);
    if (book.type === 'project' && projectBooks.length) return projectBooks.includes(book);
    if (projectId && book.projectId) return book.projectId === projectId;
    if (discoverActivities && book.type === 'project' && book.ontologyObjectId) return true;
    return sourceIds.some(id => {
      if (!owns(book, id)) return false;
      if (book.type === 'company') return true;
      const matches = scoped.filter(b => b.type !== 'company' && owns(b, id));
      return (
        matches.length === 1 ||
        (!!book.projectId && matches.every(b => b.projectId === book.projectId))
      );
    });
  });
}

export function changedCurrentDuties(claim, books, day) {
  if (claim.organizationUse !== 'current') return [];
  return (claim.organizationRefs || []).filter(ref => {
    const book = books.find(b => b.id === ref.bookId);
    const item = book?.refs.find(v => v.id === ref.id && v.version === ref.version);
    const team =
      ref.teamRef &&
      book?.groups?.find(v => v.id === ref.teamRef.id && v.version === ref.teamRef.version);
    return (
      !item ||
      item.current === false ||
      !inDutyPeriod(item, day) ||
      (ref.teamRef && (!team || team.current === false))
    );
  });
}

export function organizationHistoryFor(books, claim) {
  const kind = directoryClaimKind(claim);
  if (!kind) return '';
  if (directoryOwnsOrganization(claim.ontologyId)) return 'history:' + kind;
  const scope = organizationBooksFor(books, claimDirectoryScope(claim));
  return scope.length ? 'history:' + kind : '';
}

function organizationOwnsStructure(books, sources, claims) {
  return (
    !!books.length &&
    sources.length > 0 &&
    sources.every(
      s =>
        organizationBooksFor(books, { ontologyId: books[0].ontologyId, sourceIds: [s.id] }).length >
        0
    ) &&
    !claims.some(
      c =>
        (c.claimType === 'assignment' || c.relationType === 'parent') &&
        !organizationHistoryFor(books, c)
    )
  );
}

export function organizationPolicy(ontologyId, books, sources, claims) {
  const byOntology = directoryOwnsOrganization(ontologyId);
  const delegated = byOntology || organizationOwnsStructure(books, sources, claims);
  return {
    organizationManaged: byOntology || books.length > 0,
    allOrganizationManaged: delegated,
    directoryBooks: books.map(({ id, name, type, ontologyObjectId, version }) => ({
      id,
      name,
      type,
      activityObjectId: ontologyObjectId,
      version,
    })),
    knowledgeTypes: delegated
      ? KNOWLEDGE_TYPES.filter(t => t.key !== 'assignment')
      : KNOWLEDGE_TYPES,
    ...(byOntology
      ? {
          organizationPolicy: {
            owner: 'people',
            version: directoryPolicyVersion,
            guidance: directoryGuidance,
            directoryTool: 'read_organization_directory',
            leadTool: 'submit_organization_lead',
          },
        }
      : {}),
  };
}

export function businessStructure(type) {
  if (type.typeKey === 'role') {
    const description = '业务流程中的职责角色。具体承担人可在公司或本届项目名册中查询。';
    type = { ...type, description, body: type.body === type.description ? description : type.body };
  }
  if (!type.relations?.some(r => r.key === 'parent')) return type;
  return { ...type, relations: type.relations.filter(rule => rule.key !== 'parent') };
}
