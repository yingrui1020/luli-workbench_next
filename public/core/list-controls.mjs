import { escape as e, icon, searchInput } from './ui.mjs';

export function ontologySearch({ id, value, placeholder, label }) {
  return `<label class="workspace-search">${searchInput({ id, value, placeholder, label })}</label>`;
}
export function ontologyFilters(id, label, summary, fields) {
  return `<details class="knowledge-filters" id="${e(id)}" data-filter-menu>
    <summary id="${e(id)}-toggle" title="${e(summary)}">筛选<span class="knowledge-filter-values">${e(summary)}</span>${icon('down')}</summary>
    <div class="knowledge-filter-panel" role="group" aria-label="${e(label)}">${fields}</div>
  </details>`;
}
export function ontologyOrder(filterSelect, key, preference, query, countLabel) {
  const hasKeyword = !!query?.trim();
  const options = [
    ['updated', '最近更新'],
    ['count', countLabel],
    ['name', '名称（拼音）'],
  ];
  if (hasKeyword) options.unshift(['auto', '相关度']);
  const current = preference || 'auto';
  return `<div class="knowledge-order" data-filter-region="${e(key)}">${filterSelect('排序', key, current === 'auto' && !hasKeyword ? 'updated' : current, options)}</div>`;
}
export function ontologyToolbar({ label, search, filters, order = '', actions, className = '' }) {
  return `<section class="toolbar compact filter-toolbar workspace-filter list-filter-row knowledge-toolbar ${e(className)}" aria-label="${e(label)}">
    <div class="filter-controls">${search}${filters}${order}</div>${actions}
  </section>`;
}

export function utilityButton(label, action, iconName = 'refresh', extra = '') {
  return `<span class="list-utility"><button type="button" id="list-utility-${e(action)}-${e(iconName)}" class="list-icon-button" data-action="${e(action)}" aria-label="${e(label)}" ${extra}>${icon(iconName)}</button><span class="list-tooltip" role="tooltip">${e(label)}</span></span>`;
}
export function columnMenu(key, floatingHint = false) {
  return `<details class="list-columns" data-column-menu="${e(key)}"><summary aria-label="列设置"${floatingHint ? ' data-toolbar-hint' : ''}>${icon('columns')}<span class="list-tooltip" role="tooltip">列设置</span></summary><div class="list-column-popover"><header><strong>列设置</strong><button type="button" class="inline-action" data-column-reset>恢复默认</button></header><p data-column-count aria-live="polite"></p><div data-column-options></div><footer>仅调整当前列表的显示，标题与操作列固定显示。</footer></div></details>`;
}
// Selection feedback, display tools, then business actions (secondary before primary).
export function listActions({ leading = '', tools = '', secondary = '', primary = '' } = {}) {
  return `<div class="list-actions" role="group" aria-label="列表操作">${leading}${tools}${(secondary || primary) && (leading || tools) ? '<span class="list-action-divider" aria-hidden="true"></span>' : ''}${secondary}${primary}</div>`;
}
export function actionMenu({ items, id, label = '更多操作', split = false }) {
  return `<details class="list-action-menu${split ? '' : ' list-more-menu'}" data-action-menu="${split ? 'split' : 'more'}"><summary role="button" aria-label="${e(label)}" aria-haspopup="menu" aria-expanded="false" aria-controls="${e(id)}"${split ? '' : ' data-toolbar-hint'}>${icon(split ? 'down' : 'more')}</summary><div class="list-action-popover" id="${e(id)}" role="menu" aria-label="${e(label)}">${items}</div></details>`;
}
export function splitAction({ primary, ...menu }) {
  return `<div class="list-split-action">${primary}${actionMenu({ ...menu, split: true })}</div>`;
}

const openListPanels = '[data-column-menu][open], [data-filter-menu][open]';
const menuTimers = new WeakMap();
export function catalogListTable({ columns, rows, key, label, emptyHtml, layout = '' }) {
  const classes = layout ? ` ${e(layout)}-list` : '';
  const cellClass = column =>
    column.numeric
      ? ' class="number"'
      : column.field === 'action'
        ? ' class="list-operation-cell"'
        : '';
  const colgroup = layout
    ? `<colgroup>${columns.map(c => `<col class="${e(layout)}-col-${e(c.field)}">`).join('')}</colgroup>`
    : '';
  const headers = columns.map(c => `<th scope="col"${cellClass(c)}>${e(c.label)}</th>`).join('');
  const body = rows
    .map(
      cells =>
        `<tr>${cells.map((html, index) => `<td${cellClass(columns[index])}>${html}</td>`).join('')}</tr>`
    )
    .join('');
  return `<div class="table-wrap${classes && classes + '-wrap'}"><table class="materials-table catalog-table${classes && classes + '-table'}" aria-label="${e(label)}" data-column-table="${e(key)}" data-fixed-columns="0">${colgroup}<thead><tr>${headers}</tr></thead><tbody>${body || `<tr><td colspan="${columns.length}">${emptyHtml}</td></tr>`}</tbody></table></div>`;
}

function closeActionMenu(menu, { focus = false } = {}) {
  clearTimeout(menuTimers.get(menu));
  menu.open = false;
  delete menu.dataset.openBy;
  menu.querySelector('summary').setAttribute('aria-expanded', 'false');
  if (focus) menu.querySelector('summary').focus({ preventScroll: true });
}
function openActionMenu(root, menu, mode) {
  clearTimeout(menuTimers.get(menu));
  root.querySelectorAll(openListPanels).forEach(other => (other.open = false));
  root.querySelectorAll('[data-action-menu][open]').forEach(other => {
    if (other !== menu) closeActionMenu(other);
  });
  menu.open = true;
  menu.dataset.openBy = mode;
  menu.querySelector('summary').setAttribute('aria-expanded', 'true');
}
function mountActionMenus(root) {
  root.addEventListener('pointerover', event => {
    if (event.pointerType !== 'mouse') return;
    const menu = event.target.closest('[data-action-menu="split"]');
    if (!menu) return;
    clearTimeout(menuTimers.get(menu));
    if (event.target.closest('summary') && !menu.open) openActionMenu(root, menu, 'hover');
  });
  root.addEventListener('pointerout', event => {
    const menu = event.target.closest('[data-action-menu]');
    if (menu?.dataset.openBy === 'hover' && !menu.contains(event.relatedTarget))
      menuTimers.set(
        menu,
        setTimeout(() => {
          if (menu.dataset.openBy === 'hover' && !menu.contains(document.activeElement))
            closeActionMenu(menu);
        }, 160)
      );
  });
  root.addEventListener('click', event => {
    const menu = event.target.closest('[data-action-menu]');
    if (!menu) return;
    if (event.target.closest('summary')) {
      event.preventDefault();
      if (menu.open && menu.dataset.openBy !== 'hover') closeActionMenu(menu);
      else {
        openActionMenu(root, menu, 'click');
        menu.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
      }
    } else if (event.target.closest('[role="menuitem"]')) {
      if (event.target.closest('[aria-disabled="true"]')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      closeActionMenu(menu, { focus: true });
    }
  });
  root.addEventListener('keydown', event => {
    const menu = event.target.closest('[data-action-menu]');
    if (!menu) return;
    if (event.key === 'Escape' && menu.open) {
      event.preventDefault();
      event.stopPropagation();
      closeActionMenu(menu, { focus: true });
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (!menu.open && !event.target.matches('summary')) return;
    event.preventDefault();
    openActionMenu(root, menu, 'keyboard');
    const items = [...menu.querySelectorAll('[role="menuitem"]')],
      current = items.indexOf(document.activeElement);
    const index =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? (current + 1) % items.length
            : (current < 0 ? items.length : current) - 1;
    items[(index + items.length) % items.length]?.focus({ preventScroll: true });
  });
  root.addEventListener('focusout', event => {
    const menu = event.target.closest('[data-action-menu]');
    if (menu?.open && !menu.contains(event.relatedTarget)) closeActionMenu(menu);
  });
  document.addEventListener('click', event => {
    root.querySelectorAll('[data-action-menu][open]').forEach(menu => {
      if (!menu.contains(event.target)) closeActionMenu(menu);
    });
  });
}

const mounted = new WeakSet(),
  preferences = new Map();
function hiddenColumns(key) {
  if (!preferences.has(key)) {
    let saved = [];
    try {
      saved = JSON.parse(localStorage.getItem('luli:list-columns:' + key) || '[]');
    } catch {}
    preferences.set(
      key,
      new Set(Array.isArray(saved) ? saved.filter(v => typeof v === 'string') : [])
    );
  }
  return preferences.get(key);
}
function save(key, hidden) {
  try {
    localStorage.setItem('luli:list-columns:' + key, JSON.stringify([...hidden]));
  } catch {}
}
function updateColumns(root, menu, { focusColumn = null } = {}) {
  const key = menu.dataset.columnMenu,
    table = [...root.querySelectorAll('[data-column-table]')].find(
      t => t.dataset.columnTable === key
    );
  if (!table) {
    menu.hidden = true;
    return;
  }
  menu.hidden = false;
  const headers = [...table.querySelectorAll('thead tr:first-child th')],
    locked = new Set((table.dataset.fixedColumns || '0').split(',').map(Number)),
    hidden = hiddenColumns(key);
  if (headers.at(-1)?.textContent.trim() === '操作') locked.add(headers.length - 1);
  const names = headers.map(h => h.dataset.columnName || h.textContent.trim());
  for (const i of locked) hidden.delete(names[i]);
  const visible = names.map((name, i) => locked.has(i) || !hidden.has(name));
  for (const row of table.rows) {
    const cells = [...row.cells];
    if (cells.length === 1 && cells[0].hasAttribute('colspan')) {
      cells[0].colSpan = visible.filter(Boolean).length;
      continue;
    }
    cells.forEach((cell, i) => (cell.hidden = !visible[i]));
  }
  table
    .querySelectorAll('colgroup')
    .forEach(group => [...group.children].forEach((col, i) => (col.hidden = !visible[i])));
  menu.querySelector('[data-column-count]').textContent =
    `已显示 ${visible.filter(Boolean).length} / ${headers.length} 列`;
  menu.querySelector('[data-column-reset]').disabled = !names.some(
    (name, i) => !locked.has(i) && hidden.has(name)
  );
  menu.querySelector('[data-column-options]').innerHTML = names
    .map(
      (name, i) =>
        `<label class="checkbox"><input type="checkbox" id="list-column-${e(encodeURIComponent(key))}-${i}" data-column-choice="${i}" aria-label="${e(name)}" ${visible[i] ? 'checked' : ''} ${locked.has(i) ? 'disabled' : ''}>${e(name)}</label>`
    )
    .join('');
  if (focusColumn !== null)
    menu.querySelector(`[data-column-choice="${focusColumn}"]`)?.focus({ preventScroll: true });
}
export function mountListControls(root) {
  root.querySelectorAll('[data-column-menu]').forEach(menu => updateColumns(root, menu));
  if (mounted.has(root)) return;
  mounted.add(root);
  mountActionMenus(root);
  root.addEventListener('change', event => {
    const input = event.target.closest('[data-column-choice]');
    if (!input) return;
    const menu = input.closest('[data-column-menu]'),
      key = menu.dataset.columnMenu,
      hidden = hiddenColumns(key);
    input.checked
      ? hidden.delete(input.getAttribute('aria-label'))
      : hidden.add(input.getAttribute('aria-label'));
    save(key, hidden);
    updateColumns(root, menu, { focusColumn: input.dataset.columnChoice });
  });
  root.addEventListener('click', event => {
    const button = event.target.closest('[data-column-reset]');
    if (!button) return;
    const menu = button.closest('[data-column-menu]'),
      key = menu.dataset.columnMenu;
    hiddenColumns(key).clear();
    save(key, hiddenColumns(key));
    updateColumns(root, menu);
    menu.querySelector('summary').focus({ preventScroll: true });
  });
  root.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const menu = event.target.closest(openListPanels);
    if (!menu) return;
    event.preventDefault();
    event.stopPropagation();
    menu.open = false;
    menu.querySelector('summary').focus({ preventScroll: true });
  });
  root.addEventListener(
    'toggle',
    event => {
      if (!event.target.matches(openListPanels)) return;
      root.querySelectorAll('[data-action-menu][open]').forEach(menu => closeActionMenu(menu));
      root.querySelectorAll(openListPanels).forEach(menu => {
        if (menu !== event.target) menu.open = false;
      });
    },
    true
  );
  document.addEventListener('click', event => {
    root.querySelectorAll(openListPanels).forEach(menu => {
      if (!menu.contains(event.target)) menu.open = false;
    });
  });
}
