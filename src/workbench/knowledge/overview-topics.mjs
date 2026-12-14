import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { guideReferenceIds, formatGuideReference } from './guide-markdown.mjs';
import { tokenizeMarkdown } from '../../shared/markdown-structure.mjs';
import { overviewSections } from './reading-context.mjs';

const name = s =>
  typeof s === 'string' && !!s.trim() && s === s.trim() && s.length <= 120 && !/[\r\n#？?]/.test(s);
export const topicKey = g => g.section + ' · ' + g.topic;
export const topicAuditHash = (version, groups) => sha(canonical([version, groups]));

export function saveTopics(previous, updates, items) {
  if (!Array.isArray(updates) || !updates.length)
    throw new AppError('请提交本页知识所属的分项和业务事项');
  const saved = new Map(previous.map(g => [topicKey(g), g]));
  for (const update of updates) {
    const { section, topic, numbers = [], removeNumbers = [] } = update;
    if (!name(section) || !name(topic) || section.includes(' · ') || topic.includes(' · '))
      throw new AppError('分项和事项须用简洁的业务名称');
    const key = topicKey(update);
    if (update.remove) {
      saved.delete(key);
      continue;
    }
    if (
      ![numbers, removeNumbers].every(
        list =>
          Array.isArray(list) &&
          list.every(n => Number.isSafeInteger(n) && n >= 1 && n <= items.length)
      )
    )
      throw new AppError('知识序号超出本次范围');
    const ids = new Set(update.replace ? [] : saved.get(key)?.claimIds || []);
    for (const n of removeNumbers) ids.delete(items[n - 1].id);
    for (const n of numbers) ids.add(items[n - 1].id);
    if (!ids.size && removeNumbers.length) {
      saved.delete(key);
      continue;
    }
    if (!ids.size) throw new AppError('每个事项至少需要一条知识');
    saved.set(key, { section, topic, claimIds: [...ids].sort() });
  }
  return [...saved.values()];
}

export function composeTopicOverview(opening, sections, items) {
  if (!opening?.trim() || !Array.isArray(sections) || !sections.length)
    throw new AppError('请提交总览和分项正文');
  const cite = s =>
    s.trim().replace(/\[\[(\d+)\]\]/g, (_, n) => {
      const claim = items[Number(n) - 1];
      if (!claim) throw new AppError('正文中的知识序号超出范围');
      return formatGuideReference(claim.id, claim.name);
    });
  const chunks = [cite(opening)];
  for (const { section, introduction } of sections) {
    if (!name(section) || !introduction?.trim()) throw new AppError('每个业务分项需要标题和短段落');
    chunks.push('## ' + section, cite(introduction));
  }
  return chunks.join('\n\n');
}

function hasTrailingReferenceList(body) {
  return tokenizeMarkdown(body).some(block => {
    if (block.type !== 'paragraph') return false;
    let count = 0;
    for (const token of block.tokens) {
      if (token.type === 'link' && token.href.startsWith('knowledge:')) count++;
      else if (
        token.type !== 'br' &&
        (token.type !== 'text' || /[^\s、，,；;。.!！]/u.test(token.text))
      )
        count = 0;
    }
    return count > 2;
  });
}

export function checkTopicCoverage(body, groups, usable) {
  if (!Array.isArray(groups) || !groups.length)
    throw new AppError('尚未登记本次可用知识的业务事项');
  const bySection = new Map(),
    covered = new Set();
  for (const group of groups) {
    if (
      !name(group.section) ||
      !name(group.topic) ||
      !Array.isArray(group.claimIds) ||
      !group.claimIds.length
    )
      throw new AppError('业务事项或知识归属不完整');
    if (!bySection.has(group.section)) bySection.set(group.section, new Set());
    for (const id of group.claimIds) {
      if (!usable.has(id)) throw new AppError('事项包含已失效的知识：' + id);
      bySection.get(group.section).add(id);
      covered.add(id);
    }
  }
  if (usable.size !== covered.size)
    throw new AppError('尚有 ' + (usable.size - covered.size) + ' 条可用知识未归入业务事项');
  if (/^\s*\*\*.+[？?]\*\*\s*$/m.test(body) || /^#{1,6}\s+.*[？?]/m.test(body))
    throw new AppError('正文须按业务事项客观描述');
  const parts = overviewSections(body),
    headings = [...String(body).matchAll(/^## (.+)$/gm)].map(m => m[1]);
  const missing = [...bySection.keys()].filter(h => !headings.includes(h));
  const extra = headings.filter((h, i) => !bySection.has(h) || headings.indexOf(h) !== i);
  if (
    missing.length ||
    extra.length ||
    !parts.length ||
    /^\s*#/.test(body) ||
    parts.length !== headings.length + 1 ||
    new Set(headings).size !== headings.length ||
    headings.length !== bySection.size
  )
    throw new AppError(
      '正文需要一个开篇总览和每个业务分项各一段。缺少 ' +
        (missing.slice(0, 20).join('、') || '无') +
        '。多出或重复 ' +
        (extra.slice(0, 20).join('、') || '无') +
        '。用 view=sections 核对。'
    );
  const links = guideReferenceIds(body);
  if (links.some(id => !usable.has(id))) throw new AppError('正文引用需要当前可用知识');
  const invalid = [];
  for (const part of parts.slice(1)) {
    const ids = bySection.get(part.name),
      cites = guideReferenceIds(part.body);
    if (!ids || !cites.length || cites.some(id => !ids.has(id))) invalid.push(part.name);
    if (hasTrailingReferenceList(part.body))
      throw new AppError(
        '「' +
          part.name +
          '」段末连续罗列了知识标题。请把代表性引用放在对应陈述旁，其他明细用业务名称指引'
      );
  }
  if (invalid.length)
    throw new AppError(
      '请在「' +
        invalid.slice(0, 20).join('」「') +
        '」就近引用归入该分项、能支持正文的知识。用 view=sections 查询对应序号。'
    );
  return { sections: bySection.size, topics: groups.length, claims: covered.size };
}

export function priorTopics(db, runId) {
  if (!runId) return [];
  const row = db
    .prepare(
      "SELECT json_extract(payload,'$.overviewTopicWork') groups FROM agent_runs WHERE id=? AND json_extract(payload,'$.qualityReview.verdict')='passed'"
    )
    .get(runId);
  return row?.groups ? JSON.parse(row.groups) : [];
}
