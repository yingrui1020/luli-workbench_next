import { escape as e, icon } from '../core/ui.mjs';

const storageKey = 'luli:materials:delete-selection:1';
const node = (tag, cls = '', value = '') => {
  const n = document.createElement(tag);
  n.className = cls;
  n.textContent = value;
  return n;
};
function button(label, action, cls = 'secondary') {
  const el = node('button', cls, label);
  el.type = 'button';
  el.dataset.removalAction = action;
  return el;
}
function checkbox(label) {
  const el = document.createElement('input');
  el.type = 'checkbox';
  el.setAttribute('aria-label', label);
  return el;
}
const counts = v =>
  v.sources.length + ' 个来源、' + v.records + ' 份内容记录、' + v.files + ' 个附件';
const date = t => new Date(t).toLocaleString('zh-CN', { hour12: false });
function impact(v) {
  const claims = v.claims.map(c => '<li>' + e(c.title) + ' · ' + e(c.outcome) + '</li>').join('');
  const sections = v.sections
    .map(s => '<li>' + e(s.ontology) + ' / ' + e(s.title) + ' · ' + e(s.outcome) + '</li>')
    .join('');
  const projects = (v.projects || [])
    .map(
      p =>
        '<li>' +
        e(p.name) +
        ' · 停止跟进 ' +
        p.following.length +
        ' 个入口，停止 ' +
        p.tasks.length +
        ' 项待办任务' +
        (p.references.length
          ? '<ul>' +
            p.references
              .map(
                ref =>
                  '<li>' + e(ref.title) + ' · ' + e(ref.blockId || '全文') + '（依据将移除）</li>'
              )
              .join('') +
            '</ul>'
          : '') +
        '</li>'
    )
    .join('');
  return (
    '<p>待执行的采集 ' +
    v.queued +
    ' 项，执行中的采集 ' +
    v.running +
    ' 项。</p>' +
    (claims
      ? '<h3>知识（' + v.claims.length + ' 条）</h3><ul>' + claims + '</ul>'
      : '<p>没有知识条目需要调整。</p>') +
    (sections
      ? '<h3>综述（' + v.sections.length + ' 段）</h3><ul>' + sections + '</ul>'
      : '<p>没有综述段落需要调整。</p>') +
    (projects
      ? '<h3>项目跟进与进展依据</h3><ul>' + projects + '</ul>'
      : '<p>没有项目跟进或进展依据受到影响。</p>')
  );
}

export function createRemovalUI({
  app,
  api,
  selectedSources,
  selectedLibrary,
  forget,
  afterChange,
}) {
  let route = {},
    scope = '',
    rows = [],
    pending,
    lastReceipt,
    dialog,
    toast,
    timer,
    opener;
  let state = {};
  try {
    state = JSON.parse(sessionStorage.getItem(storageKey) || '{}');
  } catch {}
  const selected = () => state[scope] || {};
  const save = value => {
    state[scope] = value;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(state));
    } catch {}
  };
  const call = (action, input = {}) => api('removals', { action, ...input });
  const message = value => {
    if (toast) toast.remove();
    toast = node('div', 'source-removal-toast');
    toast.setAttribute('role', 'status');
    toast.append(node('span', '', value));
    document.body.append(toast);
  };
  function close() {
    if (dialog?.open) dialog.close();
  }
  function show(title, html, focus = 'close') {
    if (!dialog) {
      dialog = node('dialog', 'source-removal-dialog');
      dialog.setAttribute('aria-labelledby', 'source-removal-title');
      document.body.append(dialog);
      dialog.addEventListener('close', () => {
        if (opener?.isConnected) opener.focus({ preventScroll: true });
        else app.querySelector('h1')?.focus({ preventScroll: true });
      });
      dialog.addEventListener('click', click);
    }
    dialog.innerHTML =
      '<div class="modal-head"><h2 id="source-removal-title">' +
      e(title) +
      '</h2><button type="button" class="icon-only" aria-label="关闭" data-removal-action="close">' +
      icon('close') +
      '</button></div><div class="modal-body">' +
      html +
      '</div>';
    if (!dialog.open) dialog.showModal();
    (
      dialog.querySelector('[data-removal-action="' + focus + '"]') ||
      dialog.querySelector('button')
    ).focus();
  }
  function ids() {
    return [
      ...new Set(
        route.view === 'library'
          ? selectedLibrary()
          : route.view === 'sources' && route.kind !== 'manual'
            ? selectedSources(route.kind).map(s => s.id)
            : Object.values(selected()).map(v => v.id)
      ),
    ];
  }
  function sync() {
    const current = selected();
    for (const { key, box } of rows) {
      if (!box.hasAttribute('data-source-select')) box.checked = !!current[key];
      box.closest('tr').classList.toggle('is-selected', box.checked);
    }
    const count = rows.filter(r => r.box.checked).length,
      head = app.querySelector('[data-removal-page]');
    if (head) {
      head.checked = !!count && count === rows.length;
      head.indeterminate = !!count && count < rows.length;
      head.disabled = !rows.length;
    }
    const bulk = app.querySelector('[data-removal-action="bulk"]');
    if (bulk) bulk.disabled = !ids().length;
    const summary = app.querySelector('[data-removal-count]');
    if (summary) {
      summary.hidden = !ids().length;
      summary.firstChild.textContent = '已选 ' + ids().length + ' 个来源';
    }
  }
  function change(ev) {
    const el = ev.target;
    if (!el.matches('[data-removal-page],[data-removal-key]')) return;
    const picked = el.hasAttribute('data-removal-page') ? rows : rows.filter(r => r.box === el);
    const next = { ...selected() };
    for (const r of picked) {
      if (el.checked) next[r.key] = { id: r.id, eligible: r.eligible };
      else delete next[r.key];
    }
    if (Object.keys(next).length > 100) {
      message('一次最多可选 100 项，请分批选择');
      queueMicrotask(sync);
      return;
    }
    save(next);
    setTimeout(sync, 0);
  }
  app.addEventListener('change', change);
  app.addEventListener(
    'click',
    ev => {
      const b = ev.target.closest('button');
      if (b?.matches('[data-action="clear-records"],[data-action="sources-clear-selection"]')) {
        save({});
        setTimeout(sync, 0);
      }
      if (
        route.view !== 'library' &&
        b?.matches('[data-action="extract-knowledge"]') &&
        Object.values(selected()).some(v => !v.eligible)
      ) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        message('所选记录中有资料尚未允许提炼，请调整选择。');
      }
    },
    true
  );
  function mount(current, data) {
    route = current;
    scope = current.view + ':' + current.kind;
    rows = [];
    if (['library', 'material'].includes(route.view)) return;
    if (!['source', 'material', 'library', 'sources'].includes(route.view)) return;
    if (['source', 'material'].includes(route.view)) {
      const actions = app.querySelector(
        '.record-reading-head .materials-title .head-actions,.materials-reading-actions .head-actions'
      );
      if (actions && data?.source) {
        const b = button('从资料中心删除', 'one');
        b.dataset.id = data.source.id;
        actions.prepend(b);
      }
      return;
    }
    const table = app.querySelector('table.catalog-table'),
      tools = app.querySelector('.list-actions');
    if (!table || !tools) return;
    table.dataset.removalTable = '';
    const history = button('删除记录', 'history', 'inline-action'),
      bulk = button('批量删除', 'bulk');
    const before = tools.querySelector('.list-split-action,button.primary,a.primary');
    tools.insertBefore(history, before);
    tools.insertBefore(bulk, before);
    const header = table.tHead.rows[0],
      hasActions = header.cells[header.cells.length - 1]?.textContent.trim() === '操作';
    let head = header.querySelector('[data-source-select-page],[data-record-page]');
    if (!head) {
      const th = node('th');
      th.scope = 'col';
      th.dataset.columnName = '选择';
      head = checkbox('选择当前页');
      th.append(head);
      header.prepend(th);
      table.dataset.fixedColumns =
        '0,' +
        (table.dataset.fixedColumns || '0')
          .split(',')
          .map(i => Number(i) + 1)
          .join(',');
      const group = table.querySelector('colgroup');
      if (group) group.prepend(node('col', 'source-col-select'));
      for (const td of table.querySelectorAll('td[colspan]')) td.colSpan++;
    }
    head.dataset.removalPage = '';
    head.setAttribute('aria-label', '选择当前页');
    if (!hasActions) {
      const th = node('th', '', '操作');
      th.scope = 'col';
      header.append(th);
      for (const td of table.querySelectorAll('td[colspan]')) td.colSpan++;
    }
    const existing = app.querySelector('[data-source-selection-count]');
    if (!existing) {
      const old = app.querySelector('[data-record-selection]');
      if (old) old.classList.add('removal-shared-selection');
      const info = node('span', 'source-selection-summary');
      info.dataset.removalCount = '';
      info.append(node('span'), button('清空', 'clear', 'inline-action'));
      tools.prepend(info);
    }
    [...table.tBodies[0].rows].forEach((row, i) => {
      const item = data?.items?.[i];
      if (!item) return;
      const source = item.source || item,
        key = item.recordId || source.id,
        id = source.id;
      let box = row.querySelector('[data-source-select],[data-record-select]');
      const eligible = box ? !box.disabled : true;
      if (box?.disabled) {
        box.removeAttribute('data-record-select');
        box.disabled = false;
        box.removeAttribute('title');
      }
      if (!box) {
        const td = row.insertCell(0);
        td.className = 'record-check';
        box = checkbox('选择 ' + source.title);
        td.append(box);
      }
      box.dataset.removalKey = key;
      if (box.checked && !selected()[key]) save({ ...selected(), [key]: { id, eligible } });
      rows.push({ key, id, box, eligible });
      const actions = hasActions ? row.lastElementChild : row.insertCell();
      let group = actions.querySelector('.catalog-actions');
      if (!group) {
        group = node('div', 'catalog-actions');
        while (actions.firstChild) group.append(actions.firstChild);
        actions.append(group);
      }
      const b = button('删除', 'one', 'inline-action');
      b.dataset.id = id;
      group.append(b);
    });
    sync();
  }
  function receipt(v) {
    show(
      '删除处理结果',
      '<p>' +
        e(counts(v)) +
        ' · ' +
        (v.undoneAt ? '已撤销' : '已删除') +
        '</p><p>' +
        v.sources.map(s => e(s.title)).join('、') +
        '</p>' +
        impact(v)
    );
  }
  async function history() {
    const v = await call('history');
    const list = v.items
      .map(
        r =>
          '<li><strong>' +
          e(r.sources.map(s => s.title).join('、')) +
          '</strong><p>' +
          e(date(r.at)) +
          ' · ' +
          e(r.actor) +
          ' · ' +
          (r.undoneAt ? '已撤销' : '已删除') +
          '</p><details><summary>查看处理结果</summary><p>' +
          e(counts(r)) +
          '</p>' +
          impact(r) +
          '</details></li>'
      )
      .join('');
    show(
      '删除记录',
      '<p class="small muted">保留最近 30 天的删除记录。</p>' +
        (list ? '<ol>' + list + '</ol>' : '<p>暂无删除记录。</p>')
    );
  }
  async function click(ev) {
    const b = ev.target.closest('[data-removal-action]');
    if (!b) return;
    ev.preventDefault();
    const action = b.dataset.removalAction;
    if (!dialog?.open) opener = b.closest('[data-action-menu]')?.querySelector('summary') || b;
    if (action === 'close') {
      close();
      return;
    }
    if (action === 'clear') {
      app.querySelector('[data-action="clear-records"]')?.click();
      save({});
      sync();
      return;
    }
    if (action === 'result') {
      receipt(lastReceipt);
      return;
    }
    b.disabled = true;
    try {
      if (action === 'history') {
        await history();
        return;
      }
      if (action === 'one' || action === 'bulk') {
        const opening = location.hash;
        const sourceIds = action === 'one' ? [b.dataset.id] : ids(),
          v = await call('preview', { sourceIds });
        if (opening !== location.hash) return;
        pending = { id: crypto.randomUUID(), sourceIds, stamp: v.stamp };
        const selectedTitle = route.kind === 'manual' ? '删除所选材料' : '删除所选来源';
        show(
          action === 'bulk' && route.view === 'library' ? selectedTitle : '删除资料',
          '<p>将删除 ' +
            e(counts(v)) +
            '，包括这些来源已保存的全部版本或时段。后续采集会停止，外部平台的原件保留。</p><ul>' +
            v.sources.map(s => '<li>' + e(s.title) + '</li>').join('') +
            '</ul><h3>删除后的处理</h3><p>先核对知识依据，再自动更新受影响的综述段落。</p>' +
            impact(v) +
            '<div class="head-actions"><button type="button" data-removal-action="cancel">取消</button><button type="button" class="primary" data-removal-action="confirm">确认删除</button></div>',
          'cancel'
        );
        return;
      }
      if (action === 'cancel') {
        close();
        return;
      }
      if (action === 'confirm' || action === 'undo') {
        const v =
          action === 'confirm'
            ? await call('delete', pending)
            : await call('undo', { id: lastReceipt.id });
        lastReceipt = v;
        close();
        const removed = new Set(v.sources.map(s => s.id));
        for (const [name, items] of Object.entries(state))
          state[name] = Object.fromEntries(
            Object.entries(items).filter(([, item]) => !removed.has(item.id))
          );
        save(selected());
        forget(v.sources);
        clearTimeout(timer);
        message(
          v.undoneAt
            ? '已撤销删除，来源、资料和相关知识已恢复。'
            : '已删除 ' + v.sources.length + ' 个来源，知识和综述已核对。'
        );
        if (!v.undoneAt) {
          toast.append(
            button('查看结果', 'result', 'inline-action'),
            button('撤销', 'undo', 'inline-action')
          );
          toast.addEventListener('click', click);
        }
        timer = setTimeout(
          () => toast?.remove(),
          v.undoneAt ? 4000 : Math.max(0, v.undoUntil - Date.now())
        );
        await afterChange(v.sources);
      }
    } catch (error) {
      if (dialog?.open) {
        let p = dialog.querySelector('[role=alert]');
        if (!p) {
          p = node('p', 'form-error');
          p.setAttribute('role', 'alert');
          dialog.querySelector('.modal-body').prepend(p);
        }
        p.textContent = error.message;
      } else message(error.message);
    } finally {
      if (b.isConnected) b.disabled = false;
    }
  }
  app.addEventListener('click', click);
  return { mount, sync, close, click };
}
