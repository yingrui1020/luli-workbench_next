// The service validates required object references against this same definition returned to the UI.
export const KNOWLEDGE_TYPES = [
  {
    key: 'fact',
    name: '事实与规则',
    description: '描述一个对象的具体事实、口径或规则。',
    references: [{ key: 'objectId', label: '描述对象', required: true }],
  },
  {
    key: 'assignment',
    name: '人员任职',
    description: '人员在某组织承担某角色；三个引用共同组成一条任职知识。',
    references: [
      { key: 'personId', label: '人员', kind: 'person', required: true },
      { key: 'roleId', label: '角色', kind: 'role', required: true },
      { key: 'orgUnitId', label: '组织', kind: 'orgUnit', required: true },
    ],
  },
  {
    key: 'relation',
    name: '对象关系',
    description: '两个不同对象之间的有向关系，起点类型决定允许的关系和终点类型。',
    references: [
      { key: 'fromId', label: '起点对象', required: true },
      { key: 'toId', label: '终点对象', required: true },
    ],
  },
];
export const isTermConcept = object =>
  object?.kind === 'concept' && String(object.fields?.category || '').includes('术语');
export const isTermDefinition = (claim, subject) =>
  claim?.claimType === 'fact' && (claim.termDefinition ?? isTermConcept(subject));
