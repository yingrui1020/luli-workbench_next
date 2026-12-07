// The same published groups drive the knowledge list and read_ontology.
export function topicSections(groups) {
  const sections = new Map();
  for (const group of groups) {
    if (!sections.has(group.section)) sections.set(group.section, { topics: 0, ids: new Set() });
    const section = sections.get(group.section);
    section.topics++;
    for (const id of group.claimIds) section.ids.add(id);
  }
  return [...sections].map(([section, value]) => ({
    section,
    topicCount: value.topics,
    claimCount: value.ids.size,
  }));
}

export function matchingTopicIds(groups, section, topic) {
  return new Set(
    groups
      .filter(g => g.section === section && (!topic || g.topic === topic))
      .flatMap(g => g.claimIds)
  );
}

const normalized = text =>
  String(text || '')
    .normalize('NFKC')
    .toLowerCase();
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const commonWords = new Set(
  '多少 哪些 哪个 什么 怎么 怎样 如何 有没有 是否 当时 能不能 里面 一下 已经 目前 具体 可以 需要 知道 查看 查询 想问 关于 这个 那个 我们 相关 取得'.split(
    ' '
  )
);

export function findTopics(groups, query, records) {
  const phrase = normalized(query).slice(0, 300).trim();
  if (!phrase) return groups;
  const terms = new Set(
    [...segmenter.segment(phrase)]
      .filter(s => s.isWordLike)
      .map(s => s.segment)
      .filter(s => (s.length > 1 || /^\d$/.test(s)) && !commonWords.has(s))
  );
  // Business names can span word boundaries, for example 商/城 and 绑/卡.
  for (const [part] of phrase.matchAll(/\p{Script=Han}{2,}/gu)) {
    for (let i = 0; i < part.length - 1; i++) {
      const pair = part.slice(i, i + 2);
      if (!commonWords.has(pair)) terms.add(pair);
    }
  }
  const words = [...terms];
  if (!words.length)
    return groups.filter(
      g => normalized(g.topic).includes(phrase) || normalized(g.section).includes(phrase)
    );
  const byId = new Map(records.map(r => [r.id, r]));
  const titles = new Map(),
    objects = new Map();
  for (const g of groups)
    for (const id of g.claimIds) {
      if (titles.has(id)) continue;
      const claim = byId.get(id);
      titles.set(id, normalized(claim?.name));
      const names = [claim?.objectId, claim?.fromId, claim?.toId]
        .map(ref => byId.get(ref))
        .filter(Boolean)
        .flatMap(r => [r.name, ...(r.aliases || [])]);
      objects.set(id, normalized(names.join('\n')));
    }
  const frequencies = words.map(() => 0);
  const rows = groups.map(group => {
    const topic = normalized(group.topic),
      section = normalized(group.section);
    const weights = words.map((word, i) => {
      let weight = topic.includes(word) ? 5 : section.includes(word) ? 2 : 0;
      if (weight < 5 && group.claimIds.some(id => titles.get(id).includes(word)))
        weight = Math.max(weight, 3);
      if (!weight && group.claimIds.some(id => objects.get(id).includes(word))) weight = 1;
      if (weight) frequencies[i]++;
      return weight;
    });
    return { group, weights, exact: topic === phrase ? 30 : topic.includes(phrase) ? 12 : 0 };
  });
  const specificity = words.map((word, i) => {
    const idf = Math.log1p(groups.length / Math.max(1, frequencies[i]));
    return /^[a-z][a-z\d-]+$/.test(word) ? 2.5 * idf : idf;
  });
  return rows
    .map(row => ({
      group: row.group,
      score: row.weights.reduce((sum, w, i) => sum + w * specificity[i], row.exact),
    }))
    .filter(row => row.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.group.section.localeCompare(b.group.section, 'zh-CN') ||
        a.group.topic.localeCompare(b.group.topic, 'zh-CN')
    )
    .map(row => row.group);
}
