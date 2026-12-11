import { escape as e, button as b } from '../core/ui.mjs';

const dat = (name, value) => 'data-' + name + '="' + e(value ?? '') + '"';

/**
 * Clean machine IDs (Feishu doc tokens, message IDs, block/comment IDs) out of
 * reviewer prose while preserving the original text for audit disclosure.
 */
export function humanizeDecisionText(raw) {
  const original = String(raw || '').trim();
  if (!original) return { text: '', hadRawIds: false, original: '' };
  let text = original;

  // Parenthesized figure/doc IDs: （图 LqOvdZO7...，Test Merchant 测试店铺） -> （Test Merchant 测试店铺）
  text = text.replace(/（图\s*[A-Za-z0-9]{16,}[，,]\s*([^）]+)）/g, '（$1）');
  text = text.replace(/（(?:图\s*)?[A-Za-z0-9]{16,}(?:-[A-Za-z0-9]+)*）/g, '');
  text = text.replace(/图\s+[A-Za-z0-9]{16,}/g, '对应配图');
  // Message resource / attachment IDs: om_x100...-resource-1
  text = text.replace(
    /((?:录屏|首帧|截图|图片|附件|视频)\s*)om_x[0-9a-f]{12,}(?:-resource-\d+)?/gi,
    '$1'
  );
  text = text.replace(/om_x[0-9a-f]{12,}-resource-\d+/gi, '对应附件');
  // Message IDs: om_x100...
  text = text.replace(/((?:群消息|消息)\s*)om_x[0-9a-f]{12,}/gi, '$1');
  text = text.replace(/\bom_x[0-9a-f]{12,}\b/gi, '该群消息');
  // Comment IDs: comment-767346...
  text = text.replace(/(评论\s*)comment-\d{6,}/gi, '$1');
  text = text.replace(/\bcomment-\d{6,}\b/gi, '该文档评论');
  // Table row anchors: <20+ alnum token>-row-2
  text = text.replace(/\b[A-Za-z0-9]{16,}-row-(\d+)\b/g, '第 $1 行');
  // Doc / block / wiki tokens after explicit nouns (旧 / 锚 / 表 / 文档)
  text = text.replace(/旧\s+[A-Za-z0-9]{18,}(?:-[A-Za-z0-9]+)*/g, '旧版文档');
  text = text.replace(/锚\s+[A-Za-z0-9]{18,}(?:-[A-Za-z0-9]+)*/g, '文档');
  text = text.replace(/((?:表|文档|表格|页面)\s*)[A-Za-z0-9]{18,}(?:-[A-Za-z0-9]+)*/g, '$1');
  // Truncated token stubs after 表 (e.g. "表 KV4… 第 6 行")
  text = text.replace(/((?:表|文档)\s*)[A-Z][A-Za-z0-9]{1,6}…/g, '$1');
  // Remaining standalone long mixed-case Feishu tokens (>= 20 chars containing both letters & digits)
  text = text.replace(
    /\b(?=[A-Za-z0-9]{20,}\b)(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9_-]{20,}\b/g,
    '对应文档'
  );

  // Tidy whitespace left behind by removed tokens
  text = text
    .replace(/\s+([，。；：、！？）」】])/g, '$1')
    .replace(/([（「【])\s+/g, '$1')
    .replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { text, hadRawIds: text !== original, original };
}

function tokenizeForDiff(str) {
  const s = String(str || '');
  if (!s) return [];
  const fine = s.match(/[A-Za-z0-9._%+-]+|\s+|[^\sA-Za-z0-9]/g) || [];
  if (fine.length <= 420) return fine;
  return s.match(/[^，。；！？、\n]+[，。；！？、\n]?|\n/g) || [s];
}

function coalesceDiffOps(ops) {
  // 1. Merge consecutive identical op types
  const mergeSame = list => {
    const out = [];
    for (const [type, text] of list) {
      const last = out.at(-1);
      if (last && last[0] === type) last[1] += text;
      else out.push([type, text]);
    }
    return out;
  };
  let cur = mergeSame(ops);
  // 2. Absorb tiny 1-3 char 'eq' islands surrounded by edits so prose never turns into confetti
  let changed = true;
  while (changed) {
    changed = false;
    const next = [];
    for (let i = 0; i < cur.length; i++) {
      const [type, text] = cur[i];
      const prev = next.at(-1);
      const after = cur[i + 1];
      if (
        type === 'eq' &&
        text.trim().length <= 3 &&
        prev &&
        prev[0] !== 'eq' &&
        after &&
        after[0] !== 'eq'
      ) {
        next.push(['del', text], ['add', text]);
        changed = true;
      } else {
        next.push([type, text]);
      }
    }
    // Re-order adjacent del/add runs so deletions appear cleanly before insertions
    const reordered = [];
    let i = 0;
    while (i < next.length) {
      if (next[i][0] === 'eq') {
        reordered.push(next[i]);
        i++;
      } else {
        let dels = '';
        let adds = '';
        while (i < next.length && next[i][0] !== 'eq') {
          if (next[i][0] === 'del') dels += next[i][1];
          else adds += next[i][1];
          i++;
        }
        if (dels) reordered.push(['del', dels]);
        if (adds) reordered.push(['add', adds]);
      }
    }
    cur = mergeSame(reordered);
  }
  return cur;
}

/**
 * Compute escaped inline diff HTML highlighting deletions and insertions,
 * plus a similarity score so heavily rewritten paragraphs default to side-by-side view.
 */
export function buildInlineDiffHtml(beforeText, afterText) {
  const before = String(beforeText || '').trim();
  const after = String(afterText || '').trim();
  if (!before && !after) return { kind: 'empty', html: '', similarity: 1, heavyRewrite: false };
  if (!before) {
    return {
      kind: 'new',
      html: `<ins class="rh-diff-add">${e(after)}</ins>`,
      similarity: 0,
      heavyRewrite: false,
    };
  }
  if (before === after) {
    return { kind: 'unchanged', html: e(after), similarity: 1, heavyRewrite: false };
  }

  const a = tokenizeForDiff(before);
  const bTokens = tokenizeForDiff(after);
  const m = a.length;
  const n = bTokens.length;

  // Guard against extreme pathological lengths
  if (m * n > 200000) {
    return {
      kind: 'changed',
      html: `<del class="rh-diff-del">${e(before)}</del><ins class="rh-diff-add">${e(after)}</ins>`,
      similarity: 0,
      heavyRewrite: true,
    };
  }

  // Classic LCS DP table stored flat in Uint16Array for speed & low memory
  const stride = n + 1;
  const dp = new Uint16Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === bTokens[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === bTokens[j]) {
      ops.push(['eq', a[i]]);
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      ops.push(['del', a[i]]);
      i++;
    } else {
      ops.push(['add', bTokens[j]]);
      j++;
    }
  }
  while (i < m) ops.push(['del', a[i++]]);
  while (j < n) ops.push(['add', bTokens[j++]]);

  const merged = coalesceDiffOps(ops);
  const eqChars = merged.reduce((sum, [t, c]) => sum + (t === 'eq' ? c.length : 0), 0);
  const maxChars = Math.max(before.length, after.length, 1);
  const similarity = eqChars / maxChars;
  const editSpans = merged.filter(([t]) => t !== 'eq').length;
  const heavyRewrite = similarity < 0.55 || editSpans > 10;

  const html = merged
    .map(([type, chunk]) => {
      if (type === 'del') return `<del class="rh-diff-del">${e(chunk)}</del>`;
      if (type === 'add') return `<ins class="rh-diff-add">${e(chunk)}</ins>`;
      return e(chunk);
    })
    .join('');

  return { kind: 'changed', html, similarity, heavyRewrite };
}

function safeExternalUrl(value) {
  try {
    const parsed = new URL(value);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.href : '';
  } catch {
    return '';
  }
}

function evidenceActionsHtml(ref) {
  const href = safeExternalUrl(ref?.sourceUrl);
  const feishuLink = href
    ? `<a class="inline-action rh-ev-link" href="${e(href)}" target="_blank" rel="noopener noreferrer">在飞书打开 ↗</a>`
    : '';
  const archiveBtn = ref?.sourceId
    ? b(
        '查看留痕',
        'evidence',
        dat('source', ref.sourceId) +
          ' ' +
          dat('snapshot', ref.snapshotId || '') +
          ' ' +
          dat('block', ref.blockId || '') +
          ' ' +
          dat('image', ref.imageId || ''),
        `inline-action rh-ev-link${href ? ' muted' : ''}`
      )
    : '';
  if (!feishuLink && !archiveBtn) return '';
  return `<div class="rh-ev-actions">${feishuLink}${archiveBtn}</div>`;
}

export function renderEvidenceCard(ref, { status = '' } = {}) {
  const statusMap = {
    removed: ['移除依据', 'is-removed'],
    added: ['新增依据', 'is-added'],
    kept: ['保留依据', 'is-kept'],
  };
  const badge = statusMap[status]
    ? `<span class="rh-ev-status ${statusMap[status][1]}">${statusMap[status][0]}</span>`
    : '';
  const typeTag = ref?.sourceType
    ? `<span class="rh-ev-type">${e(ref.sourceType)}</span>`
    : ref?.imageId
      ? '<span class="rh-ev-type">图片</span>'
      : '';
  const title = ref?.sourceTitle || '引用资料';
  const href = safeExternalUrl(ref?.sourceUrl);
  const titleNode = href
    ? `<a class="rh-ev-title rh-ev-title-link" href="${e(href)}" target="_blank" rel="noopener noreferrer" title="在飞书打开：${e(title)}">${e(title)}</a>`
    : `<strong class="rh-ev-title" title="${e(title)}">${e(title)}</strong>`;
  const quoteText =
    ref?.quote || (ref?.imageId ? '原图引用，可点击右上角「查看留痕」核对归档图片位置。' : '');
  return `<article class="rh-ev-card${status === 'removed' ? ' is-removed' : ''}">
    <header class="rh-ev-head">
      <div class="rh-ev-meta">${badge}${typeTag}${titleNode}</div>
      ${evidenceActionsHtml(ref)}
    </header>
    ${quoteText ? `<blockquote class="rh-ev-quote">${e(quoteText)}</blockquote>` : ''}
  </article>`;
}

export function renderRecordDiffView(rec, { diffMode = 'auto', showTitle = false } = {}) {
  const diff = buildInlineDiffHtml(rec.beforeText, rec.text);
  const canToggleSplit = Boolean(
    rec.beforeText && rec.text && rec.beforeText.trim() !== rec.text.trim()
  );
  const effectiveMode =
    diffMode === 'inline' || diffMode === 'split'
      ? diffMode
      : diff.heavyRewrite
        ? 'split'
        : 'inline';
  const modeSwitcher = canToggleSplit
    ? `<div class="rh-diff-switch" role="group" aria-label="对比视图">
        ${b('行内高亮', 'history-diff-mode', dat('mode', 'inline'), `rh-diff-tab ${effectiveMode === 'inline' ? 'is-active' : ''}`)}
        ${b('左右原文', 'history-diff-mode', dat('mode', 'split'), `rh-diff-tab ${effectiveMode === 'split' ? 'is-active' : ''}`)}
      </div>`
    : '';

  let bodyHtml = '';
  if (diff.kind === 'empty') {
    bodyHtml = '<p class="small muted">无正文内容</p>';
  } else if (diff.kind === 'unchanged') {
    bodyHtml = `<div class="rh-diff-box"><p class="rh-diff-unchanged-note">正文无改动，仅调整了下方原文依据</p><p class="rh-diff-prose">${diff.html}</p></div>`;
  } else if (diff.kind === 'new') {
    bodyHtml = `<div class="rh-diff-box"><p class="rh-diff-new-note">新增知识内容</p><p class="rh-diff-prose">${e(rec.text)}</p></div>`;
  } else if (effectiveMode === 'split') {
    bodyHtml = `<div class="rh-diff-split">
      <div class="rh-diff-col is-before"><span class="rh-diff-col-label">修改前（现行版本）</span><p class="rh-diff-prose">${e(rec.beforeText)}</p></div>
      <div class="rh-diff-col is-after"><span class="rh-diff-col-label">修改后（本次待发布）</span><p class="rh-diff-prose">${e(rec.text)}</p></div>
    </div>`;
  } else {
    bodyHtml = `<div class="rh-diff-box"><p class="rh-diff-prose">${diff.html}</p></div>`;
  }

  const changes = Array.isArray(rec.evidenceChanges) ? rec.evidenceChanges : [];
  const evSummary =
    rec.beforeEvidenceCount != null && rec.beforeEvidenceCount !== rec.evidenceCount
      ? `原文依据变动（${rec.beforeEvidenceCount} → ${rec.evidenceCount} 处）`
      : changes.length
        ? `原文依据明细（${changes.length} 处）`
        : rec.evidenceCount
          ? `原文依据（${rec.evidenceCount} 处）`
          : '';
  const evHtml = changes.length
    ? `<div class="rh-ev-section"><div class="rh-diff-head"><span>${e(evSummary)}</span></div><div class="rh-ev-list">${changes
        .map(item => renderEvidenceCard(item, { status: item.status }))
        .join('')}</div></div>`
    : evSummary
      ? `<p class="small muted">${e(evSummary)}</p>`
      : '';

  const titleHtml = showTitle
    ? `<div class="rh-rec-title-row"><strong>${e(rec.name || rec.id)}</strong>${rec.businessObject ? `<span class="rh-biz-pill">${e(rec.businessObject)}</span>` : ''}</div>`
    : '';
  const diffTitle = !canToggleSplit
    ? diff.kind === 'new'
      ? '待发布正文'
      : '正文内容'
    : effectiveMode === 'split'
      ? '正文改动对照（修改前 vs 修改后）'
      : '正文改动对照（红删 / 绿增）';

  return `<div class="rh-rec-diff-block">
    ${titleHtml}
    <div class="rh-diff-head"><span>${diffTitle}</span>${modeSwitcher}</div>
    ${bodyHtml}
    ${evHtml}
  </div>`;
}

export function splitReadableParagraphs(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const explicit = s
    .split(/\n+/)
    .map(p => p.trim())
    .filter(Boolean);
  if (explicit.length > 1) return explicit;
  // Break long single-block prose cleanly at natural Chinese contrast cues or sentence groups
  const withCues = s.replace(
    /([。！？])((?:旧记录|对外版|两版|另，|需注意|实际校验|其中|但需注意|此外|背景|方案|原件))/g,
    '$1\n$2'
  );
  const cued = withCues
    .split(/\n+/)
    .map(p => p.trim())
    .filter(Boolean);
  if (cued.length > 1) return cued;
  if (s.length <= 160) return [s];
  const sentences = s.match(/[^。！？]+[。！？]?/g) || [s];
  const paras = [];
  let buf = '';
  for (const sent of sentences) {
    if (buf && (buf + sent).length > 140) {
      paras.push(buf.trim());
      buf = sent;
    } else {
      buf += sent;
    }
  }
  if (buf.trim()) paras.push(buf.trim());
  return paras;
}

export function renderDecisionBackgroundHtml(issue, { bgExpanded = false } = {}) {
  const cleanedDesc = humanizeDecisionText(issue?.description || '');
  const records = (issue?.records || [])
    .map(rec => ({
      name: rec.name || '',
      cleaned: humanizeDecisionText(rec.text || ''),
    }))
    .filter(rec => rec.cleaned.text);

  const hasRecords = records.length > 0;
  let bgHtml = '';
  if (hasRecords) {
    const allParas = [];
    for (const rec of records) {
      const paras = splitReadableParagraphs(rec.cleaned.text);
      for (const p of paras) allParas.push({ recName: rec.name, text: p });
    }
    const maxPreviewChars = 380;
    const previewParas = [];
    let charCount = 0;
    for (const item of allParas) {
      if (previewParas.length < 2 || charCount + item.text.length <= maxPreviewChars) {
        previewParas.push(item);
        charCount += item.text.length;
      } else {
        break;
      }
    }
    const isTruncated = !bgExpanded && previewParas.length < allParas.length;
    const shown = bgExpanded ? allParas : previewParas;
    const toggleBtn = isTruncated
      ? b(
          `展开完整背景（共 ${allParas.length} 段）`,
          'history-bg-toggle',
          dat('expanded', '1'),
          'inline-action rh-bg-toggle'
        )
      : bgExpanded && previewParas.length < allParas.length
        ? b('收起部分背景', 'history-bg-toggle', dat('expanded', '0'), 'inline-action rh-bg-toggle')
        : '';
    bgHtml = `<div class="rh-decision-bg">
      <div class="rh-decision-label">事件背景（AI 读到的两方说法与依据情况）</div>
      <div class="rh-decision-paras">${shown.map(item => `<p>${e(item.text)}</p>`).join('')}</div>
      ${toggleBtn}
    </div>`;
  }

  const rawDetails = cleanedDesc.hadRawIds
    ? `<details class="rh-raw-note"><summary>查看原始审查记录（含定位编号）</summary><p>${e(cleanedDesc.original)}</p></details>`
    : '';
  const askLabel = hasRecords ? '审查员补充说明（需你确认）' : '需要确认的问题';
  const descText = cleanedDesc.text || issue?.description || '';
  const askHtml = descText
    ? `<div class="rh-decision-ask">
        <div class="rh-decision-label">${askLabel}</div>
        <p class="rh-decision-ask-text">${e(descText)}</p>
        ${rawDetails}
      </div>`
    : '';

  return `<section class="rh-decision-card">${bgHtml}${askHtml}</section>`;
}

export function renderDecisionEvidenceList(sources = [], { expanded = false } = {}) {
  if (!sources.length) return '';
  const limit = 3;
  const visible = expanded ? sources : sources.slice(0, limit);
  const hiddenCount = sources.length - visible.length;
  const toggleHtml =
    hiddenCount > 0
      ? b(
          `展开其余 ${hiddenCount} 条依据（共 ${sources.length} 条）`,
          'history-refs-toggle',
          dat('expanded', '1'),
          'rh-refs-toggle'
        )
      : sources.length > limit
        ? b('收起多余依据', 'history-refs-toggle', dat('expanded', '0'), 'rh-refs-toggle')
        : '';
  return `<section class="rh-drawer-section rh-ev-drawer-section">
    <div class="rh-section-head"><h3>原文依据（${sources.length} 条）</h3><span class="small muted">优先在飞书查阅原文，留痕快照用于核对归档位置</span></div>
    <div class="rh-ev-list">${visible.map(ref => renderEvidenceCard(ref)).join('')}</div>
    ${toggleHtml}
  </section>`;
}
