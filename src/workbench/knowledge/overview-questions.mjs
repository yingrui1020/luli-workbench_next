import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { guideReferenceIds, formatGuideReference } from './guide-markdown.mjs';

// Numbers are local to one inventory. Published links and saved assignments always use stable IDs.
const inventoryVersion = items => sha(canonical(items.map(c => [c.id, c.version])));

export function overviewInventory(claims) {
  const items = claims
    .filter(c => c.usable && c.answerPolicy === 'usable')
    .sort((a, b) => a.id.localeCompare(b.id));
  return { items, version: inventoryVersion(items) };
}

// A submitted edition keeps its numbering through review and publication. Rebuild it only
// from still-usable claims and require the entire original ID/version list to match.
export function overviewEdition(corpus, { inventory, groups, previewOnly, publishedGeneration }) {
  if (inventory === corpus.version) return corpus;
  if (previewOnly || !Number.isSafeInteger(publishedGeneration) || !Array.isArray(groups))
    return null;
  const ids = new Set(groups.flatMap(g => g?.claimIds || []));
  if (!ids.size || ids.size >= corpus.items.length) return null;
  const items = corpus.items.filter(c => ids.has(c.id));
  if (items.length !== ids.size || inventoryVersion(items) !== inventory) return null;
  return { items, version: inventory };
}

export function questionPassages(body) {
  const questions = new Map();
  let current = null;
  for (const line of String(body || '').split(/\r?\n/)) {
    const match = /^\s*\*\*(.+[？?])\*\*\s*$/.exec(line);
    if (match) {
      current = match[1].trim();
      if (questions.has(current)) throw new AppError('同一问句在正文中出现两次：' + current);
      questions.set(current, '');
    } else if (/^#{1,6}\s/.test(line)) current = null;
    else if (current) questions.set(current, questions.get(current) + line + '\n');
  }
  return questions;
}

export function checkQuestionCoverage(body, groups, usable) {
  const passages = questionPassages(body),
    covered = new Set(),
    questions = new Set();
  if (!Array.isArray(groups) || !groups.length || !passages.size)
    throw new AppError('请在正文写出业务问句，并登记每个问题对应的可用知识');
  for (const group of groups) {
    if (!group || typeof group.question !== 'string')
      throw new AppError('知识归属需要有效的业务问句');
    const key = group.question,
      answer = passages.get(key);
    if (
      !answer?.trim() ||
      questions.has(key) ||
      !Array.isArray(group.claimIds) ||
      !group.claimIds.length
    )
      throw new AppError('知识归属须对应正文中唯一且有简答的问句：' + key);
    questions.add(key);
    const members = new Set(group.claimIds);
    for (const id of members) {
      if (!usable.has(id)) throw new AppError('问题引用了已失效或超出范围的知识：' + id);
      covered.add(id);
    }
    const direct = guideReferenceIds(answer);
    if (!direct.length || direct.some(id => !members.has(id)))
      throw new AppError('问句应就近链接能支持它的知识，所引条目须归入本题：' + key);
  }
  for (const key of passages.keys())
    if (!questions.has(key)) throw new AppError('这条问句缺少知识归属：' + key);
  const missing = [...usable].filter(id => !covered.has(id));
  if (missing.length)
    throw new AppError(
      '尚有 ' +
        missing.length +
        ' 条可用知识未归入具体业务问题，例如 ' +
        missing.slice(0, 4).join('、')
    );
  return { questions: questions.size, claims: covered.size };
}

export function changedOverview(record, prior) {
  return (
    record.overview !== prior?.overview ||
    canonical(record.overviewQuestions || []) !== canonical(prior?.overviewQuestions || [])
  );
}

export function writeQuestionGroups(previous, updates, inventory) {
  if (!Array.isArray(updates) || !updates.length) throw new AppError('请填写需要保存的业务问题');
  const byQuestion = new Map(previous.map(g => [g.question, g]));
  for (const update of updates) {
    const q = String(update.question || '').trim();
    if (!/^[^\n*]{2,160}[？?]$/.test(q)) throw new AppError('请用以问号结尾的具体业务问题');
    const old = byQuestion.get(q);
    if (update.remove === true) {
      byQuestion.delete(q);
      continue;
    }
    const numbers = update.numbers ?? [];
    if (
      !Array.isArray(numbers) ||
      numbers.some(n => !Number.isSafeInteger(n) || n < 1 || n > inventory.length)
    )
      throw new AppError('知识序号不在本轮目录内');
    const ids = numbers.map(n => inventory[n - 1].id);
    const claimIds = [...new Set([...(update.replace ? [] : old?.claimIds || []), ...ids])];
    const section = String(update.section ?? old?.section ?? '').trim();
    if (!section || /[\r\n]/.test(section) || !claimIds.length)
      throw new AppError('每个问题都要有分项和可用知识');
    const answer =
      update.answer == null
        ? (old?.answer ?? '')
        : String(update.answer)
            .trim()
            .replace(/\[\[(\d+)\]\]/g, (_, n) => {
              const c = inventory[Number(n) - 1];
              if (!c || !claimIds.includes(c.id))
                throw new AppError('正文中的序号须归入本题：' + n);
              return formatGuideReference(c.id, c.name);
            });
    byQuestion.set(q, { question: q, section, claimIds, answer });
  }
  return [...byQuestion.values()];
}

export function composeQuestionOverview(opening, sections, groups) {
  if (!String(opening || '').trim() || !Array.isArray(sections) || !sections.length)
    throw new AppError('请填写业务总览和分项');
  const paragraphs = [opening.trim()],
    covered = new Set();
  let previous = [];
  for (const { section, introduction } of sections) {
    const parts = String(section || '')
      .split(/\s*\/\s*/)
      .map(p => p.trim());
    if (covered.has(section) || parts.some(s => !s) || parts.length > 3)
      throw new AppError('请提供唯一且有效的分项路径');
    const rows = groups.filter(g => g.section === section);
    if (!rows.length) throw new AppError('分项没有已登记的业务问题：' + section);
    let shared = 0;
    while (shared < parts.length && parts[shared] === previous[shared]) shared++;
    for (let level = shared; level < parts.length; level++)
      paragraphs.push('#'.repeat(level + 2) + ' ' + parts[level]);
    if (introduction?.trim()) paragraphs.push(introduction.trim());
    for (const g of rows) {
      if (!g.answer?.trim()) throw new AppError('问句还没有简答和查证路径：' + g.question);
      paragraphs.push('**' + g.question + '**', g.answer);
    }
    covered.add(section);
    previous = parts;
  }
  if (groups.some(g => !covered.has(g.section))) throw new AppError('分项清单遗漏了已登记的问题');
  return paragraphs.join('\n\n');
}

export function priorQuestionGroups(record, usable) {
  if (!Array.isArray(record?.overviewQuestions)) return [];
  const passages = questionPassages(record.overview);
  return record.overviewQuestions
    .filter(g => passages.has(g.question))
    .map(g => ({
      question: g.question,
      section: g.section,
      answer: passages.get(g.question).trim(),
      claimIds: g.claimIds.filter(id => usable.has(id)),
    }))
    .filter(g => g.claimIds.length);
}
