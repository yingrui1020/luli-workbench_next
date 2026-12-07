import { Editor, StarterKit, TableKit, Markdown } from '../vendor/markdown-editor.esm.mjs';
import { Lexer, Marked, marked } from '../vendor/marked.esm.mjs';
import { referenceTarget, safeDocumentHref } from './reading-markdown.mjs';
import { escape as e, searchAttributes, onSearchInput, isComposingKey } from './ui.mjs';

// The reader treats embedded HTML and images as literal source. Use the same rule in the editor.
class DocumentLexer extends Lexer {
  lex(source) {
    const tokens = super.lex(source);
    marked.walkTokens(tokens, token => {
      if (token.type !== 'html' && token.type !== 'image') return;
      const text = token.raw;
      if (token.block) {
        Object.assign(token, {
          type: 'paragraph',
          text,
          tokens: [{ type: 'text', raw: text, text }],
        });
      } else {
        Object.assign(token, { type: 'text', text });
        delete token.tokens;
      }
    });
    return tokens;
  }
}
const paths = {
  bullet: 'M8 6h12M8 12h12M8 18h12M3 6h.5M3 12h.5M3 18h.5',
  ordered: 'M9 6h11M9 12h11M9 18h11M3 4h1v4M2 12q2-3 3 0l-3 3h3M2 18h3l-2 2h2',
  quote: 'M4 7h6v6H6q0 3-2 4M14 7h6v6h-4q0 3-2 4',
  table: 'M3 4h18v16H3zM3 9h18M3 14h18M11 4v16',
  link: 'M9 15l6-6M8 16l-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0M16 8l1-1a3.5 3.5 0 0 1 5 5l-4 4a3.5 3.5 0 0 1-5 0',
  undo: 'M8 4 3 9l5 5M4 9h10a5 5 0 0 1 0 10',
  redo: 'm16 4 5 5-5 5m4-5H10a5 5 0 0 0 0 10',
};
const graphic = k =>
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' +
  paths[k] +
  '" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const tool = (id, label, content) =>
  '<button type="button" data-md-tool="' +
  id +
  '" aria-label="' +
  label +
  '" title="' +
  label +
  '">' +
  content +
  '</button>';
const escapeLabel = text => text.replace(/[\r\n]+/g, ' ').replace(/[\\[\]]/g, '\\$&');
const validLink = href => safeDocumentHref(href) || Boolean(referenceTarget(href));
const toolCommands = {
  bold: 'toggleBold',
  italic: 'toggleItalic',
  bullet: 'toggleBulletList',
  ordered: 'toggleOrderedList',
  quote: 'toggleBlockquote',
  undo: 'undo',
  redo: 'redo',
};
const activeNames = {
  bold: 'bold',
  italic: 'italic',
  bullet: 'bulletList',
  ordered: 'orderedList',
  quote: 'blockquote',
};

export function mountMarkdownEditor(
  root,
  { value = '', label = '文档正文', findReferences, kinds = ['person'], onChange = () => {} } = {}
) {
  const sectionTypes = [
    ['0', '正文'],
    ['1', '一级标题'],
    ['2', '二级标题'],
    ['3', '三级标题'],
    ['4', '四级标题'],
    ['5', '五级标题'],
    ['6', '六级标题'],
  ];
  root.classList.add('wb-md-editor');
  root.innerHTML =
    '<div class="wb-md-bar"><div class="wb-md-format" role="group" aria-label="文字格式"><select data-md-heading aria-label="段落格式">' +
    sectionTypes.map(([v, text]) => '<option value="' + v + '">' + text + '</option>').join('') +
    '</select>' +
    tool('bold', '加粗', '<b>B</b>') +
    tool('italic', '斜体', '<i>I</i>') +
    '<i class="wb-md-divider"></i>' +
    tool('bullet', '无序列表', graphic('bullet')) +
    tool('ordered', '有序列表', graphic('ordered')) +
    tool('quote', '引用段落', graphic('quote')) +
    tool('table', '表格', graphic('table')) +
    tool('link', '链接', graphic('link')) +
    '<i class="wb-md-divider"></i>' +
    tool('undo', '撤销', graphic('undo')) +
    tool('redo', '重做', graphic('redo')) +
    '</div><div class="wb-md-refs" role="group" aria-label="插入引用">' +
    (findReferences
      ? kinds
          .map(k =>
            tool(
              k,
              k === 'person' ? '引用人员' : '引用知识',
              k === 'person' ? '@ 人员' : '引用知识'
            )
          )
          .join('')
      : '') +
    '</div>' +
    '<div class="wb-md-modes" role="group" aria-label="编辑方式">' +
    tool('rich', '文档编辑', '文档') +
    tool('source', 'Markdown 源码', 'Markdown 源码') +
    '</div></div>' +
    '<div class="wb-md-pop" role="group" hidden></div><div class="wb-md-rich"></div><textarea class="wb-md-source" aria-label="Markdown 原文" spellcheck="false" hidden></textarea>';
  const rich = root.querySelector('.wb-md-rich'),
    source = root.querySelector('.wb-md-source'),
    pop = root.querySelector('.wb-md-pop');
  const bar = root.querySelector('.wb-md-format'),
    heading = bar.querySelector('select');
  let mode = 'rich',
    draft = String(value),
    picker = null,
    sequence = 0,
    results = [],
    optionIndex = 0,
    destroyed = false;
  const listId = 'md-options-' + crypto.randomUUID();
  const parser = new Marked({ gfm: true });
  parser.Lexer = DocumentLexer;
  function changed(next) {
    draft = next;
    onChange(next);
  }
  const editor = new Editor({
    element: rich,
    content: draft,
    contentType: 'markdown',
    injectCSS: false,
    extensions: [
      StarterKit.configure({
        underline: false,
        trailingNode: false,
        link: {
          openOnClick: false,
          autolink: false,
          linkOnPaste: false,
          protocols: ['person', 'knowledge'],
          isAllowedUri: validLink,
        },
      }),
      TableKit.configure({ table: { resizable: false } }),
      Markdown.configure({ marked: parser }),
    ],
    editorProps: {
      attributes: {
        class: 'wb-md-prose',
        role: 'textbox',
        'aria-label': label,
        'aria-multiline': 'true',
        spellcheck: 'false',
      },
    },
    onUpdate: ({ editor }) => {
      if (mode === 'rich') changed(editor.getMarkdown());
    },
    onTransaction: ({ editor }) => {
      if (mode === 'rich') syncFormat(editor);
    },
  });
  function syncFormat(instance) {
    for (const [id, name] of Object.entries(activeNames))
      bar
        .querySelector('[data-md-tool=' + id + ']')
        .setAttribute('aria-pressed', String(instance.isActive(name)));
    heading.value = String(instance.getAttributes('heading').level || 0);
    for (const key of ['undo', 'redo'])
      bar.querySelector('[data-md-tool=' + key + ']').disabled = !instance.can()[key]();
  }
  function focus() {
    if (mode === 'source') source.focus();
    else editor.commands.focus();
  }
  function range() {
    return mode === 'source'
      ? { from: source.selectionStart, to: source.selectionEnd }
      : { from: editor.state.selection.from, to: editor.state.selection.to };
  }
  function closePop(focusEditor = false) {
    sequence++;
    picker = null;
    pop.hidden = true;
    pop.innerHTML = '';
    if (focusEditor) focus();
  }
  function switchMode(next) {
    if (mode === next) return;
    closePop();
    mode = next;
    if (next === 'source') source.value = draft;
    else editor.commands.setContent(draft, { contentType: 'markdown', emitUpdate: false });
    rich.hidden = next === 'source';
    bar.hidden = rich.hidden;
    source.hidden = !rich.hidden;
    for (const key of ['rich', 'source'])
      root
        .querySelector('[data-md-tool=' + key + ']')
        .setAttribute('aria-pressed', String(next === key));
    if (next === 'rich') syncFormat(editor);
    focus();
  }
  function replaceLink(selection, text, href) {
    if (mode === 'source') {
      source.setRangeText(
        '[' +
          escapeLabel(text) +
          '](' +
          href.replace(/[ ()]/g, c =>
            encodeURIComponent(c).replace(/\(/g, '%28').replace(/\)/g, '%29')
          ) +
          ')',
        selection.from,
        selection.to,
        'end'
      );
      changed(source.value);
    } else {
      editor
        .chain()
        .focus()
        .insertContentAt(selection, {
          type: 'text',
          text,
          marks: [{ type: 'link', attrs: { href } }],
        })
        .unsetMark('link')
        .run();
    }
    closePop(true);
  }
  function placePopup(anchor) {
    const box = root.getBoundingClientRect();
    pop.style.left =
      Math.max(6, Math.min(box.width - pop.offsetWidth - 6, anchor.left - box.left)) + 'px';
    const below = anchor.bottom - box.top + 5;
    const top =
      below + pop.offsetHeight < box.height
        ? below
        : Math.max(4, anchor.top - box.top - pop.offsetHeight - 4);
    pop.style.top = top + 'px';
  }
  async function search() {
    const token = ++sequence,
      query = pop.querySelector('input').value.trim(),
      region = pop.querySelector('.wb-md-options');
    results = [];
    optionIndex = 0;
    region.textContent = '查找中…';
    try {
      const matches = await findReferences(picker.kind, query);
      if (token !== sequence || destroyed) return;
      results = matches.filter(r => /^[\w-]{1,160}$/.test(r.id) && r.name);
      region.innerHTML = results.length
        ? results
            .map(
              (r, i) =>
                '<button type="button" role="option" aria-selected="' +
                (i === 0) +
                '" id="' +
                listId +
                '-' +
                i +
                '" data-md-result="' +
                i +
                '">' +
                e(r.name) +
                (r.detail ? '<small>' + e(r.detail) + '</small>' : '') +
                '</button>'
            )
            .join('')
        : '没有匹配的结果。';
      pop
        .querySelector('input')
        .setAttribute('aria-activedescendant', results.length ? listId + '-0' : '');
      placePopup(picker.anchor);
    } catch {
      if (token === sequence) region.textContent = '未能加载搜索结果。请重新输入关键词再试。';
    }
  }
  function openReference(
    kind,
    selected = range(),
    anchor = root.querySelector('[data-md-tool=' + kind + ']').getBoundingClientRect()
  ) {
    closePop();
    picker = { kind, selected, anchor };
    pop.hidden = false;
    const label = kind === 'person' ? '搜索人员' : '搜索知识';
    pop.setAttribute('aria-label', label);
    pop.innerHTML =
      '<label>' +
      label +
      '<input ' +
      searchAttributes +
      ' aria-controls="' +
      listId +
      '" placeholder="' +
      (kind === 'person' ? '输入姓名' : '输入知识名称') +
      '"></label><div class="wb-md-options" id="' +
      listId +
      '" role="listbox" aria-label="' +
      label +
      '结果"></div>';
    placePopup(anchor);
    pop.querySelector('input').focus();
    search();
  }
  function choose(index) {
    const item = results[index];
    if (!picker || !item) return;
    replaceLink(picker.selected, item.name, picker.kind + ':' + item.id);
  }
  function openLink() {
    closePop();
    const selected = range();
    picker = { kind: 'url', selected };
    pop.hidden = false;
    const text = editor.state.doc.textBetween(selected.from, selected.to, ' ');
    pop.setAttribute('aria-label', '插入链接');
    pop.innerHTML =
      '<label>显示文字<input data-md-label value="' +
      e(text) +
      '"></label><label>链接地址<input data-md-url type="text" inputmode="url" placeholder="https://"></label>' +
      tool('add-link', '插入链接', '插入') +
      '<span class="form-error" role="alert"></span>';
    placePopup(bar.querySelector('[data-md-tool=link]').getBoundingClientRect());
    pop.querySelector(text ? '[data-md-url]' : '[data-md-label]').focus();
  }
  function addLink() {
    const url = pop.querySelector('[data-md-url]').value.trim(),
      text = pop.querySelector('[data-md-label]').value.trim();
    if (!safeDocumentHref(url) || !/^https?:\/\//i.test(url) || !URL.canParse(url)) {
      pop.querySelector('.form-error').textContent = '请输入完整的 http 或 https 链接。';
      return;
    }
    replaceLink(picker.selected, text || url, url);
  }
  function table() {
    if (!editor.isActive('table')) {
      editor.chain().focus().insertTable({ rows: 3, cols: 2, withHeaderRow: true }).run();
      return;
    }
    closePop();
    picker = { kind: 'table' };
    pop.hidden = false;
    pop.setAttribute('aria-label', '编辑表格');
    pop.innerHTML = [
      ['addRowAfter', '下方插入行'],
      ['addColumnAfter', '右侧插入列'],
      ['deleteRow', '删除当前行'],
      ['deleteColumn', '删除当前列'],
    ]
      .map(([id, label]) => tool(id, label, label))
      .join('');
    placePopup(bar.querySelector('[data-md-tool=table]').getBoundingClientRect());
    pop.querySelector('button').focus();
  }
  function click(event) {
    const result = event.target.closest('[data-md-result]');
    if (result) {
      choose(Number(result.dataset.mdResult));
      return;
    }
    const key = event.target.closest('[data-md-tool]')?.dataset.mdTool;
    if (!key) return;
    if (key === 'rich' || key === 'source') {
      switchMode(key);
      return;
    }
    if (key === 'person' || key === 'knowledge') {
      openReference(key);
      return;
    }
    if (key === 'add-link') {
      addLink();
      return;
    }
    if (key === 'link') {
      openLink();
      return;
    }
    if (key === 'table') {
      table();
      return;
    }
    if (['addRowAfter', 'addColumnAfter', 'deleteRow', 'deleteColumn'].includes(key)) {
      editor.chain().focus()[key]().run();
      closePop(true);
      return;
    }
    if (toolCommands[key]) {
      closePop();
      editor.chain().focus()[toolCommands[key]]().run();
    }
  }
  function keys(event) {
    if (isComposingKey(event)) return;
    if (picker && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePop(true);
      return;
    }
    if (picker && pop.contains(event.target)) {
      if (event.key === 'Enter' && event.target.tagName === 'INPUT') {
        event.preventDefault();
        if (picker.kind === 'url') addLink();
        else choose(optionIndex);
        return;
      }
      if (
        results.length &&
        ['ArrowDown', 'ArrowUp'].includes(event.key) &&
        ['person', 'knowledge'].includes(picker.kind)
      ) {
        event.preventDefault();
        optionIndex =
          (optionIndex + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
        for (const item of pop.querySelectorAll('[data-md-result]'))
          item.setAttribute('aria-selected', String(Number(item.dataset.mdResult) === optionIndex));
        pop
          .querySelector('input')
          .setAttribute('aria-activedescendant', listId + '-' + optionIndex);
        pop.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    if (
      event.key !== '@' ||
      !findReferences ||
      !kinds.includes('person') ||
      event.ctrlKey ||
      event.metaKey ||
      !(rich.contains(event.target) || event.target === source)
    )
      return;
    const selected = range(),
      prior =
        mode === 'source'
          ? source.value.slice(0, selected.from)
          : editor.state.selection.$from.parent.textBetween(
              0,
              editor.state.selection.$from.parentOffset
            );
    if (/[A-Za-z0-9._%+-]$/.test(prior)) return;
    event.preventDefault();
    if (mode === 'source') {
      source.setRangeText('@', selected.from, selected.to, 'end');
      changed(source.value);
    } else editor.commands.insertContent('@');
    const anchor =
      mode === 'rich'
        ? editor.view.coordsAtPos(editor.state.selection.from)
        : root.querySelector('[data-md-tool=person]').getBoundingClientRect();
    openReference('person', { from: selected.from, to: selected.from + 1 }, anchor);
  }
  root.addEventListener('click', click);
  onSearchInput(pop, 'input[type="search"]', search);
  root.addEventListener('keydown', keys, true);
  heading.addEventListener('change', () => {
    const level = Number(heading.value);
    const chain = editor.chain().focus();
    if (level) chain.setHeading({ level }).run();
    else chain.setParagraph().run();
  });
  source.addEventListener('input', () => changed(source.value));
  function outside(ev) {
    if (picker && !root.querySelector('.wb-md-bar').contains(ev.target) && !pop.contains(ev.target))
      closePop();
  }
  root.ownerDocument.addEventListener('pointerdown', outside);
  for (const key of ['rich', 'source'])
    root
      .querySelector('[data-md-tool=' + key + ']')
      .setAttribute('aria-pressed', String(key === 'rich'));
  syncFormat(editor);
  return {
    getMarkdown: () => draft,
    focus,
    destroy() {
      destroyed = true;
      closePop();
      editor.destroy();
      root.removeEventListener('click', click);
      root.removeEventListener('keydown', keys, true);
      root.ownerDocument.removeEventListener('pointerdown', outside);
      root.replaceChildren();
    },
  };
}
