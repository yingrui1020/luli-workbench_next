import { escape as e } from '../core/ui.mjs';
import { sectionMarkdown, dutyMarkdown, documentBasis } from './project-document-model.mjs';

const scratch = new Map();
const docButton = (action, label, primary = false) =>
  '<button type="button" class="' +
  (primary ? 'primary' : 'secondary') +
  '" data-project-doc="' +
  action +
  '">' +
  e(label) +
  '</button>';

export function sharedDutyGroups(bookId, duties, siblings) {
  const references = siblings.map(({ id, links }) => {
    const ids = new Set();
    for (const href of links) {
      if (!href.startsWith('#')) continue;
      const route = new URLSearchParams(href.slice(1));
      if (route.get('view') !== 'orgbooks' || route.get('bookId') !== bookId) continue;
      if (
        (route.has('module') && route.get('module') !== 'people') ||
        (route.has('type') && route.get('type') !== 'project')
      )
        continue;
      if (['version', 'teamId', 'teamVersion', 'tab'].some(key => route.has(key))) continue;
      if (route.get('id')) ids.add(route.get('id'));
    }
    return { id, ids };
  });
  const shared = [];
  for (const [scope, rows] of Map.groupBy(
    duties.filter(duty => duty.scope),
    duty => duty.scope
  )) {
    const readers = references.filter(reader => rows.some(row => reader.ids.has(row.id)));
    if (readers.length > 1 && readers.every(reader => rows.every(row => reader.ids.has(row.id)))) {
      shared.push({ scope, rows, targets: readers.map(reader => reader.id) });
    }
  }
  return shared;
}

export function createProjectDocument(context, preview) {
  const {
    app,
    api,
    live,
    integrated,
    book,
    nodes,
    roles,
    roots,
    children,
    path,
    activeNode,
    picked,
    history,
    current,
    citedTeam,
    base,
    detailRoute,
    notesFor,
    nodeLabel,
    link,
    href,
    renderMarkdown,
    sourceLinks,
    propertyTab,
    onStructure,
  } = context;
  const grouped = Map.groupBy(roles, row => row.parentId),
    edits = new Map(),
    readErrors = new Set();
  const record = picked || null,
    properties = Boolean(propertyTab);
  const target = record ? detailRoute : { ...base, node: activeNode?.id || 'all' };
  const subject = record ? record.name : activeNode ? nodeLabel(activeNode) : '全部分工';
  const keyFor = node =>
    (preview ? 'luli:project-document-demo:' : 'project-document:') + book.id + ':' + node.id;
  const key = activeNode ? keyFor(activeNode) : null;
  const rowsFor = node => grouped.get(node.id) || [];
  const basisFor = node => documentBasis(node, rowsFor(node));
  const editFor = node => {
    if (!preview) return null;
    if (!edits.has(node.id)) {
      try {
        edits.set(node.id, preview.read(keyFor(node)));
      } catch {
        edits.set(node.id, null);
        readErrors.add(node.id);
      }
    }
    return edits.get(node.id);
  };
  const bodyFor = node =>
    editFor(node)?.markdown ??
    node.documentMarkdown ??
    sectionMarkdown(node, rowsFor(node), notesFor);
  const directNodes = activeNode
    ? [
        activeNode,
        ...nodes.filter(
          v => v.id !== activeNode.id && path(v.id).some(n => n.id === activeNode.id)
        ),
      ]
    : nodes;
  const layouts = new Map();
  let panel,
    editor,
    opening,
    shut = false,
    saving = false;

  function location() {
    return (
      '<nav class="org-location org-project-location" aria-label="当前项目">' +
      link('项目列表', { type: 'project' }) +
      '<span aria-hidden="true">/</span><strong>' +
      e(book.name) +
      '</strong></nav>'
    );
  }
  function tabs() {
    return (
      '<nav class="view-segments org-doc-tabs" aria-label="分工详情">' +
      [
        ['分工信息', false],
        ['属性', true],
      ]
        .map(([name, isProperties]) =>
          link(
            name,
            { ...target, tab: isProperties ? 'properties' : null },
            'class="view-segment' +
              (properties === isProperties ? ' active' : '') +
              '"' +
              (properties === isProperties ? ' aria-current="page"' : '')
          )
        )
        .join('') +
      '</nav>'
    );
  }
  function heading(action = '') {
    return '<div class="detail-heading"><h2>' + e(subject) + '</h2>' + action + '</div>';
  }
  function readingLayout(node) {
    if (layouts.has(node.id)) return layouts.get(node.id);
    const body = bodyFor(node),
      nested = children.get(node.id) || [],
      duties = rowsFor(node);
    const layout = { html: body ? renderMarkdown(node, body) : '', shared: [] };
    layouts.set(node.id, layout);
    if (!body || nested.length < 2 || !duties.some(v => v.scope)) return layout;

    // Imported chapter links identify the shared records even after a team is renamed.
    const template = document.createElement('template');
    const siblings = nested.map(child => {
      template.innerHTML = renderMarkdown(child, child.documentMarkdown ?? notesFor(child).body);
      return {
        id: child.id,
        links: Array.from(template.content.querySelectorAll('a[href^="#"]'), a =>
          a.getAttribute('href')
        ),
      };
    });
    const groups = sharedDutyGroups(book.id, duties, siblings);
    if (!groups.length) return layout;
    template.innerHTML = layout.html;
    const doc = template.content.firstElementChild;
    const headings = [...doc.querySelectorAll(':scope > h4')];
    for (const group of groups) {
      const matches = headings.filter(h => h.textContent === group.scope);
      if (matches.length !== 1) continue;
      // Move the rendered Markdown section intact, including locally edited names, notes and links.
      const block = doc.cloneNode(false);
      let element = matches[0];
      do {
        const next = element.nextElementSibling;
        block.append(element);
        element = next;
      } while (element && !element.matches('h1,h2,h3,h4'));
      layout.shared.push({ ...group, owner: node, html: block.outerHTML });
    }
    if (layout.shared.length) layout.html = doc.childElementCount ? doc.outerHTML : '';
    return layout;
  }
  function sharedFor(node) {
    const parent = node && path(node.id).at(-2);
    return parent
      ? readingLayout(parent).shared.filter(group => group.targets.includes(node.id))
      : [];
  }
  function sharedReading(group, standalone = false) {
    const owner = group.owner;
    return (
      '<section class="org-project-section" data-org-shared-from="' +
      e(owner.id) +
      '">' +
      group.html +
      (standalone
        ? '<p class="org-note">共用分工由「' +
          link(nodeLabel(owner), { ...base, node: owner.id }) +
          '」维护。</p>'
        : '') +
      '</section>'
    );
  }
  function readNode(node, depth, showTitle) {
    const tag = 'h' + Math.min(depth, 6),
      nested = children.get(node.id) || [],
      layout = readingLayout(node);
    const inherited = node.id === activeNode?.id ? sharedFor(node) : [];
    const descendants = nested
      .map(
        child =>
          readNode(child, showTitle ? depth + 1 : depth, true) +
          layout.shared
            .filter(group => group.targets.at(-1) === child.id)
            .map(group => sharedReading(group))
            .join('')
      )
      .join('');
    return (
      '<section class="org-project-section" data-org-chapter="' +
      e(node.id) +
      '">' +
      (showTitle
        ? '<' + tag + '>' + link(nodeLabel(node), { ...base, node: node.id }) + '</' + tag + '>'
        : '') +
      (layout.html ||
        (!nested.length && !inherited.length
          ? '<p class="org-empty">这个板块还没有分工。</p>'
          : '')) +
      descendants +
      inherited.map(group => sharedReading(group, true)).join('') +
      '</section>'
    );
  }
  function recordInformation() {
    const text =
      record.kind === 'duty'
        ? dutyMarkdown(record, notesFor(record).body)
        : (record.documentMarkdown ?? notesFor(record).body);
    const owner = record.kind === 'node' ? record.id : record.parentId;
    return (
      '<p class="org-note">' +
      (history ? '引用时的分工 · 第 ' + e(record.version) + ' 版' : '名单中的分工记录') +
      (owner ? '　' + link('查看当前板块', { ...base, node: owner }) : '') +
      '</p>' +
      (record.documentNote ? '<p class="org-note">' + e(record.documentNote) + '</p>' : '') +
      (record.scope ? '<h3>' + e(record.scope) + '</h3>' : '') +
      (text ? renderMarkdown(record, text) : '')
    );
  }
  function evidence(entry, returnTo) {
    // Keep a note and the exact cell it cites together, including notes about empty cells.
    const notes = notesFor(entry)
      .appendix.split('\n')
      .filter(line => !/^\[原表[^\]\n]*\]\(#(?:module|view)=[^)\n]*\)$/.test(line.trim()))
      .join('\n')
      .trim();
    const links = sourceLinks(entry, returnTo, notes);
    const result =
      (links ? '<ul class="org-doc-originals">' + links + '</ul>' : '') +
      (entry.decisionReason ? '<p>' + e(entry.decisionReason) + '</p>' : '') +
      (entry.endReason ? '<p>' + e(entry.endReason) + '</p>' : '') +
      (notes ? renderMarkdown(entry, notes, '-attributes', returnTo) : '');
    const label =
      entry.kind === 'node'
        ? !links && notes.startsWith('#')
          ? ''
          : '板块说明'
        : [entry.scope, entry.name].filter(Boolean).join(' · ');
    return result
      ? '<div class="org-doc-evidence-item">' +
          (label ? '<h4>' + e(label) + '</h4>' : '') +
          result +
          '</div>'
      : '';
  }
  function sourceContent() {
    const returnTo = href({ ...target, tab: 'properties' }).slice(1);
    const sourceLink = book.sourceId
      ? '<a data-project-source-name href="' +
        e(
          '#' +
            new URLSearchParams({
              module: 'materials',
              view: 'material',
              id: book.sourceId,
              tab: 'content',
              back: returnTo,
            })
        ) +
        '">打开名单原文</a>'
      : '尚未关联';
    const sourceSettings =
      !activeNode && !record
        ? '<button class="inline-action" data-org="configure">设置名单来源</button>'
        : '';
    const source =
      '<section class="org-section"><div class="org-section-head"><h3>项目名单来源</h3>' +
      sourceSettings +
      '</div><p>' +
      sourceLink +
      '</p></section>';
    const inherited = record ? [] : sharedFor(activeNode);
    let original;
    if (record) {
      original = evidence(record, returnTo);
    } else {
      original = directNodes
        .map(node => {
          const content = [...rowsFor(node), node].map(row => evidence(row, returnTo)).join('');
          if (!content) return '';
          if (directNodes.length === 1) return content;
          return (
            '<details class="org-doc-source-group"><summary>' +
            e(path(node.id).map(nodeLabel).join(' / ')) +
            '</summary>' +
            content +
            '</details>'
          );
        })
        .join('');
      original += inherited
        .flatMap(group => group.rows)
        .map(row => evidence(row, returnTo))
        .join('');
    }
    let recordHistory = '';
    if (record) {
      const previous =
        record.version > 1
          ? link('上一版', {
              ...detailRoute,
              tab: 'properties',
              version: record.version - 1,
              bookVersion: null,
              teamId: null,
              teamVersion: null,
            })
          : '';
      const present =
        history && current
          ? link('当前记录', {
              ...detailRoute,
              tab: 'properties',
              version: null,
              bookVersion: null,
              teamId: null,
              teamVersion: null,
            })
          : '';
      recordHistory =
        '<section class="org-section"><h3>引用版本</h3><p>第 ' +
        e(record.version) +
        ' 版' +
        (citedTeam ? ' · ' + e(citedTeam.name) : '') +
        '</p>' +
        (previous || present
          ? '<div class="org-history-links">' + previous + present + '</div>'
          : '') +
        '</section>';
    }
    const edited =
      record || !preview
        ? []
        : [...directNodes, ...inherited.map(group => group.owner)].filter(node => editFor(node));
    const editNote = edited.length
      ? '<p class="org-note">本机已编辑正文。下方保留导入时的依据。' +
        (edited.some(node => editFor(node).basis !== basisFor(node)) ? '导入记录已有更新。' : '') +
        '</p>'
      : '';
    const knowledge =
      record && integrated && book.ontologyId
        ? '<details class="section" data-org-knowledge><summary>关联业务知识</summary><div data-org-knowledge-result aria-live="polite"></div></details>'
        : '';
    return (
      source +
      recordHistory +
      '<section class="org-section"><h3>分工依据</h3>' +
      editNote +
      (original || '<p class="org-empty">当前范围还没有原文或核对记录。</p>') +
      '</section>' +
      knowledge
    );
  }
  function detail() {
    layouts.clear();
    let action = '';
    if (properties && !record) {
      action = activeNode
        ? docButton('structure', '板块设置')
        : '<button type="button" class="secondary" data-org="rename-book">重命名项目</button>';
    } else if (!properties && activeNode && !record) {
      action = docButton(
        'edit',
        scratch.has(key)
          ? '继续编辑'
          : children.get(activeNode.id)?.length
            ? '编辑本板块'
            : '编辑分工',
        true
      );
    }
    const reading = () =>
      record
        ? recordInformation()
        : activeNode
          ? readNode(activeNode, 3, false)
          : roots.map(node => readNode(node, 3, true)).join('') ||
            '<p class="org-empty">从分工目录添加第一个板块。</p>';
    const content = properties
      ? sourceContent()
      : '<div class="org-project-reading">' + reading() + '</div>';
    const warning = readErrors.size
      ? '<p class="org-note" role="status">部分本机修改暂时无法读取，已显示导入时的分工。</p>'
      : '';
    return (
      '<div class="org-project-doc">' + heading(action) + tabs() + warning + content + '</div>'
    );
  }

  async function loadSourceName() {
    const anchor = panel.querySelector('[data-project-source-name]');
    if (!anchor) return;
    // The library endpoint preserves source permissions and returns the real document title.
    try {
      const material = await api(
        'library/material?' + new URLSearchParams({ id: book.sourceId, limit: 1 })
      );
      if (live() && !shut && anchor.isConnected && material.source?.title)
        anchor.textContent = material.source.title;
    } catch {
      if (live() && !shut && anchor.isConnected) anchor.textContent = '查看名单资料';
    }
  }
  function showReading(message = '') {
    editor?.destroy();
    editor = null;
    opening = null;
    panel.innerHTML = detail();
    if (message) {
      const status = document.createElement('p');
      status.className = 'org-note';
      status.setAttribute('role', 'status');
      status.textContent = message;
      panel.querySelector('.org-doc-tabs').after(status);
    }
    panel.querySelector('[data-project-doc="edit"]')?.focus({ preventScroll: true });
  }
  async function startEditing() {
    if (editor || record || !activeNode) return;
    const trigger = panel.querySelector('[data-project-doc="edit"]');
    trigger.disabled = true;
    const { mountMarkdownEditor } = await import('../core/markdown-editor.mjs');
    if (shut || !live() || !trigger.isConnected) return;
    const saved = editFor(activeNode),
      buffer = scratch.get(key);
    opening = buffer || {
      markdown: bodyFor(activeNode),
      revision: saved?.revision || null,
      basis: basisFor(activeNode),
      version: book.version,
    };
    panel.innerHTML =
      '<div class="org-project-doc">' +
      heading(
        '<div class="head-actions">' +
          docButton('cancel', '取消') +
          docButton('save', '保存', true) +
          '</div>'
      ) +
      '<p class="org-note org-doc-edit-help">' +
      (children.get(activeNode.id)?.length
        ? '正在编辑本板块。下级板块可从目录打开。'
        : '角色和负责人可以直接写在正文里。') +
      ' 输入 @ 可引用人员。</p><div data-project-editor></div><p class="form-error" role="alert" hidden></p></div>';
    editor = mountMarkdownEditor(panel.querySelector('[data-project-editor]'), {
      label: '分工正文',
      value: opening.markdown,
      findReferences: async (_kind, q) =>
        (await api('people?' + new URLSearchParams({ q, limit: 30 }))).items.map(p => ({
          id: p.id,
          name: p.name,
        })),
      onChange: markdown =>
        scratch.set(key, { ...opening, markdown, operationId: crypto.randomUUID() }),
    });
    editor.focus();
  }
  async function save() {
    if (saving || !editor) return;
    saving = true;
    const markdown = editor.getMarkdown(),
      draft = scratch.get(key) || opening;
    let submitted = draft;
    const saveButton = panel.querySelector('[data-project-doc="save"]');
    const fields = panel.querySelector('[data-project-editor]');
    fields.inert = true;
    saveButton.disabled = true;
    try {
      const changed = markdown !== bodyFor(activeNode);
      if (changed) {
        if (preview) {
          if (draft.basis !== basisFor(activeNode))
            throw Error('分工已有更新，请先复制修改的文字，再刷新查看新版。');
          edits.set(activeNode.id, await preview.save(key, draft, markdown));
        } else {
          const operationId = draft.operationId || crypto.randomUUID();
          submitted = { ...draft, markdown, operationId };
          scratch.set(key, submitted);
          await api('org/command', {
            action: 'saveProjectDocument',
            bookId: book.id,
            id: activeNode.id,
            version: draft.version,
            basis: draft.basis,
            markdown,
            operationId,
          });
        }
      }
      if (scratch.get(key) === submitted) scratch.delete(key);
      if (!shut && live()) {
        if (changed && !preview) await context.reload();
        else showReading(changed ? '已保存到本机 Demo。' : '已保存');
      }
    } catch (error) {
      if (!shut && live()) {
        const feedback = panel.querySelector('[role="alert"]');
        feedback.hidden = false;
        feedback.textContent = ['QuotaExceededError', 'SecurityError'].includes(error.name)
          ? '浏览器暂时无法保存，修改仍在编辑器中。'
          : error.message;
      }
    } finally {
      saving = false;
      fields.inert = false;
      saveButton.disabled = false;
    }
  }
  function clicked(event) {
    const action = event.target.closest('[data-project-doc]')?.dataset.projectDoc;
    if (action === 'edit')
      void startEditing().catch(() => {
        if (shut || !live()) return;
        showReading('暂时无法打开编辑器，请再试一次。');
      });
    if (action === 'save') void save();
    if (action === 'cancel' && !saving) {
      scratch.delete(key);
      showReading();
    }
    if (action === 'structure') onStructure(activeNode);
  }
  function beforeUnload(event) {
    if (scratch.size) {
      event.preventDefault();
      event.returnValue = '';
    }
  }
  function mount() {
    panel = app.querySelector('.org-detail');
    panel.addEventListener('click', clicked);
    window.addEventListener('beforeunload', beforeUnload);
    if (properties) void loadSourceName();
  }
  function destroy() {
    shut = true;
    editor?.destroy();
    editor = null;
    panel?.removeEventListener('click', clicked);
    window.removeEventListener('beforeunload', beforeUnload);
  }
  return { location, detail, mount, destroy };
}
